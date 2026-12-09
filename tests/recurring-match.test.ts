// Phase 6b — ambiguous recurring matches, and the queue they go to.
//
//   node --experimental-strip-types tests/recurring-match.test.ts
//
// "NETFLIX.COM" is expected on the 4th. "NETFLIX INTL BV" arrives on the
// 4th, on the same account, for exactly the expected amount. Linking them
// automatically would be a guess about money, and ROADMAP §2.4 is explicit
// that an ambiguous match is parked rather than merged — so it joins the
// review queue a person already looks at.
//
// Almost every test below is about keeping that queue QUIET. A review queue
// that fills up with coincidences is a review queue nobody opens, and then
// the one real ambiguity in it is missed too.

import { recurringAmbiguity, type Expectation } from "../supabase/functions/_shared/recurring-match.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const ACC = "acc-1";
const OTHER_ACC = "acc-2";

const expectation = (over: Partial<Expectation> = {}): Expectation => ({
  rule_id: "r1",
  household_id: "hh",
  account_id: ACC,
  merchant_norm: "netflix com",
  label: "NETFLIX.COM",
  currency: "EUR",
  cadence: "monthly",
  amount_mode: "fixed",
  expected_amount: 13.99,
  tolerance_pct: 5,
  status: "active",
  next_expected_on: "2027-01-04",
  ends_on: null,
  ...over,
});

const charge = (over: Partial<{
  accountId: string | null; merchantRaw: string | null;
  amount: number; currency: string; occurredAt: string;
}> = {}) => ({
  accountId: ACC,
  merchantRaw: "NETFLIX INTL BV",
  amount: 13.99,
  currency: "EUR",
  occurredAt: "2027-01-04T10:00:00.000Z",
  ...over,
});

// =====================================================================
console.log("-- the case this exists for --");
// =====================================================================
{
  const hit = recurringAmbiguity(charge(), [expectation()]);
  check("a different merchant, same account, same amount, same day is\n" +
        "        ambiguous", hit !== null, JSON.stringify(hit));
  check("and it names the rule, so the queue can show what it might be",
    hit?.ruleId === "r1" && hit?.label === "NETFLIX.COM", JSON.stringify(hit));
  check("with the day it was expected", hit?.expectedOn === "2027-01-04");
}

// =====================================================================
console.log("\n-- and everything that keeps the queue quiet --");
// =====================================================================
{
  // The rule's OWN charge is not ambiguous. If this were flagged, every
  // legitimate subscription payment would be queued every single month,
  // which is the failure that would make the feature worse than useless.
  check("the same merchant is not ambiguous -- it is simply the charge",
    recurringAmbiguity(charge({ merchantRaw: "NETFLIX.COM" }), [expectation()]) === null);
  check("and normalisation decides that, so a terminal number does not\n" +
        "        make the rule's own charge look like a stranger",
    recurringAmbiguity(charge({ merchantRaw: "netflix com 4471" }), [expectation()]) === null);

  check("a different account is a different payment",
    recurringAmbiguity(charge({ accountId: OTHER_ACC }), [expectation()]) === null);
  check("so is a different currency",
    recurringAmbiguity(charge({ currency: "USD" }), [expectation()]) === null);

  check("an amount outside tolerance is not the expected charge",
    recurringAmbiguity(charge({ amount: 19.99 }), [expectation()]) === null);
  check("but a few cents inside it is",
    recurringAmbiguity(charge({ amount: 14.2 }), [expectation()]) !== null);

  check("three weeks early is outside the window",
    recurringAmbiguity(charge({ occurredAt: "2026-12-14T10:00:00Z" }), [expectation()]) === null);
  check("two days late is inside it",
    recurringAmbiguity(charge({ occurredAt: "2027-01-06T10:00:00Z" }), [expectation()]) !== null);
  check("and a yearly rule gets a wider window than a weekly one",
    recurringAmbiguity(charge({ occurredAt: "2027-01-14T10:00:00Z" }),
      [expectation({ cadence: "yearly" })]) !== null &&
    recurringAmbiguity(charge({ occurredAt: "2027-01-14T10:00:00Z" }),
      [expectation({ cadence: "weekly" })]) === null);

  // On a variable rule the amount carries no information, so an amount
  // coincidence means nothing and every bill of roughly the right size
  // would be queued.
  check("a VARIABLE rule never produces an ambiguity",
    recurringAmbiguity(charge(), [expectation({ amount_mode: "variable" })]) === null);

  check("a paused rule is not waiting for anything",
    recurringAmbiguity(charge(), [expectation({ status: "paused" })]) === null);
  check("nor is one past its end date",
    recurringAmbiguity(charge(), [expectation({ ends_on: "2026-12-31" })]) === null);
  check("nor one with no expected date at all",
    recurringAmbiguity(charge(), [expectation({ next_expected_on: null })]) === null);

  // A charge with no description cannot be ambiguous ABOUT anything, and
  // queueing it would ask a question with no answer.
  check("a charge with no merchant is not queued",
    recurringAmbiguity(charge({ merchantRaw: null }), [expectation()]) === null);
  check("nor one with no account",
    recurringAmbiguity(charge({ accountId: null }), [expectation()]) === null);
  check("nor a refund or other non-positive amount",
    recurringAmbiguity(charge({ amount: 0 }), [expectation()]) === null);

  check("no rules means no questions", recurringAmbiguity(charge(), []) === null);
}

// =====================================================================
console.log("\n-- one question, not five --");
// =====================================================================
{
  // Two subscriptions at the same price on the same account. One question a
  // person can answer; five about one charge is a queue they abandon.
  const hit = recurringAmbiguity(charge({ occurredAt: "2027-01-05T10:00:00Z" }), [
    expectation({ rule_id: "far", label: "FAR", merchant_norm: "far thing",
      next_expected_on: "2027-01-08" }),
    expectation({ rule_id: "near", label: "NEAR", merchant_norm: "near thing",
      next_expected_on: "2027-01-05" }),
  ]);
  check("only one candidate comes back", hit !== null);
  check("and it is the one whose expected day is nearest",
    hit?.ruleId === "near", JSON.stringify(hit));
}

// =====================================================================
console.log("\n-- the engine's own merchant key is the one used --");
// =====================================================================
{
  // Not a second normaliser: the same function that writes
  // transaction_events.merchant_norm. Otherwise the app would hold two
  // different ideas of "the same merchant".
  check("accents fold, so Éxito and Exito are one shop",
    recurringAmbiguity(charge({ merchantRaw: "ÉXITO EXPRESS" }),
      [expectation({ merchant_norm: "exito express" })]) === null);
  check("case and punctuation do not matter either",
    recurringAmbiguity(charge({ merchantRaw: "Netflix.Com!" }), [expectation()]) === null);
}

// =====================================================================
console.log("\n-- the three merchant keys are one merchant key --");
// =====================================================================
{
  // The engine's TypeScript writes transaction_events.merchant_norm;
  // recurrence.js groups the browser's history; public.normalize_merchant()
  // drives the expectation view. Three runtimes, so three copies.
  //
  // Three IDENTICAL copies are fine. Two NEARLY identical ones would be a
  // disaster: the app would hold two different ideas of "the same merchant",
  // and a subscription could match an event the engine thought was a
  // different shop — or miss one it thought was the same.
  //
  // This test holds the JavaScript to the TypeScript; the SQL copy is held
  // to the JavaScript in tests/recurrence-schema.test.js. Transitively, all
  // three agree.
  const { createRequire } = await import("node:module");
  const requireCjs = createRequire(import.meta.url);
  const R = requireCjs("../recurrence.js");
  const { normalizeMerchant } = await import("../supabase/functions/_shared/reconciliation.ts");

  const CORPUS = [
    "NETFLIX.COM", "NETFLIX 4471", "netflix com", "  Spotify   AB  ",
    "ÉXITO EXPRESS", "Éxito Express 1234", "ALBERT HEIJN 1234 AMSTERDAM",
    "BEA, Betaalpas HEMA 55", "Café Düsseldorf", "O’Brien's Bar",
    "AMZN Mktp DE*2F4XY", "Straße 9", "SNCF 7", "A1", "123456", "   ", "",
    "Ümlaut Ärger Øre", "Zażółć gęślą jaźń", "Tesco-Extra/Store#9",
  ];
  const differences: string[] = [];
  CORPUS.forEach((raw) => {
    const ts = normalizeMerchant(raw);
    const js = R.normalizeMerchant(raw);
    if (ts !== js) differences.push(`${JSON.stringify(raw)}: ts=${JSON.stringify(ts)} js=${JSON.stringify(js)}`);
  });
  check("every string normalises identically in both",
    differences.length === 0, differences.join(" | "));
  check("and null does too",
    normalizeMerchant(null) === R.normalizeMerchant(null));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
