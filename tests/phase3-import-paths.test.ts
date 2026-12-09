// Both import paths, end to end, on the same messages.
//
//   node --experimental-strip-types tests/phase3-import-paths.test.ts
//
// Phase 3's riskiest property is not that the engine works. It is that the
// OLD path still behaves exactly as it did while the flag is off — because
// that is what is running in production right now, and the new templates
// changed what the parser hands it.
//
// So every case below runs twice, over the same message, and asserts both
// answers:
//
//   flag off   what production does today
//   flag on    what it will do once RECONCILE_ENABLED is set
//
// The flag is read from the environment at call time, so flipping it here is
// enough to exercise both. That is also why the production default must be
// off rather than absent-means-on.

import {
  claimMessage, importClaimedMessage,
} from "../supabase/functions/_shared/email-import-core.ts";
import type { InboundMessage } from "../supabase/functions/_shared/inbound-types.ts";
import type { Row } from "../supabase/functions/_shared/import-core.ts";
import { reconcileTransaction } from "../supabase/functions/_shared/reconcile-import.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

// --- the flag ---------------------------------------------------------------
// reconcileEnabled() reads globalThis.Deno.env.get, so a stub is all it takes.
let FLAG = "";
(globalThis as unknown as { Deno: unknown }).Deno = {
  env: { get: (k: string) => (k === "RECONCILE_ENABLED" ? FLAG : undefined) },
};

// --- a fake PostgREST with the constraints that matter ----------------------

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

const HH = "hh-1";
const ACC = "acc-wise";
const USER = "user-1";

class FakeDb {
  store: Record<string, Row[]> = {};
  seq = 0;
  rows(t: string) { return (this.store[t] ??= []); }
  select(path: string): Promise<Row[]> {
    const [table, qs] = path.split("?");
    const params = new URLSearchParams(qs ?? "");
    let rows = this.rows(table).map((r) => ({ ...r }));
    for (const [k, v] of params) {
      if (["select", "limit", "order", "on_conflict"].includes(k)) continue;
      const val = decodeURIComponent(v);
      if (val.startsWith("eq.")) {
        rows = rows.filter((r) => String(r[k] ?? "") === val.slice(3));
      } else if (val.startsWith("neq.")) {
        rows = rows.filter((r) => String(r[k] ?? "") !== val.slice(4));
      } else if (val.startsWith("gte.")) {
        rows = rows.filter((r) => String(r[k] ?? "") >= val.slice(4));
      } else if (val.startsWith("lte.")) {
        rows = rows.filter((r) => String(r[k] ?? "") <= val.slice(4));
      } else if (val === "is.true") {
        rows = rows.filter((r) => r[k] === true);
      }
    }
    return Promise.resolve(rows);
  }
  insert(table: string, body: Row | Row[]): Promise<Row[]> {
    const t = table.split("?")[0];
    const list = Array.isArray(body) ? body : [body];
    // PostgREST's `on_conflict=a,b` with resolution=ignore-duplicates: a row
    // that already exists on those columns is NOT inserted and NOT returned.
    // That empty result is exactly how claimMessage() learns the message was
    // seen before, so a fake without it makes every claim look like a first.
    const conflict = (table.split("?")[1] ?? "")
      .split("&").find((p) => p.startsWith("on_conflict="));
    if (conflict) {
      const keys = decodeURIComponent(conflict.slice("on_conflict=".length)).split(",");
      const kept = list.filter((r) =>
        !this.rows(t).some((e) => keys.every((k) => String(e[k] ?? "") === String(r[k] ?? ""))));
      if (kept.length === 0) return Promise.resolve([]);
      list.length = 0;
      list.push(...kept);
    }
    const out: Row[] = [];
    for (const r of list) {
      const cols = SCHEMA[t];
      if (cols) {
        const bad = Object.keys(r).filter((k) => !cols.has(k));
        if (bad.length) {
          return Promise.reject(new Error(
            `PGRST204: column "${bad[0]}" of relation "${t}" does not exist`));
        }
      }
      if (t === "transaction_events" && r.source_event_id != null) {
        if (this.rows(t).some((e) =>
          e.source === r.source && e.source_event_id === r.source_event_id)) {
          return Promise.reject(new Error(
            'duplicate key value violates unique constraint ' +
            '"transaction_events_source_id_unique" (23505)'));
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
    const id = decodeURIComponent(params.get("id") ?? "").replace(/^eq\./, "");
    for (const r of this.rows(table)) if (String(r.id) === id) Object.assign(r, body);
    return Promise.resolve([]);
  }
}

function seed(): FakeDb {
  const db = new FakeDb();
  db.store.profiles = [{ id: USER, household_id: HH, slot: 0 }];
  db.store.households = [{ id: HH, usd_per_eur: 1.08, cop_per_eur: 4500,
    timezone: "America/Bogota" }];
  db.store.household_categories = [];
  db.store.expenses = [];
  db.store.transaction_events = [];
  db.store.email_import_messages = [];
  db.store.accounts = [
    { id: ACC, household_id: HH, label: "Wise", active: true, kind: "ewallet",
      settles_to_account_id: null },
    { id: "acc-cash", household_id: HH, label: "Cash", active: true, kind: "cash",
      settles_to_account_id: null },
  ];
  return db;
}

const NOW = new Date("2026-12-09T12:00:00.000Z");

const wrapped = (lines: string[]) =>
  " Wise. Your account for the world's money\n\n| Hello Someone, |\n\n" +
  lines.map((l) => `| ${l} |`).join("\n") + "\n\n| Thanks, |\n| The Wise team |\n";

const message = (body: string, over: Partial<InboundMessage> = {}): InboundMessage => ({
  from: "Wise <noreply@wise.com>",
  to: "someone@example.test",
  subject: "A Wise notification",
  text: body,
  html: null,
  rfcMessageId: `<${Math.random().toString(36).slice(2)}@wise.com>`,
  receivedAt: "2026-12-08T10:00:00.000Z",
  ...over,
} as InboundMessage);

/** Claims a ledger row the way the real importer does, then imports it. */
async function runImport(db: FakeDb, msg: InboundMessage, rowId: string) {
  db.rows("email_import_messages").push({
    id: rowId, connection_id: "conn-1", user_id: USER, source: "gmail",
    provider_message_id: rowId, rfc_message_id: msg.rfcMessageId,
    status: "received", received_at: msg.receivedAt,
  });
  return await importClaimedMessage(db as never, {
    rowId, connectionId: "conn-1", userId: USER, message: msg, now: NOW,
  });
}

const CARD_PAYMENT = wrapped([
  "# You spent 71,362 COP at Corner Shop.",
  "This used 19.76 EUR from your Wise account.",
]);
const WITHDRAWAL = wrapped([
  "# You withdrew 1,000,000 COP at Calle Falsa 123.",
  "And you used 240.00 EUR from your account.",
]);
const REFUND = wrapped([
  "# Tram Company refunded you 27.30 EUR.",
  "It's back in your account and ready to use.",
]);
const CASHBACK = wrapped([
  "# You’ve received cashback for November.",
  "Here's what we've paid you:",
]) + "\n| * 0.82 EUR |\n| Your annualised cashback rates are: |\n| * EUR: 1.2% |\n";
const MARKETING = "Turn on Interest to boost your money while sending and spending it";

const ledger = (db: FakeDb) => db.rows("email_import_messages")[0];

// ---------------------------------------------------------------------------

console.log("-- FLAG OFF: production today --");
FLAG = "";
{
  const db = seed();
  const r = await runImport(db, message(CARD_PAYMENT), "m1");
  check("a card payment still imports", r.outcome === "imported", JSON.stringify(r));
  check("exactly one expense", db.rows("expenses").length === 1);
  check("the amount is what left the account",
    db.rows("expenses")[0].amount_orig === 19.76 &&
    db.rows("expenses")[0].currency === "EUR");
  check("NO transaction_event is written",
    db.rows("transaction_events").length === 0,
    "the engine is off; nothing about this row may change");
  check("the ledger row records the expense",
    ledger(db).status === "imported" && ledger(db).expense_id === db.rows("expenses")[0].id);
}
{
  const db = seed();
  const r = await runImport(db, message(WITHDRAWAL), "m2");
  check("an ATM withdrawal is SKIPPED, not booked as spend",
    r.outcome === "skipped" && r.reason === "kind_needs_engine_atm_withdrawal",
    JSON.stringify(r));
  check("and creates no expense", db.rows("expenses").length === 0,
    "the legacy row has no transfer flag, so importing it would be wrong");
}
{
  const db = seed();
  const r = await runImport(db, message(REFUND), "m3");
  check("a refund is skipped as incoming, exactly as before",
    r.outcome === "skipped" && r.reason === "incoming", JSON.stringify(r));
  check("no expense", db.rows("expenses").length === 0);
}
{
  const db = seed();
  const r = await runImport(db, message(CASHBACK), "m4");
  check("cashback is skipped as incoming", r.outcome === "skipped", JSON.stringify(r));
}
{
  const db = seed();
  const r = await runImport(db, message(MARKETING, {
    from: "Wise <noreply@info.wise.com>", subject: "Ready to earn a return?",
  }), "m5");
  check("marketing is skipped, not reported as a parser failure",
    r.outcome === "skipped" && r.reason === "wise_marketing", JSON.stringify(r));
  check("the ledger says so too", ledger(db).status === "skipped");
}

console.log("\n-- FLAG ON: what switching it on does --");
FLAG = "1";
{
  const db = seed();
  const r = await runImport(db, message(CARD_PAYMENT), "m1");
  check("a card payment still imports", r.outcome === "imported", JSON.stringify(r));
  check("still exactly one expense", db.rows("expenses").length === 1);
  check("the amount is unchanged by the engine",
    db.rows("expenses")[0].amount_orig === 19.76 &&
    db.rows("expenses")[0].currency === "EUR" &&
    db.rows("expenses")[0].amount_eur === 19.76,
    "the engine must not alter what the old path produced for the same mail");
  check("an event is now written too",
    db.rows("transaction_events").length === 1 &&
    db.rows("transaction_events")[0].expense_id === db.rows("expenses")[0].id);
  check("it is attributed to the Wise account",
    db.rows("expenses")[0].account_id === ACC &&
    db.rows("expenses")[0].verification === "notified");
  check("it is not a transfer", db.rows("expenses")[0].is_transfer === false);
}
{
  const db = seed();
  const r = await runImport(db, message(WITHDRAWAL), "m2");
  check("an ATM withdrawal now imports", r.outcome === "imported", JSON.stringify(r));
  const e = db.rows("expenses")[0];
  check("as a transfer, not as spend", e.is_transfer === true);
  check("into the cash account", e.counterpart_account_id === "acc-cash");
  check("with the euro amount that left the bank", e.amount_orig === 240);
  check("the event records the kind",
    db.rows("transaction_events")[0].kind === "atm_withdrawal");
}
{
  const db = seed();
  const r = await runImport(db, message(REFUND), "m3");
  check("a refund now imports", r.outcome === "imported", JSON.stringify(r));
  check("as a NEGATIVE expense",
    Number(db.rows("expenses")[0].amount_eur) === -27.3 &&
    Number(db.rows("expenses")[0].amount_orig) === -27.3,
    "so every existing total subtracts it with no special case");
  check("it is not a transfer", db.rows("expenses")[0].is_transfer === false);
}
{
  const db = seed();
  const r = await runImport(db, message(CASHBACK), "m4");
  check("cashback now imports", r.outcome === "imported", JSON.stringify(r));
  check("as a negative expense", Number(db.rows("expenses")[0].amount_eur) === -0.82);
  check("kept distinct from a refund",
    db.rows("transaction_events")[0].kind === "cashback");
}
{
  const db = seed();
  const r = await runImport(db, message(MARKETING, {
    from: "Wise <noreply@info.wise.com>",
  }), "m5");
  check("marketing is still skipped with the engine on",
    r.outcome === "skipped" && r.reason === "wise_marketing", JSON.stringify(r));
  check("and reaches neither table",
    db.rows("expenses").length === 0 && db.rows("transaction_events").length === 0);
}

console.log("\n-- a cancellation nets the purchase out --");
{
  const db = seed();
  await runImport(db, message(wrapped([
    "# You spent 1,565 KES at Taxi App.",
    "This used 9.80 EUR from your Wise account.",
  ])), "p1");
  check("the purchase imports", db.rows("expenses").length === 1);

  const r = await runImport(db, message(wrapped([
    "Taxi App cancelled your payment of 1,565 KES.",
    "The money is back in your account and ready to use.",
  ])), "c1");
  check("the cancellation imports", r.outcome === "imported", JSON.stringify(r));
  check("two rows that sum to zero",
    db.rows("expenses").length === 2 &&
    db.rows("expenses").reduce((a, x) => a + Number(x.amount_eur), 0) === 0,
    "the euro figure is mirrored from the original, never reconverted");
  check("the original is untouched", Number(db.rows("expenses")[0].amount_eur) === 9.8);
  check("the event records what it reversed",
    db.rows("transaction_events")[1].reverses_expense_id === db.rows("expenses")[0].id);
  check("KES never needed a rate",
    db.rows("expenses")[1].currency === "EUR",
    "the account was charged in EUR; only the merchant's side was KES");
}

console.log("\n-- multi-currency cashback --");
{
  FLAG = "1";
  const db = seed();
  const body = wrapped([
    "# You\u2019ve received cashback for November.",
    "Here's what we've paid you:",
  ]) + "\n| * 0.82 EUR |\n| * 1.40 USD |\n| Your annualised cashback rates are: |\n" +
    "| * EUR: 1.2% |\n| * USD: 2.0% |\n";
  const r = await runImport(db, message(body), "cb1");
  check("the message imports", r.outcome === "imported", JSON.stringify(r));
  check("TWO ledger rows, one per currency", db.rows("expenses").length === 2,
    "summing across currencies is nonsense and keeping one loses money");
  const byCur = Object.fromEntries(db.rows("expenses").map((e) => [e.currency, e]));
  check("each keeps its own original amount and currency",
    Number(byCur.EUR.amount_orig) === -0.82 && Number(byCur.USD.amount_orig) === -1.4,
    JSON.stringify(db.rows("expenses").map((e) => [e.currency, e.amount_orig])));
  check("the USD one is converted at the household's USD rate, not EUR's",
    Math.abs(Number(byCur.USD.amount_eur) + 1.4 / 1.08) < 0.01,
    String(byCur.USD.amount_eur));
  check("both are cashback events",
    db.rows("transaction_events").every((e) => e.kind === "cashback") &&
    db.rows("transaction_events").length === 2);
  check("each event has its own id derived from the ledger row",
    db.rows("transaction_events").map((e) => e.source_event_id).sort().join(",") ===
      "cb1,cb1:1");

  // The whole point of deriving the ids: a retry must reproduce them.
  const again = await importClaimedMessage(db as never, {
    rowId: "cb1", connectionId: "conn-1", userId: USER,
    message: message(body), now: NOW,
  });
  check("a retry creates no third or fourth row",
    db.rows("expenses").length === 2 && db.rows("transaction_events").length === 2,
    JSON.stringify(again));
}

console.log("\n-- an outbound transfer asks rather than guessing --");
{
  FLAG = "1";
  const db = seed();
  const body = wrapped([
    "# 880 GBP is now in Alex Example\u2019s account.",
    "## Transfer details",
    "Amount: 1,059.36 EUR Rate: 1 EUR = 0.8351 GBP Wise fee: 5.59 EUR Transfer Number: #2526528882",
  ]);
  const r = await runImport(db, message(body), "tr1");
  check("it is held for review",
    r.outcome === "skipped" && r.reason === "review:transfer_destination_unknown",
    JSON.stringify(r));
  check("no ledger row is created either way", db.rows("expenses").length === 0,
    "calling it a transfer hides real money leaving; calling it spending " +
    "counts a move between your own accounts as consumption");
  check("the observation is kept, flagged",
    db.rows("transaction_events").length === 1 &&
    db.rows("transaction_events")[0].needs_review === true &&
    db.rows("transaction_events")[0].review_reason === "transfer_destination_unknown");
  check("the transfer number is stored for later matching",
    db.rows("transaction_events")[0].external_ref === "2526528882");
}

console.log("\n-- a transfer to the household's OWN account is recognised --");
{
  FLAG = "1";
  const db = seed();
  db.store.accounts.push({
    id: "acc-savings", household_id: HH, label: "Savings Pot", active: true,
    kind: "payment", settles_to_account_id: null,
  });
  const body = wrapped([
    "# 500 EUR is now in Savings Pot\u2019s account.",
    "## Transfer details",
    "Amount: 500.00 EUR Transfer Number: #777111",
  ]);
  const r = await runImport(db, message(body), "tr2");
  check("it imports", r.outcome === "imported", JSON.stringify(r));
  const row = db.rows("expenses")[0];
  check("as a transfer, excluded from spend", row.is_transfer === true);
  check("naming the account it went to", row.counterpart_account_id === "acc-savings");
}

console.log("\n-- repeated imports never duplicate --");
{
  // The first line of defence is the LEDGER CLAIM, and it is the same on
  // both paths: email_import_messages is unique on
  // (connection_id, provider_message_id), so a message already imported is
  // never handed to the importer a second time.
  for (const flag of ["", "1"]) {
    FLAG = flag;
    const db = seed();
    const msg = message(CARD_PAYMENT);
    const claimArgs = {
      connectionId: "conn-1", userId: USER, source: "gmail",
      providerMessageId: "g-1", fromAddress: "noreply@wise.com",
      receivedAt: msg.receivedAt as string,
    };
    const first = await claimMessage(db as never, claimArgs);
    check(`flag "${flag || "off"}": the message is claimed once`, first.claimed === true);
    if (first.claimed) {
      await importClaimedMessage(db as never, {
        rowId: first.rowId, connectionId: "conn-1", userId: USER, message: msg, now: NOW,
      });
    }
    const second = await claimMessage(db as never, claimArgs);
    check(`flag "${flag || "off"}": the same message is refused the second time`,
      second.claimed === false && second.reason === "already_imported",
      JSON.stringify(second));
    check(`flag "${flag || "off"}": one expense, not two`,
      db.rows("expenses").length === 1);
  }

  // The engine adds a SECOND, independent guarantee that the old path does
  // not have: even if something did reach the importer twice for one
  // observation, the unique index on (source, source_event_id) stops a
  // second ledger row being written. That is what makes a future source
  // without a claim table safe.
  FLAG = "1";
  const db = seed();
  const msg = message(CARD_PAYMENT);
  await runImport(db, msg, "d1");
  const again = await importClaimedMessage(db as never, {
    rowId: "d1", connectionId: "conn-1", userId: USER, message: msg, now: NOW,
  });
  check("engine: importing one claimed row twice still yields one expense",
    db.rows("expenses").length === 1, JSON.stringify(again));
  check("and one event", db.rows("transaction_events").length === 1);
  check("the second run reports it as a duplicate",
    again.outcome === "duplicate", JSON.stringify(again));
}

console.log("\n-- a failed import can be retried safely --");
{
  FLAG = "1";
  const db = seed();
  // Fail the expense insert once, the way a dropped connection would.
  const realInsert = db.insert.bind(db);
  let broken = true;
  db.insert = (t: string, b: Row | Row[]) => {
    if (broken && t.split("?")[0] === "expenses") {
      broken = false;
      return Promise.reject(new Error("db_500: connection reset"));
    }
    return realInsert(t, b);
  };
  const first = await runImport(db, message(CARD_PAYMENT), "r1");
  check("the first attempt fails", first.outcome === "failed", JSON.stringify(first));
  check("the ledger row records the failure", ledger(db).status === "failed");
  check("the event survives, unlinked",
    db.rows("transaction_events").length === 1 &&
    db.rows("transaction_events")[0].expense_id === null);

  const retry = await importClaimedMessage(db as never, {
    rowId: "r1", connectionId: "conn-1", userId: USER,
    message: message(CARD_PAYMENT), now: NOW,
  });
  check("the retry finishes the job", retry.outcome === "imported", JSON.stringify(retry));
  check("exactly one expense exists afterwards", db.rows("expenses").length === 1,
    "skipping would lose the money; a second insert would double it");
  check("and exactly one event, now linked",
    db.rows("transaction_events").length === 1 &&
    db.rows("transaction_events")[0].expense_id === db.rows("expenses")[0].id);
}

console.log("\n-- Apple Pay and Wise describing the SAME purchase --");
{
  // The headline promise of the whole engine: the phone sees it first, the
  // bank confirms it later, and the household ends up with one expense.
  FLAG = "1";
  const db = seed();
  db.store.account_cards = [{
    id: "card-1", account_id: ACC, label: "Wise Card",
    wallet_card_name: "wise card", active: true,
  }];

  // 1. The tap, as the webhook would record it.
  const tap = await reconcileTransaction(db as never, {
    userId: USER, householdId: HH, slot: 0,
    rates: { usd: 1.08, cop: 4500 }, allowed: new Set(["groceries", "other"]),
    now: NOW, timezone: "America/Bogota",
  }, {
    externalRef: null, occurredAt: "2026-12-08T10:00:00.000Z",
    direction: "out", status: "completed", kind: "purchase",
    amount: { value: 19.76, currency: "EUR" }, merchant: "Corner Shop",
    categoryInput: { description: "Corner Shop" },
  }, {
    source: "apple_pay", sourceEventId: "tap-1", confidence: "observed",
    kind: "purchase", accountId: ACC, cardId: "card-1",
  }, { category: "groceries", source: "keyword", matched: "shop" });
  check("the tap imports at 'observed'",
    tap.status === "imported" && db.rows("expenses")[0].verification === "observed",
    JSON.stringify(tap));

  // 2. The Wise email for the same payment, an hour later.
  const r = await runImport(db, message(wrapped([
    "# You spent 71,362 COP at Corner Shop.",
    "This used 19.76 EUR from your Wise account.",
  ])), "w1");
  check("the email imports", r.outcome === "imported", JSON.stringify(r));
  check("there is still exactly ONE expense", db.rows("expenses").length === 1,
    "the whole point: the phone saw it first, the bank confirmed it later");
  check("and it has been upgraded to 'notified'",
    db.rows("expenses")[0].verification === "notified");
  check("both observations are kept, linked to it",
    db.rows("transaction_events").length === 2 &&
    db.rows("transaction_events").every(
      (e) => e.expense_id === db.rows("expenses")[0].id),
    "an event records what a source said; the ledger records the purchase");
  check("the sources are distinct",
    new Set(db.rows("transaction_events").map((e) => e.source)).size === 2);
}

FLAG = "";
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
