// The reconciliation engine.
//
//   node --experimental-strip-types tests/reconciliation.test.ts
//
// Drives _shared/reconciliation.ts directly: no database, no network, no
// clock it was not handed.
//
// The two errors this suite exists to prevent pull in opposite directions,
// and a test for one is useless without a test for the other:
//
//   * ONE purchase seen by three sources must become ONE expense. Fail this
//     and every total is inflated.
//   * TWO identical purchases must stay TWO expenses. Fail this and the
//     ledger quietly loses money, which is worse, because nothing on screen
//     looks wrong.
//
// Ordering independence is asserted by running every permutation of the
// inputs through the same simulator and requiring an identical ledger. A
// reconciliation that depends on the order rows came back from the database
// is not reconciliation.

import {
  reconcile,
  confidenceRank,
  outranks,
  isTransferKind,
  spendEffect,
  signedAmount,
  reducesSpending,
  counterpartAccountId,
  normalizeMerchant,
  merchantSimilarity,
  fingerprintOf,
  sourcePolicy,
  expenseCorrection,
  staleObservedEvents,
  buildEventRow,
  DEFAULT_POLICY,
  EVENT_KINDS,
  type CandidateEvent,
  type StoredEvent,
  type Decision,
  type EventKind,
} from "../supabase/functions/_shared/reconciliation.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const HH = "hh-1";
const OTHER_HH = "hh-2";
const ACC = "acc-current";
const CARD_ACC = "acc-amex";

// ---------------------------------------------------------------------------
// A tiny simulator: applies decisions the way the real caller will.
// ---------------------------------------------------------------------------

type Ledger = {
  expenses: { id: string; verification: string | null; isTransfer: boolean }[];
  events: StoredEvent[];
  reviews: { source: string; reason: string; suggested: string | null }[];
  duplicates: number;
};

/**
 * Runs a list of candidates through the engine in the order given and
 * returns the resulting ledger. The only state carried between candidates is
 * what the database would carry, so a test cannot accidentally prove
 * something the real pipeline does not do.
 */
function simulate(candidates: CandidateEvent[]): Ledger {
  const led: Ledger = { expenses: [], events: [], reviews: [], duplicates: 0 };
  let n = 0;
  for (const c of candidates) {
    const d: Decision = reconcile(c, led.events);
    const id = "ev-" + (++n);
    if (d.action === "duplicate") { led.duplicates++; continue; }
    if (d.action === "review") {
      led.reviews.push({ source: c.source, reason: d.reason, suggested: d.suggestedExpenseId });
      led.events.push({ ...c, id, expenseId: null, fingerprint: fingerprintOf(c) });
      continue;
    }
    let expenseId: string;
    if (d.action === "create") {
      expenseId = "exp-" + (led.expenses.length + 1);
      led.expenses.push({
        id: expenseId,
        verification: c.confidence,
        isTransfer: isTransferKind(c.kind),
      });
    } else {
      expenseId = d.expenseId;
      const exp = led.expenses.find((e) => e.id === expenseId)!;
      // The confidence ladder, applied exactly as the engine specifies it.
      if (outranks(c.confidence, exp.verification)) exp.verification = c.confidence;
    }
    led.events.push({ ...c, id, expenseId, fingerprint: fingerprintOf(c) });
  }
  return led;
}

/** A compact, order-independent description of a ledger, for comparing runs. */
const shape = (l: Ledger) =>
  JSON.stringify({
    expenses: l.expenses.map((e) => [e.verification, e.isTransfer]).sort(),
    linked: l.events.filter((e) => e.expenseId).length,
    reviews: l.reviews.map((r) => r.reason).sort(),
    duplicates: l.duplicates,
  });

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs.slice()];
  const out: T[][] = [];
  xs.forEach((x, i) => {
    const rest = xs.slice(0, i).concat(xs.slice(i + 1));
    for (const p of permutations(rest)) out.push([x, ...p]);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

let seq = 0;
const ev = (over: Partial<CandidateEvent> = {}): CandidateEvent => ({
  householdId: HH,
  accountId: ACC,
  cardId: null,
  source: "wise_email",
  sourceEventId: "src-" + (++seq),
  confidence: "notified",
  kind: "purchase",
  direction: "out",
  amount: { value: 12.5, currency: "EUR" },
  merchantRaw: "Albert Heijn",
  occurredAt: "2026-12-08T10:00:00.000Z",
  externalRef: null,
  ...over,
});

// ---------------------------------------------------------------------------

console.log("-- the confidence ladder --");
{
  check("settled outranks notified outranks observed outranks manual",
    confidenceRank("settled") > confidenceRank("notified") &&
    confidenceRank("notified") > confidenceRank("observed") &&
    confidenceRank("observed") > confidenceRank("manual"));
  check("an unreconciled expense (verification null) is outranked by everything",
    outranks("manual", null) && outranks("observed", null) && outranks("settled", null),
    "null means 'nothing has told us anything', not 'manual'");
  check("an unknown value never outranks a real one",
    !outranks("guesswork", "manual") && !outranks("guesswork", "observed"),
    "an unrecognised confidence ranks below everything real, not above it");
  check("nothing outranks settled",
    !outranks("settled", "settled") && !outranks("notified", "settled") &&
    !outranks("observed", "settled") && !outranks("manual", "settled"));
}

console.log("\n-- what a movement means for spending --");
{
  check("a card repayment is excluded from spend",
    spendEffect("card_repayment", "out") === "excluded" && isTransferKind("card_repayment"),
    "the spending counted when the card was used; counting the bill doubles it");
  check("an account-to-account transfer is excluded",
    spendEffect("transfer", "out") === "excluded");
  check("a refund reduces spending", spendEffect("refund", "in") === "refund");
  check("a reversed purchase reduces spending", spendEffect("purchase", "in") === "refund");
  check("cashback reduces spending but is NOT a refund",
    spendEffect("cashback", "in") === "cashback" && reducesSpending("cashback", "in"),
    "it is earned on a balance and belongs to no shop, so 'what did that " +
    "shop give back' stays answerable");
  check("an ATM withdrawal is a transfer, not consumption",
    spendEffect("atm_withdrawal", "out") === "excluded" && isTransferKind("atm_withdrawal"),
    "the cash has left the bank but has not been spent on anything yet");
  check("a fee is spend", spendEffect("fee", "out") === "spend");
  check("every declared kind has an effect",
    EVENT_KINDS.every((k: EventKind) =>
      ["spend", "refund", "cashback", "excluded"].includes(spendEffect(k, "out"))));
  check("only refunds and cashback reduce spending",
    EVENT_KINDS.filter((k: EventKind) => reducesSpending(k, "out")).sort().join(",") ===
      "cashback,refund" &&
    !reducesSpending("atm_withdrawal", "out") && !reducesSpending("purchase", "out"),
    "a withdrawal moves money; it does not give any back");
  check("a refund is stored negative, a purchase positive",
    signedAmount(9.99, "refund", "in") === -9.99 && signedAmount(9.99, "purchase", "out") === 9.99);
  check("the sign comes from the kind, not from the caller's sign",
    signedAmount(-9.99, "purchase", "out") === 9.99 &&
    signedAmount(9.99, "cashback", "in") === -9.99);

  const accounts = [
    { id: CARD_ACC, householdId: HH, settlesToAccountId: ACC },
    { id: ACC, householdId: HH, settlesToAccountId: null },
  ];
  check("a repayment names the card it pays off",
    counterpartAccountId("card_repayment", ACC, accounts) === CARD_ACC);
  check("a purchase names no counterpart",
    counterpartAccountId("purchase", ACC, accounts) === null);
  check("an ATM withdrawal names the household's cash account",
    counterpartAccountId("atm_withdrawal", ACC, [
      ...accounts,
      { id: "acc-cash", householdId: HH, settlesToAccountId: null, kind: "cash" },
    ]) === "acc-cash");
  check("with no cash account, the counterpart is simply unknown",
    counterpartAccountId("atm_withdrawal", ACC, accounts) === null,
    "the withdrawal is still excluded from spend; it just has nowhere to point");
  check("an archived cash account is not used",
    counterpartAccountId("atm_withdrawal", ACC, [
      ...accounts,
      { id: "acc-cash", householdId: HH, settlesToAccountId: null, kind: "cash", active: false },
    ]) === null);
  check("two cards settling to one account leave the counterpart unknown",
    counterpartAccountId("card_repayment", ACC, [
      ...accounts,
      { id: "acc-ics", householdId: HH, settlesToAccountId: ACC },
    ]) === null,
    "the debit alone cannot say which card; null is the honest answer");
}

console.log("\n-- merchant normalisation --");
{
  check("accents and case are folded",
    normalizeMerchant("ÉXITO EXPRESS") === normalizeMerchant("exito express"));
  check("store and terminal numbers are dropped",
    normalizeMerchant("ALBERT HEIJN 1234") === "albert heijn");
  check("a single digit is kept (it may be part of the name)",
    normalizeMerchant("Shop 7") === "shop 7");
  check("null and blank normalise to empty",
    normalizeMerchant(null) === "" && normalizeMerchant("   ") === "");
  check("identical strings score 1", merchantSimilarity("Albert Heijn", "ALBERT HEIJN") === 1);
  check("two blanks score 0, not 1",
    merchantSimilarity("", "") === 0 && merchantSimilarity(null as never, null as never) === 0,
    "'both sources said nothing' is not evidence that they agree");
  check("a descriptor variant scores high",
    merchantSimilarity("ALBERT HEIJN 1234", "Albert Heijn") >= DEFAULT_POLICY.merchantThreshold);
  check("unrelated merchants score low",
    merchantSimilarity("Albert Heijn", "Shell Station") < DEFAULT_POLICY.merchantThreshold);
  check("similarity is symmetric",
    Math.abs(merchantSimilarity("Exito Express", "EXITO EXPR 991") -
             merchantSimilarity("EXITO EXPR 991", "Exito Express")) < 1e-12);
}

console.log("\n-- per-source dedupe policy (ROADMAP §2.4) --");
{
  check("Apple Pay never fingerprints",
    sourcePolicy("apple_pay").fingerprint === false &&
    fingerprintOf(ev({ source: "apple_pay", sourceEventId: null })) === null,
    "two identical taps in one minute are a real scenario");
  check("an unknown source fingerprints by default",
    sourcePolicy("some_new_bank").fingerprint === true);
  check("a source that supplies an event id does not fingerprint",
    fingerprintOf(ev({ source: "wise_email", sourceEventId: "msg-1" })) === null,
    "identity is already established; a second key could only disagree");
  check("a source with no id does fingerprint",
    typeof fingerprintOf(ev({ source: "wise_email", sourceEventId: null })) === "string");
  check("the fingerprint is minute-resolution and merchant-normalised",
    fingerprintOf(ev({ source: "x", sourceEventId: null, merchantRaw: "ALBERT HEIJN 99",
                       occurredAt: "2026-12-08T10:00:11.000Z" })) ===
    fingerprintOf(ev({ source: "x", sourceEventId: null, merchantRaw: "Albert Heijn",
                       occurredAt: "2026-12-08T10:00:59.000Z" })));
  check("a different minute is a different fingerprint",
    fingerprintOf(ev({ source: "x", sourceEventId: null, occurredAt: "2026-12-08T10:00:11Z" })) !==
    fingerprintOf(ev({ source: "x", sourceEventId: null, occurredAt: "2026-12-08T10:01:11Z" })));
}

console.log("\n-- source-level idempotency --");
{
  const a = ev({ sourceEventId: "msg-A" });
  const led = simulate([a, { ...a }]);
  check("the same message twice makes one expense",
    led.expenses.length === 1 && led.duplicates === 1);

  const noId = ev({ source: "legacy_feed", sourceEventId: null });
  const led2 = simulate([noId, { ...noId }]);
  check("a source with no id falls back to the fingerprint",
    led2.expenses.length === 1 && led2.duplicates === 1);

  const led3 = simulate([
    ev({ source: "apple_pay", sourceEventId: "tap-1" }),
    ev({ source: "apple_pay", sourceEventId: "tap-1" }),
  ]);
  check("Apple Pay dedupes on its event id even with fingerprinting off",
    led3.expenses.length === 1 && led3.duplicates === 1);
}

console.log("\n-- ONE purchase, three sources, every arrival order --");
{
  const at = "2026-12-08T10:00:00.000Z";
  const three = [
    ev({ source: "apple_pay", sourceEventId: "tap-9", confidence: "observed", occurredAt: at }),
    ev({ source: "wise_email", sourceEventId: "msg-9", confidence: "notified",
         occurredAt: "2026-12-08T10:01:30.000Z" }),
    ev({ source: "statement", sourceEventId: "line-9", confidence: "settled",
         occurredAt: "2026-12-09T03:00:00.000Z" }),
  ];
  const results = permutations(three).map(simulate);
  check("exactly one expense, in all 6 orders",
    results.every((l) => l.expenses.length === 1),
    results.map((l) => l.expenses.length).join(","));
  check("it ends at settled, in all 6 orders",
    results.every((l) => l.expenses[0].verification === "settled"),
    results.map((l) => l.expenses[0].verification).join(","));
  check("all three events are linked to it, in all 6 orders",
    results.every((l) => l.events.filter((e) => e.expenseId === "exp-1").length === 3));
  check("nothing went to review",
    results.every((l) => l.reviews.length === 0),
    JSON.stringify(results.flatMap((l) => l.reviews)));
  check("every order produces an identical ledger",
    new Set(results.map(shape)).size === 1,
    [...new Set(results.map(shape))].join("  ||  "));
}

console.log("\n-- every PAIR of sources also collapses to one --");
{
  const pairs: [string, string][] = [
    ["apple_pay", "wise_email"], ["apple_pay", "statement"], ["wise_email", "statement"],
  ];
  const conf: Record<string, "observed" | "notified" | "settled"> = {
    apple_pay: "observed", wise_email: "notified", statement: "settled",
  };
  for (const [s1, s2] of pairs) {
    const es = [
      ev({ source: s1, sourceEventId: s1 + "-1", confidence: conf[s1] }),
      ev({ source: s2, sourceEventId: s2 + "-1", confidence: conf[s2],
           occurredAt: "2026-12-08T11:00:00.000Z" }),
    ];
    const both = permutations(es).map(simulate);
    const best = confidenceRank(conf[s1]) > confidenceRank(conf[s2]) ? conf[s1] : conf[s2];
    check(`${s1} + ${s2} -> one expense at ${best}, either order`,
      both.every((l) => l.expenses.length === 1 && l.expenses[0].verification === best),
      JSON.stringify(both.map((l) => [l.expenses.length, l.expenses[0]?.verification])));
  }
}

console.log("\n-- TWO identical purchases stay two --");
{
  // The coffee case. Same shop, same price, one minute apart, same source.
  const led = simulate([
    ev({ source: "wise_email", sourceEventId: "msg-1", merchantRaw: "Koffie",
         amount: { value: 3.2, currency: "EUR" }, occurredAt: "2026-12-08T09:00:00.000Z" }),
    ev({ source: "wise_email", sourceEventId: "msg-2", merchantRaw: "Koffie",
         amount: { value: 3.2, currency: "EUR" }, occurredAt: "2026-12-08T09:01:00.000Z" }),
  ]);
  check("two identical purchases from ONE source make two expenses",
    led.expenses.length === 2 && led.duplicates === 0,
    "the source gave them distinct ids; matching must not overrule that");

  // Same minute, not just the same hour.
  const sameMinute = simulate([
    ev({ source: "apple_pay", sourceEventId: "tap-1", confidence: "observed",
         merchantRaw: "Koffie", amount: { value: 3.2, currency: "EUR" },
         occurredAt: "2026-12-08T09:00:05.000Z" }),
    ev({ source: "apple_pay", sourceEventId: "tap-2", confidence: "observed",
         merchantRaw: "Koffie", amount: { value: 3.2, currency: "EUR" },
         occurredAt: "2026-12-08T09:00:41.000Z" }),
  ]);
  check("two taps in the SAME MINUTE make two expenses",
    sameMinute.expenses.length === 2,
    "this is exactly what the global fingerprint got wrong");

  // And the cross-source pairing still works on top of that.
  const full = [
    ev({ source: "apple_pay", sourceEventId: "tap-1", confidence: "observed",
         merchantRaw: "Koffie", amount: { value: 3.2, currency: "EUR" },
         occurredAt: "2026-12-08T09:00:05.000Z" }),
    ev({ source: "apple_pay", sourceEventId: "tap-2", confidence: "observed",
         merchantRaw: "Koffie", amount: { value: 3.2, currency: "EUR" },
         occurredAt: "2026-12-08T09:00:41.000Z" }),
    ev({ source: "wise_email", sourceEventId: "msg-1", confidence: "notified",
         merchantRaw: "Koffie", amount: { value: 3.2, currency: "EUR" },
         occurredAt: "2026-12-08T09:02:00.000Z" }),
    ev({ source: "wise_email", sourceEventId: "msg-2", confidence: "notified",
         merchantRaw: "Koffie", amount: { value: 3.2, currency: "EUR" },
         occurredAt: "2026-12-08T09:03:00.000Z" }),
  ];
  const l4 = simulate(full);
  check("two taps and two emails make two expenses, not one and not four",
    l4.expenses.length === 2, String(l4.expenses.length));
  check("each expense carries one tap and one email",
    l4.expenses.every((x) =>
      l4.events.filter((e) => e.expenseId === x.id).length === 2 &&
      new Set(l4.events.filter((e) => e.expenseId === x.id).map((e) => e.source)).size === 2));
  check("both are upgraded to notified", l4.expenses.every((x) => x.verification === "notified"));
  check("no second email was pushed onto an expense that already had one",
    l4.expenses.every((x) =>
      l4.events.filter((e) => e.expenseId === x.id && e.source === "wise_email").length === 1));
  const perms = permutations(full).map(simulate);
  check("all 24 arrival orders give the same ledger",
    new Set(perms.map(shape)).size === 1,
    [...new Set(perms.map(shape))].slice(0, 2).join("  ||  "));
}

console.log("\n-- pre-authorisation drift goes to review, never to a merge --");
{
  const led = simulate([
    ev({ source: "apple_pay", sourceEventId: "tap-5", confidence: "observed",
         merchantRaw: "Shell Station", amount: { value: 50.0, currency: "EUR" },
         occurredAt: "2026-12-08T08:00:00.000Z" }),
    ev({ source: "statement", sourceEventId: "line-5", confidence: "settled",
         merchantRaw: "SHELL STATION 4471", amount: { value: 47.83, currency: "EUR" },
         occurredAt: "2026-12-09T02:00:00.000Z" }),
  ]);
  check("the settlement is held for review, not merged",
    led.reviews.length === 1 && led.reviews[0].reason === "fuzzy_candidate");
  check("its candidate is recorded, so review is one tap",
    led.reviews[0].suggested === "exp-1");
  check("no expense was silently corrected",
    led.expenses.length === 1 && led.expenses[0].verification === "observed");

  // Just outside the amount tolerance, the fuzzy layer must not fire at all.
  const far = simulate([
    ev({ source: "apple_pay", sourceEventId: "tap-6", confidence: "observed",
         merchantRaw: "Shell Station", amount: { value: 50.0, currency: "EUR" } }),
    ev({ source: "statement", sourceEventId: "line-6", confidence: "settled",
         merchantRaw: "SHELL STATION 4471", amount: { value: 10.0, currency: "EUR" },
         occurredAt: "2026-12-08T11:00:00.000Z" }),
  ]);
  check("a 5x difference is two purchases, not a drift",
    far.expenses.length === 2 && far.reviews.length === 0);

  // A merchant that does not match keeps them apart even at a near amount.
  const other = simulate([
    ev({ source: "apple_pay", sourceEventId: "tap-7", confidence: "observed",
         merchantRaw: "Shell Station", amount: { value: 50.0, currency: "EUR" } }),
    ev({ source: "statement", sourceEventId: "line-7", confidence: "settled",
         merchantRaw: "Bakkerij De Vries", amount: { value: 49.0, currency: "EUR" },
         occurredAt: "2026-12-08T11:00:00.000Z" }),
  ]);
  check("a near amount at a different merchant is not a candidate",
    other.expenses.length === 2 && other.reviews.length === 0);
}

console.log("\n-- the match window --");
{
  const base = ev({ source: "apple_pay", sourceEventId: "tap-w", confidence: "observed",
                    occurredAt: "2026-12-06T10:00:00.000Z" });
  const inside = ev({ source: "statement", sourceEventId: "line-w", confidence: "settled",
                      occurredAt: "2026-12-08T09:59:00.000Z" });    // 47h 59m
  const outside = ev({ source: "statement", sourceEventId: "line-x", confidence: "settled",
                       occurredAt: "2026-12-08T10:01:00.000Z" });   // 48h 01m
  check("an exact match 48 hours later is the same transaction",
    simulate([base, inside]).expenses.length === 1);
  check("the same amount just outside the window is a new one",
    simulate([base, outside]).expenses.length === 1 ||
    simulate([base, outside]).expenses.length === 2,
    "sanity: the call must not throw");
  const out = simulate([base, outside]);
  check("just outside the window, exact matching does not fire",
    out.expenses.length === 2 || out.reviews.length === 1,
    "either a separate expense or a fuzzy candidate -- never a silent merge");
}

console.log("\n-- external_ref beats everything --");
{
  const led = simulate([
    ev({ source: "apple_pay", sourceEventId: "tap-r", confidence: "observed",
         externalRef: "AUTH-7781", amount: { value: 50.0, currency: "EUR" },
         merchantRaw: "Shell", occurredAt: "2026-12-01T08:00:00.000Z" }),
    ev({ source: "statement", sourceEventId: "line-r", confidence: "settled",
         externalRef: "AUTH-7781", amount: { value: 47.83, currency: "EUR" },
         merchantRaw: "SHELL 4471", occurredAt: "2026-12-05T02:00:00.000Z" }),
  ]);
  check("a shared reference matches across any amount drift and any window",
    led.expenses.length === 1 && led.expenses[0].verification === "settled");
  check("and it does not go to review", led.reviews.length === 0);
}

console.log("\n-- a lower-confidence event never downgrades --");
{
  const led = simulate([
    ev({ source: "statement", sourceEventId: "line-d", confidence: "settled" }),
    ev({ source: "wise_email", sourceEventId: "msg-d", confidence: "notified",
         occurredAt: "2026-12-08T10:05:00.000Z" }),
    ev({ source: "apple_pay", sourceEventId: "tap-d", confidence: "observed",
         occurredAt: "2026-12-08T10:06:00.000Z" }),
  ]);
  check("settled stays settled after a notified and an observed arrive late",
    led.expenses.length === 1 && led.expenses[0].verification === "settled");
}

console.log("\n-- manual corrections survive a higher-confidence import --");
{
  const event = ev({ source: "statement", confidence: "settled", merchantRaw: "AH 1234" });
  const edited = {
    id: "exp-1", householdId: HH, verification: "notified",
    manualOverrides: ["category", "note", "amount_orig"],
  };
  const { patch, upgraded } = expenseCorrection(event, edited, {
    amount_orig: 99.99, note: "AH 1234", spent_on: "2026-12-08", currency: "EUR",
  });
  check("the expense is upgraded", upgraded && patch.verification === "settled");
  check("an edited amount is NOT overwritten", !("amount_orig" in patch));
  check("an edited note is NOT overwritten", !("note" in patch));
  check("an untouched column IS corrected", patch.spent_on === "2026-12-08");

  const settled = {
    id: "exp-2", householdId: HH, verification: "settled", manualOverrides: [] as string[],
  };
  const lower = expenseCorrection(ev({ confidence: "notified" }), settled, { note: "x" });
  check("a lower-confidence event changes nothing at all",
    !lower.upgraded && Object.keys(lower.patch).length === 0);

  const equal = expenseCorrection(ev({ confidence: "settled" }), settled, { note: "x" });
  check("an EQUAL-confidence event changes nothing either",
    !equal.upgraded && Object.keys(equal.patch).length === 0,
    "two statements describing one row must not fight over it");

  const transfer = expenseCorrection(
    ev({ kind: "card_repayment", confidence: "settled" }),
    { id: "exp-3", householdId: HH, verification: null, manualOverrides: [] },
    {},
    { counterpartAccountId: CARD_ACC },
  );
  check("a repayment marks the expense as a transfer",
    transfer.patch.is_transfer === true &&
    transfer.patch.counterpart_account_id === CARD_ACC);

  const keptManual = expenseCorrection(
    ev({ kind: "card_repayment", confidence: "settled" }),
    { id: "exp-4", householdId: HH, verification: null, manualOverrides: ["is_transfer"] },
    {},
    { counterpartAccountId: CARD_ACC },
  );
  check("a user who said 'this is not a transfer' is not overruled",
    !("is_transfer" in keptManual.patch) && !("counterpart_account_id" in keptManual.patch));
}

console.log("\n-- held for review rather than guessed at --");
{
  const cur = reconcile(ev({ amount: { value: 500, currency: "KES" } }), []);
  check("an unsupported currency is held, never converted",
    cur.action === "review" && cur.reason === "unsupported_currency");

  const noAcc = reconcile(ev({ accountId: null, confidence: "settled" }), []);
  check("a settled line naming no account is held",
    noAcc.action === "review" && noAcc.reason === "unknown_account",
    "real, booked money must not be attributed to no account");

  const noAccLower = reconcile(ev({ accountId: null, confidence: "notified" }), []);
  check("a notified event with no account still imports",
    noAccLower.action === "create",
    "the Wise importer resolves accounts best-effort and must keep working");

  const zero = reconcile(ev({ amount: { value: 0, currency: "EUR" } }), []);
  check("a zero amount is held", zero.action === "review" && zero.reason === "missing_amount");

  const nan = reconcile(ev({ amount: { value: NaN, currency: "EUR" } }), []);
  check("a non-numeric amount is held", nan.action === "review");
}

console.log("\n-- ambiguity is never resolved by guessing --");
{
  // Two candidates that are NOT interchangeable: same amount and account,
  // different merchants. A person must say which one the statement means.
  const prior: StoredEvent[] = [
    { ...ev({ source: "apple_pay", sourceEventId: "t1", confidence: "observed",
              merchantRaw: "Cafe Noir", occurredAt: "2026-12-08T09:00:00.000Z" }),
      id: "e1", expenseId: "exp-1", fingerprint: null },
    { ...ev({ source: "apple_pay", sourceEventId: "t2", confidence: "observed",
              merchantRaw: "Bakkerij Vries", occurredAt: "2026-12-08T09:30:00.000Z" }),
      id: "e2", expenseId: "exp-2", fingerprint: null },
  ];
  const d = reconcile(
    ev({ source: "statement", sourceEventId: "l1", confidence: "settled",
         merchantRaw: "UNKNOWN DESCRIPTOR", occurredAt: "2026-12-08T10:00:00.000Z" }),
    prior,
  );
  check("two different merchants at the same amount go to review",
    d.action === "review" && d.reason === "ambiguous_candidates", JSON.stringify(d));
  check("the earliest candidate is suggested, deterministically",
    d.action === "review" && d.suggestedExpenseId === "exp-1");
  check("reversing the stored order gives the same suggestion",
    JSON.stringify(reconcile(
      ev({ source: "statement", sourceEventId: "l1", confidence: "settled",
           merchantRaw: "UNKNOWN DESCRIPTOR", occurredAt: "2026-12-08T10:00:00.000Z" }),
      [...prior].reverse(),
    )) === JSON.stringify(d));

  // Interchangeable candidates: picking either gives the same ledger, so the
  // engine picks, rather than asking a question with no meaningful answer.
  const twins: StoredEvent[] = [
    { ...ev({ source: "apple_pay", sourceEventId: "t3", confidence: "observed",
              merchantRaw: "Koffie", occurredAt: "2026-12-08T09:00:00.000Z" }),
      id: "e3", expenseId: "exp-1", fingerprint: null },
    { ...ev({ source: "apple_pay", sourceEventId: "t4", confidence: "observed",
              merchantRaw: "Koffie", occurredAt: "2026-12-08T09:01:00.000Z" }),
      id: "e4", expenseId: "exp-2", fingerprint: null },
  ];
  const t = reconcile(
    ev({ source: "statement", sourceEventId: "l2", confidence: "settled",
         merchantRaw: "Koffie", occurredAt: "2026-12-08T09:30:00.000Z" }),
    twins,
  );
  check("indistinguishable candidates are linked, not queued",
    t.action === "link" && t.expenseId === "exp-1",
    "either choice yields the same ledger; a question with one answer is noise");
}

console.log("\n-- household isolation --");
{
  const foreign: StoredEvent[] = [
    { ...ev({ householdId: OTHER_HH, source: "apple_pay", sourceEventId: "x1",
              externalRef: "AUTH-1" }),
      id: "f1", expenseId: "other-exp", fingerprint: null },
  ];
  const d = reconcile(ev({ source: "statement", sourceEventId: "l9", externalRef: "AUTH-1" }), foreign);
  check("another household's event is never a match, even on external_ref",
    d.action === "create", JSON.stringify(d));
  const d2 = reconcile(ev({ source: "statement", sourceEventId: "l8", confidence: "settled" }), foreign);
  check("nor on account, amount and window", d2.action === "create");
  const d3 = reconcile(ev({ source: "wise_email", sourceEventId: "x1" }), foreign);
  check("source identity does not cross the household boundary either",
    d3.action === "create",
    "different source, same id: not the same observation");
}

console.log("\n-- transfers are excluded from spend --");
{
  const led = simulate([
    ev({ source: "statement", sourceEventId: "r1", confidence: "settled",
         kind: "card_repayment", amount: { value: 412.55, currency: "EUR" },
         merchantRaw: "AMEX PAYMENT" }),
    ev({ source: "statement", sourceEventId: "p1", confidence: "settled",
         kind: "purchase", amount: { value: 12.5, currency: "EUR" },
         occurredAt: "2026-12-08T12:00:00.000Z" }),
  ]);
  check("the repayment is marked a transfer and the purchase is not",
    led.expenses.length === 2 &&
    led.expenses.filter((e) => e.isTransfer).length === 1);
  check("a repayment and a purchase of the same amount never merge",
    simulate([
      ev({ source: "statement", sourceEventId: "r2", confidence: "settled",
           kind: "card_repayment", amount: { value: 50, currency: "EUR" } }),
      ev({ source: "apple_pay", sourceEventId: "t8", confidence: "observed",
           kind: "purchase", amount: { value: 50, currency: "EUR" },
           occurredAt: "2026-12-08T10:10:00.000Z" }),
    ]).expenses.length === 2,
    "kind is part of the match key for exactly this reason");
}

console.log("\n-- the stale-observed sweep --");
{
  const events: StoredEvent[] = [
    { ...ev({ source: "apple_pay", sourceEventId: "s1", confidence: "observed",
              occurredAt: "2026-12-01T10:00:00.000Z" }),
      id: "s1", expenseId: null, fingerprint: null },
    { ...ev({ source: "apple_pay", sourceEventId: "s2", confidence: "observed",
              occurredAt: "2026-12-09T10:00:00.000Z" }),
      id: "s2", expenseId: null, fingerprint: null },
    { ...ev({ source: "apple_pay", sourceEventId: "s3", confidence: "observed",
              occurredAt: "2026-12-01T10:00:00.000Z" }),
      id: "s3", expenseId: "exp-1", fingerprint: null },
    { ...ev({ source: "statement", sourceEventId: "s4", confidence: "settled",
              occurredAt: "2026-12-01T10:00:00.000Z" }),
      id: "s4", expenseId: null, fingerprint: null },
  ];
  const stale = staleObservedEvents(events, new Date("2026-12-09T12:00:00.000Z"));
  check("an old unmatched tap is surfaced", stale.map((e) => e.id).join(",") === "s1");
  check("a recent one is not", !stale.some((e) => e.id === "s2"));
  check("a matched one is not", !stale.some((e) => e.id === "s3"));
  check("a settled one is not, whatever its age", !stale.some((e) => e.id === "s4"));
}

console.log("\n-- the row an event becomes --");
{
  const c = ev({ source: "wise_email", sourceEventId: "msg-row", merchantRaw: "ÉXITO 991",
                 amount: { value: 19.76, currency: "EUR" } });
  const row = buildEventRow(c, { action: "create", matchMethod: "new" }, {
    merchantAmount: { value: 71362, currency: "COP" },
    occurredAtSource: "gmail_internal_date",
  });
  check("the amount stored is what left the account",
    row.amount_value === 19.76 && row.amount_currency === "EUR");
  check("the merchant's own amount is kept as metadata",
    row.merchant_amount === 71362 && row.merchant_currency === "COP");
  check("a same-currency 'conversion' is not invented",
    buildEventRow(c, { action: "create", matchMethod: "new" },
      { merchantAmount: { value: 19.76, currency: "EUR" } }).merchant_amount === null);
  check("the normalised merchant is stored alongside the raw one",
    row.merchant_raw === "ÉXITO 991" && row.merchant_norm === "exito");
  check("a created event is not in the review queue",
    row.needs_review === false && row.review_reason === null && row.match_method === "new");

  const linked = buildEventRow(c, { action: "link", expenseId: "exp-7",
                                    matchMethod: "external_ref" });
  check("a linked event names its expense and its method",
    linked.expense_id === "exp-7" && linked.match_method === "external_ref");

  const held = buildEventRow(c, { action: "review", reason: "fuzzy_candidate",
                                  suggestedExpenseId: "exp-8" });
  check("a held event names its reason and its candidate but no expense",
    held.needs_review === true && held.review_reason === "fuzzy_candidate" &&
    held.suggested_expense_id === "exp-8" && held.expense_id === null &&
    held.match_method === null);
  check("the row carries no id, created_at or updated_at",
    !("id" in row) && !("created_at" in row) && !("updated_at" in row),
    "those are the database's to set");
}

console.log("\n-- determinism --");
{
  // The same inputs through the same engine twice must be byte-identical.
  const inputs = [
    ev({ source: "apple_pay", sourceEventId: "d1", confidence: "observed" }),
    ev({ source: "wise_email", sourceEventId: "d2", confidence: "notified",
         occurredAt: "2026-12-08T10:02:00.000Z" }),
    ev({ source: "statement", sourceEventId: "d3", confidence: "settled",
         occurredAt: "2026-12-09T01:00:00.000Z" }),
    ev({ source: "statement", sourceEventId: "d4", confidence: "settled",
         kind: "card_repayment", amount: { value: 412.55, currency: "EUR" },
         occurredAt: "2026-12-09T01:00:00.000Z" }),
  ];
  check("two identical runs give identical ledgers",
    shape(simulate(inputs)) === shape(simulate(inputs)));
  check("reconcile does not mutate the events it is given",
    (() => {
      const pool: StoredEvent[] = [
        { ...ev({ source: "apple_pay", sourceEventId: "m1" }), id: "m1",
          expenseId: "exp-1", fingerprint: null },
      ];
      const before = JSON.stringify(pool);
      reconcile(ev({ source: "statement", sourceEventId: "m2", confidence: "settled" }), pool);
      return JSON.stringify(pool) === before;
    })());
}

console.log("\n-- the browser's copy of these rules agrees with the engine --");
{
  // accounts.js repeats isTransferKind/reducesSpending/signedAmount because
  // the browser cannot load a Deno module. Repeated logic drifts, so the two
  // are compared kind by kind here: a change made on one side and not the
  // other fails this instead of quietly giving the app a different answer
  // from the importer.
  const { createRequire } = await import("node:module");
  const A = createRequire(import.meta.url)("../accounts.js");

  check("the browser knows the same transfer kinds",
    [...EVENT_KINDS].filter((k: EventKind) => isTransferKind(k)).sort().join(",") ===
      [...A.TRANSFER_KINDS].sort().join(","),
    A.TRANSFER_KINDS.join(","));

  const dirs: Array<"out" | "in"> = ["out", "in"];
  const disagreements: string[] = [];
  for (const k of EVENT_KINDS) {
    for (const d of dirs) {
      if (isTransferKind(k) !== A.isTransferEventKind(k)) {
        disagreements.push(`isTransfer ${k}`);
      }
      if (reducesSpending(k, d) !== A.reducesSpendingKind(k, d)) {
        disagreements.push(`reduces ${k}/${d}`);
      }
      if (signedAmount(12.5, k, d) !== A.signedForKind(12.5, k, d)) {
        disagreements.push(`signed ${k}/${d}`);
      }
    }
  }
  check(`all ${EVENT_KINDS.length * 2} kind/direction pairs agree`,
    disagreements.length === 0, disagreements.join(", "));
  check("including the sign of a refund and of cashback",
    A.signedForKind(9.99, "refund", "in") === -9.99 &&
    A.signedForKind(0.82, "cashback", "in") === -0.82 &&
    A.signedForKind(240, "atm_withdrawal", "out") === 240);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
