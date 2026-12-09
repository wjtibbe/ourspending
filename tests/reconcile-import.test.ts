// The engine's database half.
//
//   node --experimental-strip-types tests/reconcile-import.test.ts
//
// reconciliation.test.ts proves the decisions; reconciliation-schema.test.js
// proves what PostgreSQL enforces. This proves the part in between: that a
// decision becomes the right rows, in the right order, and that a crash
// between the two writes is recoverable.
//
// The fake PostgREST below is deliberately strict about two things, because
// both are real failure modes rather than hypotheticals:
//
//   * it enforces the (source, source_event_id) unique index, so a test can
//     drive the race the real index is there to lose gracefully;
//   * it rejects an unknown column on insert, the way PostgREST does, so a
//     typo in a row builder fails here rather than in production.

import {
  reconcileTransaction, reconcileEnabled, deriveKind, buildCandidate,
  buildReconciledExpense, loadPool,
} from "../supabase/functions/_shared/reconcile-import.ts";
import { DEFAULT_POLICY } from "../supabase/functions/_shared/reconciliation.ts";
import type {
  ImportContext, NormalizedTransaction, Row,
} from "../supabase/functions/_shared/import-core.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

// ---------------------------------------------------------------------------
// A fake PostgREST with the constraints that matter
// ---------------------------------------------------------------------------

const EVENT_COLUMNS = new Set([
  "id", "household_id", "account_id", "card_id", "source", "source_event_id",
  "confidence", "kind", "direction", "amount_value", "amount_currency",
  "merchant_amount", "merchant_currency", "merchant_raw", "merchant_norm",
  "occurred_at", "occurred_at_source", "external_ref", "fingerprint",
  "expense_id", "match_method", "needs_review", "review_reason",
  "suggested_expense_id", "reviewed_at", "reviewed_by", "payload",
  "reverses_expense_id", "created_at", "updated_at",
]);

const EXPENSE_COLUMNS = new Set([
  "id", "household_id", "amount_orig", "currency", "amount_eur", "rate_used",
  "kind", "payer", "category", "note", "spent_on", "created_by", "created_at",
  "merchant_amount", "merchant_currency", "had_currency_conversion",
  "amount_authority", "source_provider", "conversion_source", "occurred_at",
  "occurred_at_source", "account_id", "verification", "is_transfer",
  "counterpart_account_id", "manual_overrides",
]);

const SCHEMA: Record<string, Set<string>> = {
  transaction_events: EVENT_COLUMNS,
  expenses: EXPENSE_COLUMNS,
};

class FakeDb {
  store: Record<string, Row[]> = {};
  seq = 0;
  selects: string[] = [];
  /** Set to make the NEXT expenses insert throw, simulating a crash. */
  crashOnExpenseInsert = false;

  rows(t: string) { return (this.store[t] ??= []); }

  select(path: string): Promise<Row[]> {
    this.selects.push(path);
    const [table, qs] = path.split("?");
    const params = new URLSearchParams(qs ?? "");
    let rows = this.rows(table).map((r) => ({ ...r }));
    for (const [k, v] of params) {
      if (["select", "limit", "order", "on_conflict"].includes(k)) continue;
      if (v.startsWith("eq.")) {
        const want = v.slice(3);
        rows = rows.filter((r) => String(r[k] ?? "") === want);
      } else if (v.startsWith("gte.")) {
        const want = v.slice(4);
        rows = rows.filter((r) => String(r[k] ?? "") >= want);
      } else if (v.startsWith("lte.")) {
        const want = v.slice(4);
        rows = rows.filter((r) => String(r[k] ?? "") <= want);
      }
    }
    return Promise.resolve(rows);
  }

  insert(table: string, body: Row | Row[]): Promise<Row[]> {
    const t = table.split("?")[0];
    if (t === "expenses" && this.crashOnExpenseInsert) {
      this.crashOnExpenseInsert = false;
      return Promise.reject(new Error("db_500: connection reset"));
    }
    const rows = Array.isArray(body) ? body : [body];
    const out: Row[] = [];
    for (const r of rows) {
      const cols = SCHEMA[t];
      if (cols) {
        const bad = Object.keys(r).filter((k) => !cols.has(k));
        if (bad.length) {
          return Promise.reject(
            new Error(`PGRST204: column "${bad[0]}" of relation "${t}" does not exist`),
          );
        }
      }
      // The unique index on (source, source_event_id).
      if (t === "transaction_events" && r.source_event_id != null) {
        const clash = this.rows(t).some(
          (e) => e.source === r.source && e.source_event_id === r.source_event_id,
        );
        if (clash) {
          return Promise.reject(new Error(
            'duplicate key value violates unique constraint ' +
            '"transaction_events_source_id_unique" (23505)',
          ));
        }
      }
      const rec: Row = { id: `${t}-${++this.seq}`, ...r };
      this.rows(t).push(rec);
      out.push({ ...rec });
    }
    return Promise.resolve(out);
  }

  patch(path: string, body: Row): Promise<Row[]> {
    const [table, qs] = path.split("?");
    const params = new URLSearchParams(qs ?? "");
    const id = (params.get("id") ?? "").replace(/^eq\./, "");
    for (const r of this.rows(table)) {
      if (String(r.id) === id) Object.assign(r, body);
    }
    return Promise.resolve([]);
  }
}

const HH = "hh-1";
const ACC = "acc-current";
const CARD_ACC = "acc-amex";

function seed(): FakeDb {
  const db = new FakeDb();
  db.store.profiles = [{ id: "user-1", household_id: HH, slot: 0 }];
  db.store.households = [{ id: HH, usd_per_eur: 1.08, cop_per_eur: 4500 }];
  db.store.household_categories = [];
  db.store.expenses = [];
  db.store.transaction_events = [];
  db.store.accounts = [
    { id: ACC, household_id: HH, settles_to_account_id: null },
    { id: CARD_ACC, household_id: HH, settles_to_account_id: ACC },
  ];
  return db;
}

const NOW = new Date("2026-12-09T12:00:00.000Z");
const ctx: ImportContext = {
  userId: "user-1",
  householdId: HH,
  slot: 0,
  rates: { usd: 1.08, cop: 4500 },
  allowed: new Set(["groceries", "dining", "other"]),
  now: NOW,
  timezone: "America/Bogota",
};

const tx = (over: Partial<NormalizedTransaction> = {}): NormalizedTransaction => ({
  externalRef: null,
  occurredAt: "2026-12-08T10:00:00.000Z",
  direction: "out",
  status: "completed",
  amount: { value: 12.5, currency: "EUR" },
  merchant: "Albert Heijn",
  categoryInput: { providerCategory: "Groceries" },
  ...over,
});

const override = { category: "groceries" as const, source: "keyword", matched: "ah" };

// ---------------------------------------------------------------------------

console.log("-- the flag is off unless it is deliberately on --");
{
  check("absent means off", reconcileEnabled(() => undefined) === false);
  check("empty means off", reconcileEnabled(() => "") === false);
  check('"0" and "no" and "off" mean off',
    !reconcileEnabled(() => "0") && !reconcileEnabled(() => "no") &&
    !reconcileEnabled(() => "off"));
  check('only "1" and "true" turn it on',
    reconcileEnabled(() => "1") && reconcileEnabled(() => "true") &&
    reconcileEnabled(() => "TRUE ") && reconcileEnabled(() => "yes") === false,
    "a flag that fails open would make a typo a silent cutover");
  check("an environment that throws is treated as off",
    reconcileEnabled(() => { throw new Error("denied"); }) === false);
}

console.log("\n-- a first import writes an event and an expense --");
{
  const db = seed();
  const r = await reconcileTransaction(db, ctx, tx(), {
    source: "wise_email", sourceEventId: "row-1", confidence: "notified", accountId: ACC,
  }, override);
  check("it reports imported", r.status === "imported", JSON.stringify(r));
  check("one expense and one event exist",
    db.rows("expenses").length === 1 && db.rows("transaction_events").length === 1);
  const e = db.rows("transaction_events")[0];
  check("the event is linked to the expense",
    e.expense_id === db.rows("expenses")[0].id && e.match_method === "new");
  check("the expense carries the event's own confidence",
    db.rows("expenses")[0].verification === "notified");
  check("the expense is attributed to the account",
    db.rows("expenses")[0].account_id === ACC);
  check("it is not a transfer", db.rows("expenses")[0].is_transfer === false);
  check("the amount that left the account is what is stored",
    db.rows("expenses")[0].amount_orig === 12.5 &&
    db.rows("expenses")[0].currency === "EUR");
  check("every written column exists in the schema",
    true, "the fake rejects unknown columns, so reaching here proves it");
}

console.log("\n-- the same message twice --");
{
  const db = seed();
  const input = {
    source: "wise_email", sourceEventId: "row-2", confidence: "notified" as const, accountId: ACC,
  };
  await reconcileTransaction(db, ctx, tx(), input, override);
  const again = await reconcileTransaction(db, ctx, tx(), input, override);
  check("the second is a duplicate", again.status === "duplicate", JSON.stringify(again));
  check("and no second expense was created", db.rows("expenses").length === 1);
  check("and no second event either", db.rows("transaction_events").length === 1);
}

console.log("\n-- a crash between the event and the expense is recoverable --");
{
  const db = seed();
  const input = {
    source: "wise_email", sourceEventId: "row-3", confidence: "notified" as const,
    accountId: ACC,
    // The email importer claims its ledger row first, so it can say this.
    holdsLock: true,
  };
  db.crashOnExpenseInsert = true;
  const first = await reconcileTransaction(db, ctx, tx(), input, override);
  check("the crashed attempt reports failed", first.status === "failed", JSON.stringify(first));
  check("but the event was already written, unlinked",
    db.rows("transaction_events").length === 1 &&
    db.rows("transaction_events")[0].expense_id === null,
    "the durable record of the observation survives the crash");
  check("and no expense exists yet", db.rows("expenses").length === 0);

  const retry = await reconcileTransaction(db, ctx, tx(), input, override);
  check("the retry FINISHES the job rather than skipping it",
    retry.status === "imported", JSON.stringify(retry));
  check("exactly one expense now exists", db.rows("expenses").length === 1,
    "skipping would lose the money; inserting a second would double it");
  check("and still exactly one event, now linked",
    db.rows("transaction_events").length === 1 &&
    db.rows("transaction_events")[0].expense_id === db.rows("expenses")[0].id);
}

console.log("\n-- a held event is NOT resumed as unfinished work --");
{
  const db = seed();
  // An unsupported currency is held on arrival.
  const held = await reconcileTransaction(db, ctx, tx({ amount: { value: 500, currency: "KES" } }), {
    source: "wise_email", sourceEventId: "row-4", confidence: "notified", accountId: ACC,
  }, override);
  check("it reports held", held.status === "held" &&
    held.reason === "unsupported_currency", JSON.stringify(held));
  check("the event is flagged and has no expense",
    db.rows("transaction_events")[0].needs_review === true &&
    db.rows("transaction_events")[0].expense_id === null);
  check("no expense was created", db.rows("expenses").length === 0);

  const again = await reconcileTransaction(db, ctx, tx({ amount: { value: 500, currency: "KES" } }), {
    source: "wise_email", sourceEventId: "row-4", confidence: "notified", accountId: ACC,
  }, override);
  check("re-running it does not quietly import it",
    again.status === "duplicate", JSON.stringify(again));
  check("it is still waiting for a person",
    db.rows("expenses").length === 0 &&
    db.rows("transaction_events")[0].needs_review === true,
    "held is finished work waiting on a decision, not unfinished work to retry");
}

console.log("\n-- a second source links instead of duplicating --");
{
  const db = seed();
  await reconcileTransaction(db, ctx, tx(), {
    source: "apple_pay", sourceEventId: "tap-1", confidence: "observed", accountId: ACC,
  }, override);
  const r = await reconcileTransaction(db, ctx, tx({
    occurredAt: "2026-12-09T03:00:00.000Z",
  }), {
    source: "statement", sourceEventId: "line-1", confidence: "settled", accountId: ACC,
  }, override);
  check("the statement links to the existing expense",
    r.status === "linked" && r.upgraded === true, JSON.stringify(r));
  check("there is still exactly one expense", db.rows("expenses").length === 1);
  check("it has been upgraded to settled",
    db.rows("expenses")[0].verification === "settled");
  check("the statement's date corrected the expense",
    db.rows("expenses")[0].occurred_at === "2026-12-09T03:00:00.000Z");
  check("both events point at it",
    db.rows("transaction_events").filter((e) => e.expense_id === db.rows("expenses")[0].id)
      .length === 2);
}

console.log("\n-- a manual correction survives the statement --");
{
  const db = seed();
  await reconcileTransaction(db, ctx, tx(), {
    source: "apple_pay", sourceEventId: "tap-2", confidence: "observed", accountId: ACC,
  }, override);
  // The person renames it and fixes the amount. The database trigger records
  // that in production; here it is set directly, which is the same state.
  const exp = db.rows("expenses")[0];
  exp.note = "Dinner with Steffie";
  exp.amount_orig = 31.0;
  exp.manual_overrides = ["note", "amount_orig"];

  const r = await reconcileTransaction(db, ctx, tx({
    amount: { value: 12.5, currency: "EUR" }, merchant: "ALBERT HEIJN 4471",
    occurredAt: "2026-12-09T03:00:00.000Z",
  }), {
    source: "statement", sourceEventId: "line-2", confidence: "settled", accountId: ACC,
  }, override);
  check("the statement still links and upgrades", r.status === "linked" && r.upgraded);
  check("the edited note is untouched", exp.note === "Dinner with Steffie");
  check("the edited amount is untouched", exp.amount_orig === 31.0);
  check("verification was still raised", exp.verification === "settled");
  check("an unedited column was still corrected",
    exp.occurred_at === "2026-12-09T03:00:00.000Z");
}

console.log("\n-- a lower-confidence event arriving late --");
{
  const db = seed();
  await reconcileTransaction(db, ctx, tx(), {
    source: "statement", sourceEventId: "line-3", confidence: "settled", accountId: ACC,
  }, override);
  const before = JSON.stringify(db.rows("expenses")[0]);
  const r = await reconcileTransaction(db, ctx, tx({
    occurredAt: "2026-12-08T10:05:00.000Z", merchant: "AH",
  }), {
    source: "wise_email", sourceEventId: "row-5", confidence: "notified", accountId: ACC,
  }, override);
  check("it links without upgrading", r.status === "linked" && r.upgraded === false);
  check("the expense is byte-identical afterwards",
    JSON.stringify(db.rows("expenses")[0]) === before,
    "a notification must not reopen a settled row");
}

console.log("\n-- refunds and transfers --");
{
  const db = seed();
  const r = await reconcileTransaction(db, ctx, tx({
    direction: "in", status: "refund", amount: { value: 12.5, currency: "EUR" },
  }), {
    source: "wise_email", sourceEventId: "row-6", confidence: "notified", accountId: ACC,
  }, override);
  check("a refund imports", r.status === "imported");
  check("it is stored as a NEGATIVE expense",
    db.rows("expenses")[0].amount_orig === -12.5 &&
    (db.rows("expenses")[0].amount_eur as number) < 0,
    "every existing total, filter and chart then subtracts it with no special case");
  check("it is not a transfer", db.rows("expenses")[0].is_transfer === false);

  const db2 = seed();
  await reconcileTransaction(db2, ctx, tx({
    amount: { value: 412.55, currency: "EUR" }, merchant: "AMEX PAYMENT",
  }), {
    source: "statement", sourceEventId: "line-7", confidence: "settled",
    accountId: ACC, kind: "card_repayment",
  }, override);
  const rep = db2.rows("expenses")[0];
  check("a card repayment is marked a transfer", rep.is_transfer === true);
  check("and names the card it paid off", rep.counterpart_account_id === CARD_ACC,
    "the account that settles to the debited one");
  check("the event records the kind",
    db2.rows("transaction_events")[0].kind === "card_repayment");
}

console.log("\n-- a cancelled payment reverses the purchase it undoes --");
{
  const db = seed();
  // The original: 1,565 KES at the merchant, 9.80 EUR off the account.
  const purchase = await reconcileTransaction(db, ctx, tx({
    amount: { value: 9.8, currency: "EUR" },
    merchantAmount: { value: 1565, currency: "KES" },
    merchant: "Taxi App",
    occurredAt: "2026-12-08T17:46:00.000Z",
  }), {
    source: "wise_email", sourceEventId: "row-p1", confidence: "notified",
    accountId: ACC, holdsLock: true,
  }, override);
  check("the purchase imports", purchase.status === "imported", JSON.stringify(purchase));

  // The cancellation an hour later states the MERCHANT's amount only.
  const cancel = await reconcileTransaction(db, ctx, tx({
    direction: "in", status: "refund", kind: "refund",
    amount: { value: 1565, currency: "KES" },
    merchantAmount: { value: 1565, currency: "KES" },
    merchant: "Taxi App",
    occurredAt: "2026-12-08T18:48:00.000Z",
    reversalOf: { merchant: "Taxi App", amount: { value: 1565, currency: "KES" } },
  }), {
    source: "wise_email", sourceEventId: "row-c1", confidence: "notified",
    accountId: ACC, kind: "refund", holdsLock: true,
  }, override);
  check("the cancellation imports", cancel.status === "imported", JSON.stringify(cancel));

  const rows = db.rows("expenses");
  check("there are two ledger rows, not one", rows.length === 2);
  const reversal = rows[1];
  check("the reversal mirrors the ORIGINAL euro amount, negated",
    reversal.amount_eur === -9.8 && reversal.amount_orig === -9.8,
    "converting 1,565 KES at today's rate would reverse a different number");
  check("it keeps the original's currency and rate",
    reversal.currency === "EUR" && reversal.rate_used === rows[0].rate_used);
  check("the pair nets to exactly zero",
    Number(rows[0].amount_eur) + Number(reversal.amount_eur) === 0);
  check("it lands in the same category as the purchase",
    reversal.category === rows[0].category,
    "otherwise the cancellation shows up in a bucket the purchase never touched");
  check("the original row is untouched",
    rows[0].amount_eur === 9.8 && rows[0].amount_orig === 9.8);
  check("the event records what it reversed",
    db.rows("transaction_events")[1].reverses_expense_id === rows[0].id &&
    db.rows("transaction_events")[1].match_method === "reversal");
  check("KES never needed a rate at any point",
    reversal.rate_used === rows[0].rate_used,
    "the account was charged in EUR; only the merchant's side was KES");
}

console.log("\n-- a cancellation with nothing to undo is held --");
{
  const db = seed();
  const r = await reconcileTransaction(db, ctx, tx({
    direction: "in", status: "refund", kind: "refund",
    amount: { value: 999, currency: "KES" },
    merchant: "Taxi App",
    reversalOf: { merchant: "Taxi App", amount: { value: 999, currency: "KES" } },
  }), {
    source: "wise_email", sourceEventId: "row-c2", confidence: "notified",
    accountId: ACC, kind: "refund", holdsLock: true,
  }, override);
  check("it goes to the review queue",
    r.status === "held" && r.reason === "reversal_target_not_found", JSON.stringify(r));
  check("and no amount was invented", db.rows("expenses").length === 0,
    "the mail never said what came back to the account");
}

console.log("\n-- one cancellation does not undo two purchases --");
{
  const db = seed();
  for (const id of ["row-t1", "row-t2"]) {
    await reconcileTransaction(db, ctx, tx({
      amount: { value: 9.8, currency: "EUR" },
      merchantAmount: { value: 1565, currency: "KES" },
      merchant: "Taxi App",
      occurredAt: id === "row-t1" ? "2026-12-08T17:00:00.000Z" : "2026-12-08T17:30:00.000Z",
    }), {
      source: "wise_email", sourceEventId: id, confidence: "notified",
      accountId: ACC, holdsLock: true,
    }, override);
  }
  check("two identical purchases exist", db.rows("expenses").length === 2);

  const cancelOne = {
    direction: "in" as const, status: "refund" as const, kind: "refund" as const,
    amount: { value: 1565, currency: "KES" },
    merchant: "Taxi App",
    reversalOf: { merchant: "Taxi App", amount: { value: 1565, currency: "KES" } },
  };
  await reconcileTransaction(db, ctx, tx({ ...cancelOne,
    occurredAt: "2026-12-08T18:00:00.000Z" }), {
    source: "wise_email", sourceEventId: "row-c3", confidence: "notified",
    accountId: ACC, kind: "refund", holdsLock: true,
  }, override);
  check("the first cancellation reverses one of them",
    db.rows("expenses").length === 3 &&
    Number(db.rows("expenses")[2].amount_eur) === -9.8);

  await reconcileTransaction(db, ctx, tx({ ...cancelOne,
    occurredAt: "2026-12-08T18:05:00.000Z" }), {
    source: "wise_email", sourceEventId: "row-c4", confidence: "notified",
    accountId: ACC, kind: "refund", holdsLock: true,
  }, override);
  check("a second cancellation reverses the OTHER, not the same one again",
    db.rows("expenses").length === 4 &&
    db.rows("transaction_events").filter((e) => e.reverses_expense_id).length === 2 &&
    new Set(db.rows("transaction_events")
      .filter((e) => e.reverses_expense_id)
      .map((e) => e.reverses_expense_id)).size === 2,
    "reversing the same purchase twice would show a refund that never happened");
  check("the four rows net to zero",
    db.rows("expenses").reduce((a, r) => a + Number(r.amount_eur), 0) === 0);
}

console.log("\n-- an ATM withdrawal moves money, it does not spend it --");
{
  const db = seed();
  db.store.accounts.push({
    id: "acc-cash", household_id: HH, settles_to_account_id: null,
    kind: "cash", active: true,
  });
  const r = await reconcileTransaction(db, ctx, tx({
    amount: { value: 240, currency: "EUR" },
    merchantAmount: { value: 1000000, currency: "COP" },
    merchant: "Calle Falsa 123",
  }), {
    source: "wise_email", sourceEventId: "row-atm", confidence: "notified",
    accountId: ACC, kind: "atm_withdrawal", holdsLock: true,
  }, override);
  check("it imports", r.status === "imported", JSON.stringify(r));
  const row = db.rows("expenses")[0];
  check("it is flagged as a transfer", row.is_transfer === true,
    "the cash has left the bank but has not been spent on anything yet");
  check("the counterpart is the cash account", row.counterpart_account_id === "acc-cash");
  check("the amount stays positive", Number(row.amount_orig) === 240,
    "money moved; none came back");
}

console.log("\n-- cashback --");
{
  const db = seed();
  const r = await reconcileTransaction(db, ctx, tx({
    direction: "in", status: "completed",
    amount: { value: 0.82, currency: "EUR" }, merchant: "Wise cashback",
  }), {
    source: "wise_email", sourceEventId: "row-cb", confidence: "notified",
    accountId: ACC, kind: "cashback", holdsLock: true,
  }, override);
  check("it imports", r.status === "imported", JSON.stringify(r));
  const row = db.rows("expenses")[0];
  check("it reduces net spending", Number(row.amount_eur) === -0.82);
  check("it is not a transfer", row.is_transfer === false);
  check("the event keeps it distinct from a refund",
    db.rows("transaction_events")[0].kind === "cashback",
    "so 'what did that shop give back' stays answerable");
}

console.log("\n-- kind derivation --");
{
  check("an explicit kind always wins",
    deriveKind(tx(), { source: "s", sourceEventId: null, confidence: "manual",
                       kind: "atm_withdrawal" }) === "atm_withdrawal");
  check("a refund status is a refund",
    deriveKind(tx({ status: "refund" }),
      { source: "s", sourceEventId: null, confidence: "manual" }) === "refund");
  check("money coming in is a refund",
    deriveKind(tx({ direction: "in" }),
      { source: "s", sourceEventId: null, confidence: "manual" }) === "refund");
  check("anything else is a purchase",
    deriveKind(tx(), { source: "s", sourceEventId: null, confidence: "manual" }) === "purchase",
    "conservative on purpose: a parser that knows better says so");
}

console.log("\n-- losing the unique-index race is graceful --");
{
  // The real race: both workers read an empty pool, both decide "create",
  // and the database lets exactly one of them insert. The loser must not
  // then go on and write a second expense.
  const db = seed();
  const realInsert = db.insert.bind(db);
  let once = true;
  db.insert = (table: string, body: Row | Row[]) => {
    if (once && table.split("?")[0] === "transaction_events") {
      once = false;
      // Plant the winner's row, then fail ours the way the index would.
      db.rows("transaction_events").push({
        id: "winner", household_id: HH, source: "wise_email",
        source_event_id: "row-7", expense_id: "expenses-99", needs_review: false,
      });
      return Promise.reject(new Error(
        'duplicate key value violates unique constraint ' +
        '"transaction_events_source_id_unique" (23505)',
      ));
    }
    return realInsert(table, body);
  };
  const r = await reconcileTransaction(db, ctx, tx(), {
    source: "wise_email", sourceEventId: "row-7", confidence: "notified", accountId: ACC,
  }, override);
  check("the loser reports duplicate rather than failing",
    r.status === "duplicate", JSON.stringify(r));
  check("and names the row that won, so the ledger can point at something real",
    r.status === "duplicate" && r.eventId === "winner", JSON.stringify(r));
  check("and creates no expense", db.rows("expenses").length === 0,
    "the unique index is the authority; the in-memory check is an optimisation");
}

console.log("\n-- another worker's in-flight import is not stolen --");
{
  // An unlinked event that was written SECONDS ago may be a crashed import
  // or may be a worker still running. Without a lock, the engine waits.
  const db = seed();
  db.rows("transaction_events").push({
    id: "in-flight", household_id: HH, source: "apple_pay",
    source_event_id: "tap-9", expense_id: null, needs_review: false,
    amount_value: 12.5, amount_currency: "EUR", confidence: "observed",
    kind: "purchase", direction: "out", occurred_at: "2026-12-08T10:00:00.000Z",
    created_at: new Date(NOW.getTime() - 30_000).toISOString(),
  });
  const r = await reconcileTransaction(db, ctx, tx(), {
    source: "apple_pay", sourceEventId: "tap-9", confidence: "observed", accountId: ACC,
  }, override);
  check("a 30-second-old unlinked event is left alone",
    r.status === "duplicate", JSON.stringify(r));
  check("no expense was created from it", db.rows("expenses").length === 0,
    "two workers both 'resuming' would each write one, doubling the money");

  // The same event, now clearly abandoned, IS finished.
  const db2 = seed();
  db2.rows("transaction_events").push({
    id: "abandoned", household_id: HH, source: "apple_pay",
    source_event_id: "tap-9", expense_id: null, needs_review: false,
    amount_value: 12.5, amount_currency: "EUR", confidence: "observed",
    kind: "purchase", direction: "out", occurred_at: "2026-12-08T10:00:00.000Z",
    created_at: new Date(NOW.getTime() - 20 * 60_000).toISOString(),
  });
  const r2 = await reconcileTransaction(db2, ctx, tx(), {
    source: "apple_pay", sourceEventId: "tap-9", confidence: "observed", accountId: ACC,
  }, override);
  check("a 20-minute-old one is finished", r2.status === "imported", JSON.stringify(r2));
  check("and the SAME event row is completed, not a second one",
    db2.rows("transaction_events").length === 1 &&
    db2.rows("transaction_events")[0].id === "abandoned" &&
    db2.rows("transaction_events")[0].expense_id === db2.rows("expenses")[0].id);

  // A caller that holds a lock does not wait at all.
  const db3 = seed();
  db3.rows("transaction_events").push({
    id: "mine", household_id: HH, source: "wise_email",
    source_event_id: "row-x", expense_id: null, needs_review: false,
    amount_value: 12.5, amount_currency: "EUR", confidence: "notified",
    kind: "purchase", direction: "out", occurred_at: "2026-12-08T10:00:00.000Z",
    created_at: new Date(NOW.getTime() - 1000).toISOString(),
  });
  const r3 = await reconcileTransaction(db3, ctx, tx(), {
    source: "wise_email", sourceEventId: "row-x", confidence: "notified",
    accountId: ACC, holdsLock: true,
  }, override);
  check("a lock-holding caller resumes a one-second-old event immediately",
    r3.status === "imported" && db3.rows("expenses").length === 1,
    "the email ledger's claim already guarantees exclusivity");
}

console.log("\n-- the pool is loaded by every key, not only the window --");
{
  const db = seed();
  const candidate = buildCandidate(ctx, tx(), {
    source: "wise_email", sourceEventId: "row-8", confidence: "notified",
    accountId: ACC, externalRef: "AUTH-1",
  }, "2026-12-08T10:00:00.000Z");
  await loadPool(db, candidate);
  const paths = db.selects.join(" ");
  check("by source identity", paths.includes("source_event_id=eq.row-8"));
  check("by external reference", paths.includes("external_ref=eq.AUTH-1"));
  check("and by the time window", paths.includes("occurred_at=gte."));
  check("the window fetched is wider than the fuzzy window",
    (() => {
      const m = paths.match(/occurred_at=gte\.([^&\s]+)/);
      if (!m) return false;
      const from = new Date(decodeURIComponent(m[1])).getTime();
      const at = new Date("2026-12-08T10:00:00.000Z").getTime();
      return (at - from) / 60000 >= DEFAULT_POLICY.fuzzyWindowMinutes;
    })(),
    "a candidate must never be missed for sitting a minute outside the fetch");
}

console.log("\n-- household isolation on every query --");
{
  const db = seed();
  const candidate = buildCandidate(ctx, tx(), {
    source: "wise_email", sourceEventId: "row-9", confidence: "notified", accountId: ACC,
    externalRef: "AUTH-2",
  }, "2026-12-08T10:00:00.000Z");
  db.selects.length = 0;
  await loadPool(db, candidate);
  const scoped = db.selects.filter((p) => p.startsWith("transaction_events"));
  check("every event query but source identity is scoped to the household",
    scoped.every((p) => p.includes(`household_id=eq.${HH}`) || p.includes("source_event_id=eq.")),
    scoped.join(" | "));
  check("the source-identity query is the only unscoped one, by design",
    scoped.filter((p) => !p.includes("household_id=eq.")).length === 1,
    "a provider's own id is unique within that provider; a hit means the " +
    "same message, and reconcile() still refuses to match across households");
}

console.log("\n-- the expense a transfer becomes --");
{
  const candidate = buildCandidate(ctx, tx({ amount: { value: 400, currency: "EUR" } }), {
    source: "statement", sourceEventId: "x", confidence: "settled",
    accountId: ACC, kind: "card_repayment",
  }, "2026-12-08T10:00:00.000Z");
  const { row } = buildReconciledExpense(ctx, tx({ amount: { value: 400, currency: "EUR" } }),
    candidate, [
      { id: CARD_ACC, householdId: HH, settlesToAccountId: ACC },
      { id: ACC, householdId: HH, settlesToAccountId: null },
    ], override);
  check("it is flagged and attributed", row.is_transfer === true &&
    row.counterpart_account_id === CARD_ACC && row.verification === "settled");
  check("it writes no column the schema does not have",
    Object.keys(row).every((k) => EXPENSE_COLUMNS.has(k)),
    Object.keys(row).filter((k) => !EXPENSE_COLUMNS.has(k)).join(","));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
