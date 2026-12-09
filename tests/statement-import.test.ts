// Statement import, end to end against the reconciliation engine.
//
//   node --experimental-strip-types tests/statement-import.test.ts
//
// statement-parsing.test.ts proves the files are read correctly. This proves
// what happens once those lines meet everything the household already has —
// which is where a statement earns its place and where it can do the most
// damage.
//
// Statements enter at `settled`, the TOP of the confidence ladder. That cuts
// both ways:
//
//   * a statement line matching an Apple Pay tap and a Wise email upgrades
//     that one expense, rather than becoming a third;
//   * re-importing an overlapping period must change nothing at all, because
//     the second statement repeats lines the first already booked;
//   * and a settled correction must still not overwrite what a PERSON
//     edited, however authoritative the bank is about the amount.

import {
  classifyStatementKind, parseStatement, statementEventId,
  type StatementTransaction,
} from "../supabase/functions/_shared/statement-core.ts";
import { reconcileTransaction } from "../supabase/functions/_shared/reconcile-import.ts";
import type {
  ImportContext, NormalizedTransaction, Row,
} from "../supabase/functions/_shared/import-core.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

(globalThis as unknown as { Deno: unknown }).Deno = {
  env: { get: (k: string) => (k === "RECONCILE_ENABLED" ? "1" : undefined) },
};

const EXPENSE_COLUMNS = new Set([
  "id", "household_id", "amount_orig", "currency", "amount_eur", "rate_used",
  "kind", "payer", "category", "note", "spent_on", "created_by", "created_at",
  "merchant_amount", "merchant_currency", "had_currency_conversion",
  "amount_authority", "source_provider", "conversion_source", "occurred_at",
  "occurred_at_source", "account_id", "card_id", "verification", "is_transfer",
  "counterpart_account_id", "manual_overrides",
]);
/**
 * The coverage ledger. Listed here for the same reason the other two are:
 * PostgREST rejects the WHOLE request when a write names a column that does
 * not exist, so a typo in the insert would fail every commit at the last
 * step -- after the money was already correctly in the ledger.
 */
const STATEMENT_IMPORT_COLUMNS = new Set([
  "id", "household_id", "account_id", "format", "period_start", "period_end",
  "period_source", "line_count", "new_count", "matched_count",
  "duplicate_count", "review_count", "skipped_count", "imported_by",
  "created_at",
]);
const EVENT_COLUMNS = new Set([
  "id", "household_id", "account_id", "card_id", "source", "source_event_id",
  "confidence", "kind", "direction", "amount_value", "amount_currency",
  "merchant_amount", "merchant_currency", "merchant_raw", "merchant_norm",
  "occurred_at", "occurred_at_source", "external_ref", "fingerprint",
  "expense_id", "match_method", "needs_review", "review_reason",
  "suggested_expense_id", "reviewed_at", "reviewed_by", "payload",
  "reverses_expense_id", "created_at", "updated_at",
]);
const SCHEMA: Record<string, Set<string>> = {
  expenses: EXPENSE_COLUMNS, transaction_events: EVENT_COLUMNS,
  statement_imports: STATEMENT_IMPORT_COLUMNS,
};

const HH = "hh-1", ACC = "acc-abn", CASH = "acc-cash", CARD = "acc-amex";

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
      if (val.startsWith("eq.")) rows = rows.filter((r) => String(r[k] ?? "") === val.slice(3));
      else if (val.startsWith("gte.")) rows = rows.filter((r) => String(r[k] ?? "") >= val.slice(4));
      else if (val.startsWith("lte.")) rows = rows.filter((r) => String(r[k] ?? "") <= val.slice(4));
      else if (val === "is.true") rows = rows.filter((r) => r[k] === true);
    }
    return Promise.resolve(rows);
  }
  insert(table: string, body: Row | Row[]): Promise<Row[]> {
    const t = table.split("?")[0];
    const list = Array.isArray(body) ? body : [body];
    const out: Row[] = [];
    for (const r of list) {
      const cols = SCHEMA[t];
      if (cols) {
        const bad = Object.keys(r).filter((k) => !cols.has(k));
        if (bad.length) {
          return Promise.reject(new Error(`PGRST204: column "${bad[0]}" does not exist`));
        }
      }
      if (t === "transaction_events" && r.source_event_id != null &&
        this.rows(t).some((e) => e.source === r.source && e.source_event_id === r.source_event_id)) {
        return Promise.reject(new Error('duplicate key value violates unique constraint (23505)'));
      }
      const rec: Row = { id: `${t}-${++this.seq}`, ...r };
      this.rows(t).push(rec);
      out.push({ ...rec });
    }
    return Promise.resolve(out);
  }
  patch(path: string, body: Row): Promise<Row[]> {
    const [table, qs] = path.split("?");
    const id = decodeURIComponent(new URLSearchParams(qs ?? "").get("id") ?? "")
      .replace(/^eq\./, "");
    for (const r of this.rows(table)) if (String(r.id) === id) Object.assign(r, body);
    return Promise.resolve([]);
  }
}

function seed(): FakeDb {
  const db = new FakeDb();
  db.store.profiles = [{ id: "user-1", household_id: HH, slot: 0 }];
  db.store.households = [{ id: HH, usd_per_eur: 1.08, cop_per_eur: 4500 }];
  db.store.household_categories = [];
  db.store.household_rates = [];
  db.store.expenses = [];
  db.store.transaction_events = [];
  db.store.accounts = [
    { id: ACC, household_id: HH, label: "ABN AMRO", kind: "payment",
      active: true, settles_to_account_id: null },
    { id: CASH, household_id: HH, label: "Cash", kind: "cash",
      active: true, settles_to_account_id: null },
    { id: CARD, household_id: HH, label: "Amex", kind: "credit_card",
      active: true, settles_to_account_id: ACC },
  ];
  return db;
}

const NOW = new Date("2026-12-12T12:00:00.000Z");
const ctx: ImportContext = {
  userId: "user-1", householdId: HH, slot: 0,
  rates: { usd: 1.08, cop: 4500 },
  allowed: new Set(["groceries", "other"]), now: NOW, timezone: "America/Bogota",
};
const override = { category: "groceries" as const, source: "keyword", matched: "x" };

const toNormalized = (tx: StatementTransaction, kind: string): NormalizedTransaction => ({
  externalRef: tx.bankRef,
  occurredAt: tx.bookedOn + "T00:00:00.000Z",
  direction: tx.amount < 0 ? "out" : "in",
  status: "completed",
  kind: kind as NormalizedTransaction["kind"],
  amount: { value: Math.abs(tx.amount), currency: tx.currency.toUpperCase() },
  merchantAmount: tx.originalAmount != null && tx.originalCurrency
    ? { value: Math.abs(tx.originalAmount), currency: tx.originalCurrency } : undefined,
  merchant: tx.counterparty || tx.description || null,
  categoryInput: { description: tx.counterparty || tx.description || "" },
});

/** Imports a whole parsed statement the way the Edge Function does. */
async function importStatement(db: FakeDb, text: string, accountId = ACC) {
  const parsed = parseStatement(text, { currency: "EUR" });
  if (!parsed.ok) throw new Error("parse failed: " + parsed.detail);
  const results: string[] = [];
  for (const tx of parsed.transactions) {
    const kind = classifyStatementKind(tx);
    const eventId = await statementEventId(accountId, tx);
    const outcome = await reconcileTransaction(db as never, ctx, toNormalized(tx, kind), {
      source: "statement", sourceEventId: eventId, confidence: "settled",
      kind: kind as never, accountId, externalRef: tx.bankRef, holdsLock: true,
    }, override);
    results.push(outcome.status);
  }
  return results;
}

const MT940 = (lines: string[]) =>
  [":20:S", ":25:NL00BANK0123456789", ":28C:1/1", ":60F:C261208EUR1000,00",
    ...lines, ":62F:C261212EUR900,00"].join("\r\n");

// ---------------------------------------------------------------------------

console.log("-- a statement line on its own --");
{
  const db = seed();
  const r = await importStatement(db, MT940([
    ":61:2612091209D19,76NTRFREF-1//BANK1", ":86:CORNER SHOP",
  ]));
  check("it imports", r[0] === "imported", JSON.stringify(r));
  const e = db.rows("expenses")[0];
  check("at 'settled', the top of the ladder", e.verification === "settled");
  check("with the right amount and account",
    Number(e.amount_orig) === 19.76 && e.account_id === ACC);
  check("the bank reference is kept on the event",
    db.rows("transaction_events")[0].external_ref === "REF-1");
}

console.log("\n-- re-importing an OVERLAPPING period changes nothing --");
{
  const db = seed();
  const first = MT940([
    ":61:2612091209D19,76NTRFREF-1//BANK1", ":86:CORNER SHOP",
    ":61:2612101210D5,00NTRFREF-2//BANK2", ":86:BAKERY",
  ]);
  // The next statement repeats the last two days and adds one.
  const second = MT940([
    ":61:2612091209D19,76NTRFREF-1//BANK1", ":86:CORNER SHOP",
    ":61:2612101210D5,00NTRFREF-2//BANK2", ":86:BAKERY",
    ":61:2612111211D7,50NTRFREF-3//BANK3", ":86:COFFEE",
  ]);
  await importStatement(db, first);
  check("the first statement imports two lines", db.rows("expenses").length === 2);
  const before = JSON.stringify(db.rows("expenses"));

  const r = await importStatement(db, second);
  check("the repeated lines are recognised as duplicates",
    r.filter((x) => x === "duplicate").length === 2, JSON.stringify(r));
  check("only the new line is added", db.rows("expenses").length === 3);
  check("and the already-imported rows are byte-identical",
    JSON.stringify(db.rows("expenses").slice(0, 2)) === before,
    "an overlapping statement is the normal case, not an error");
  check("no duplicate events either", db.rows("transaction_events").length === 3);
}

console.log("\n-- re-importing the SAME FILE is a no-op --");
{
  const db = seed();
  const file = MT940([":61:2612091209D19,76NTRFREF-9//BANK9", ":86:SHOP"]);
  await importStatement(db, file);
  const before = JSON.stringify(db.rows("expenses"));
  const r = await importStatement(db, file);
  check("every line is a duplicate", r.every((x) => x === "duplicate"));
  check("nothing changed", JSON.stringify(db.rows("expenses")) === before);
}

console.log("\n-- a statement confirms what the phone and the email saw --");
{
  const db = seed();
  // The tap.
  await reconcileTransaction(db as never, ctx, {
    externalRef: null, occurredAt: "2026-12-09T10:00:00.000Z",
    direction: "out", status: "completed", kind: "purchase",
    amount: { value: 19.76, currency: "EUR" }, merchant: "Corner Shop",
    categoryInput: { description: "Corner Shop" },
  }, {
    source: "apple_pay", sourceEventId: "tap-1", confidence: "observed",
    kind: "purchase", accountId: ACC,
  }, override);
  // The Wise email.
  await reconcileTransaction(db as never, ctx, {
    externalRef: null, occurredAt: "2026-12-09T10:02:00.000Z",
    direction: "out", status: "completed", kind: "purchase",
    amount: { value: 19.76, currency: "EUR" }, merchant: "Corner Shop",
    categoryInput: { description: "Corner Shop" },
  }, {
    source: "wise_email", sourceEventId: "mail-1", confidence: "notified",
    kind: "purchase", accountId: ACC, holdsLock: true,
  }, override);
  check("two sources, one expense so far", db.rows("expenses").length === 1);
  check("at 'notified'", db.rows("expenses")[0].verification === "notified");

  // The statement, two days later.
  const r = await importStatement(db, MT940([
    ":61:2612111209D19,76NTRFREF-S1//BANKS1", ":86:CORNER SHOP",
  ]));
  check("the statement LINKS rather than adding a third",
    r[0] === "linked", JSON.stringify(r));
  check("still exactly one expense", db.rows("expenses").length === 1,
    "this is what the confidence ladder is for");
  check("now at 'settled'", db.rows("expenses")[0].verification === "settled");
  check("all three observations are kept and linked",
    db.rows("transaction_events").length === 3 &&
    db.rows("transaction_events").every((e) => e.expense_id === db.rows("expenses")[0].id));
}

console.log("\n-- a settled statement still does not overwrite a person --");
{
  const db = seed();
  await reconcileTransaction(db as never, ctx, {
    externalRef: null, occurredAt: "2026-12-09T10:00:00.000Z",
    direction: "out", status: "completed", kind: "purchase",
    amount: { value: 19.76, currency: "EUR" }, merchant: "Corner Shop",
    categoryInput: { description: "Corner Shop" },
  }, {
    source: "apple_pay", sourceEventId: "tap-2", confidence: "observed",
    kind: "purchase", accountId: ACC,
  }, override);
  const exp = db.rows("expenses")[0];
  exp.note = "Dinner, split with Anna";
  exp.amount_orig = 31;
  exp.manual_overrides = ["note", "amount_orig"];

  await importStatement(db, MT940([
    ":61:2612111209D19,76NTRFREF-S2//BANKS2", ":86:CORNER SHOP MEDELLIN",
  ]));
  check("the edited note survives the bank", exp.note === "Dinner, split with Anna");
  check("so does the edited amount", Number(exp.amount_orig) === 31,
    "the bank is authoritative about what it booked, not about what it meant");
  check("but the confirmation still lands", exp.verification === "settled");
}

console.log("\n-- the kinds a statement carries --");
{
  const db = seed();
  await importStatement(db, MT940([
    ":61:2612091209D19,76NTRFREF-K1//B1", ":86:CORNER SHOP",
    ":61:2612101210D200,00NCMIREF-K2//B2", ":86:GELDAUTOMAAT CRA49 MEDELLIN",
    ":61:2612111211C27,30NTRFREF-K3//B3", ":86:REFUND TRAM COMPANY",
    ":61:2612111211D3,50NCHGREF-K4//B4", ":86:KOSTEN BETALINGSVERKEER",
    ":61:2612121212D412,55NTRFREF-K5//B5", ":86:INCASSO CREDITCARD 1234",
  ]));
  // Matched by prefix rather than a fixed slice: the note is the bank's own
  // description, and a slice length is an easy thing to get off by one.
  const byNote = (prefix: string) => {
    const hit = db.rows("expenses").find((e) => String(e.note).startsWith(prefix));
    if (!hit) throw new Error("no expense noted " + prefix + " in " +
      JSON.stringify(db.rows("expenses").map((e) => e.note)));
    return hit;
  };
  const ev = Object.fromEntries(
    db.rows("transaction_events").map((e) => [e.source_event_id, e]));

  check("a purchase is spending",
    ev[`${ACC}:REF-K1`].kind === "purchase" &&
    byNote("CORNER SHOP").is_transfer === false);
  check("a cash withdrawal is a transfer into the cash account",
    ev[`${ACC}:REF-K2`].kind === "atm_withdrawal" &&
    byNote("GELDAUTOMAAT").is_transfer === true &&
    byNote("GELDAUTOMAAT").counterpart_account_id === CASH);
  check("a refund is negative and not a transfer",
    ev[`${ACC}:REF-K3`].kind === "refund" &&
    Number(byNote("REFUND TRAM").amount_orig) === -27.3 &&
    byNote("REFUND TRAM").is_transfer === false);
  check("a bank charge is a fee, and IS spending",
    ev[`${ACC}:REF-K4`].kind === "fee" &&
    byNote("KOSTEN BETAL").is_transfer === false &&
    Number(byNote("KOSTEN BETAL").amount_orig) === 3.5);
  check("a card bill is a transfer naming the card it pays",
    ev[`${ACC}:REF-K5`].kind === "card_repayment" &&
    byNote("INCASSO CRED").is_transfer === true &&
    byNote("INCASSO CRED").counterpart_account_id === CARD,
    "the purchases it pays for were already counted when the card was used");

  const spend = db.rows("expenses")
    .filter((e) => e.is_transfer !== true)
    .reduce((a, e) => a + Number(e.amount_eur), 0);
  check("spending excludes both transfers and nets the refund",
    Math.abs(spend - (19.76 - 27.3 + 3.5)) < 0.01, String(spend),
  );
}

console.log("\n-- CAMT.053 through the same path --");
{
  const CAMT = `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt>
   <Acct><Id><IBAN>NL00BANK0123456789</IBAN></Id><Ccy>EUR</Ccy></Acct>
   <Ntry><Amt Ccy="EUR">19.76</Amt><CdtDbtInd>DBIT</CdtDbtInd>
    <BookgDt><Dt>2026-12-09</Dt></BookgDt><AcctSvcrRef>CAMT-1</AcctSvcrRef>
    <NtryDtls><TxDtls>
     <AmtDtls><InstdAmt><Amt Ccy="COP">71362</Amt><Ccy>COP</Ccy></InstdAmt>
      <CcyXchg><XchgRate>3611.44</XchgRate></CcyXchg></AmtDtls>
     <RltdPties><Cdtr><Nm>Corner Shop</Nm></Cdtr></RltdPties>
     <RmtInf><Ustrd>CORNER SHOP</Ustrd></RmtInf>
    </TxDtls></NtryDtls></Ntry>
  </Stmt></BkToCstmrStmt></Document>`;
  const db = seed();
  const r = await importStatement(db, CAMT);
  check("it imports", r[0] === "imported", JSON.stringify(r));
  const e = db.rows("expenses")[0];
  check("the amount is the one the ACCOUNT was charged",
    Number(e.amount_orig) === 19.76 && e.currency === "EUR",
    "not the 71,362 COP the shop charged");
  check("the original currency is preserved as metadata",
    Number(e.merchant_amount) === 71362 && e.merchant_currency === "COP");
  check("and the conversion is flagged", e.had_currency_conversion === true);
  check("the bank's reference is the idempotency key",
    db.rows("transaction_events")[0].source_event_id === `${ACC}:CAMT-1`);

  const again = await importStatement(db, CAMT);
  check("re-importing it is a no-op",
    again[0] === "duplicate" && db.rows("expenses").length === 1);
}

console.log("\n-- a failed line does not take the statement down --");
{
  const db = seed();
  const realInsert = db.insert.bind(db);
  let broken = true;
  db.insert = (t: string, b: Row | Row[]) => {
    if (broken && t.split("?")[0] === "expenses") {
      broken = false;
      return Promise.reject(new Error("db_500: connection reset"));
    }
    return realInsert(t, b);
  };
  const r = await importStatement(db, MT940([
    ":61:2612091209D1,00NTRFREF-F1//B1", ":86:ONE",
    ":61:2612101210D2,00NTRFREF-F2//B2", ":86:TWO",
    ":61:2612111211D3,00NTRFREF-F3//B3", ":86:THREE",
  ]));
  check("the first line fails", r[0] === "failed", JSON.stringify(r));
  check("the others still import", r[1] === "imported" && r[2] === "imported");
  check("two expenses exist", db.rows("expenses").length === 2);

  // Re-running the statement completes the one that failed, and repeats
  // nothing — which is what makes a retry safe.
  const retry = await importStatement(db, MT940([
    ":61:2612091209D1,00NTRFREF-F1//B1", ":86:ONE",
    ":61:2612101210D2,00NTRFREF-F2//B2", ":86:TWO",
    ":61:2612111211D3,00NTRFREF-F3//B3", ":86:THREE",
  ]));
  check("the retry finishes the failed line", retry[0] === "imported", JSON.stringify(retry));
  check("and repeats neither of the others",
    retry[1] === "duplicate" && retry[2] === "duplicate");
  check("three expenses in total, no more", db.rows("expenses").length === 3,
    "a retry that doubles a statement is worse than one that never runs");
}

console.log("\n-- a statement line that might be a subscription --");
{
  // The realistic version of this problem, and the reason the check exists.
  // A subscription is known to the household by the name on the Wise email
  // ("NETFLIX.COM"); the bank's own statement descriptor is something else
  // entirely ("NETFLIX INTL BV AMSTERDAM"). Same account, same amount, same
  // day — and nothing in the engine knows they are the same thing.
  //
  // Creating it silently is how one subscription ends up recorded twice
  // under two names. Linking it silently is a guess about money. So it goes
  // to the queue a person already looks at.
  const db = seed();
  db.rows("recurring_expectations").push({
    rule_id: "rule-netflix", household_id: HH, account_id: ACC,
    merchant_norm: "netflix com", label: "NETFLIX.COM", currency: "EUR",
    cadence: "monthly", amount_mode: "fixed", expected_amount: 13.99,
    tolerance_pct: 5, status: "active", next_expected_on: "2026-12-09",
    ends_on: null,
  });

  const r = await importStatement(db, MT940([
    ":61:2612091209D13,99NTRFREF-S1//B1", ":86:NETFLIX INTL BV AMSTERDAM",
  ]));
  check("the line is HELD, not imported and not linked",
    r[0] === "held", JSON.stringify(r));
  check("no expense was created -- that is the double-recording this\n" +
        "        prevents", db.rows("expenses").length === 0,
    JSON.stringify(db.rows("expenses")));

  const ev = db.rows("transaction_events")[0];
  check("the observation is kept, so the decision is auditable",
    !!ev && ev.source === "statement");
  check("it is in the review queue", !!ev && ev.needs_review === true);
  check("with a reason of its own, rather than being lumped in with fuzzy\n" +
        "        merchant matches", ev.review_reason === "recurring_candidate");
  check("and it is linked to nothing", ev.expense_id == null);

  // The rule's OWN charge must still import normally. If this were held
  // too, every subscription payment would be queued every month and the
  // queue would be abandoned.
  const db2 = seed();
  db2.rows("recurring_expectations").push({
    rule_id: "rule-netflix", household_id: HH, account_id: ACC,
    merchant_norm: "netflix com", label: "NETFLIX.COM", currency: "EUR",
    cadence: "monthly", amount_mode: "fixed", expected_amount: 13.99,
    tolerance_pct: 5, status: "active", next_expected_on: "2026-12-09",
    ends_on: null,
  });
  const r2 = await importStatement(db2, MT940([
    ":61:2612091209D13,99NTRFREF-S2//B2", ":86:NETFLIX.COM",
  ]));
  check("the subscription's own charge imports as usual",
    r2[0] === "imported", JSON.stringify(r2));
  check("creating exactly one expense", db2.rows("expenses").length === 1);

  // And a household with no rules is completely unaffected.
  const db3 = seed();
  const r3 = await importStatement(db3, MT940([
    ":61:2612091209D13,99NTRFREF-S3//B3", ":86:NETFLIX INTL BV AMSTERDAM",
  ]));
  check("with no recurring rules at all, nothing is held",
    r3[0] === "imported", JSON.stringify(r3));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
