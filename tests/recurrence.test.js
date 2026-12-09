// Phase 6 — recurring payments and subscriptions.
//
//   node tests/recurrence.test.js
//
// Three things carry the weight here.
//
//   1. AN EXPECTATION IS NOT AN EXPENSE. The forecast objects are asserted to
//      have no `id`, no `amount_eur` and no `spent_on`, so anything that sums
//      expenses reads nothing from them. Double counting a subscription is
//      not something that has to be remembered — it is something the data
//      shape does not permit, and that is what these tests pin.
//
//   2. FALSE POSITIVES ARE THE REAL FAILURE. A subscription list that
//      contains the weekly groceries is a list nobody opens. Most of the
//      detection tests below are about what is NOT detected.
//
//   3. MONTH ARITHMETIC. A subscription billed on the 31st is billed on the
//      28th in February and on the 31st again in March. `setMonth` gives
//      2 March, and a rule that drifts a day every cycle ends up expecting a
//      charge in the wrong month and crying wolf when it does not come.

const R = require("../recurrence.js");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};
const eq = (name, got, want) =>
  check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const near = (name, got, want, tol = 0.005) =>
  check(name, Math.abs(got - want) <= tol, `got ${got}, want ${want}`);

let seq = 0;
const row = (note, spent_on, amount, extra) => Object.assign({
  id: "e" + (++seq),
  note,
  spent_on,
  amount_orig: amount,
  amount_eur: amount,
  currency: "EUR",
  account_id: "acc1",
  card_id: null,
  kind: "shared",
  payer: 0,
  category: "other",
  is_transfer: false,
}, extra || {});

// =====================================================================
console.log("-- dates: months are months, not 30 days --");
// =====================================================================
{
  eq("a month after 15 January is 15 February", R.addMonths("2026-01-15", 1), "2026-02-15");
  // The one that breaks naive Date arithmetic.
  eq("a month after 31 January is 28 February, not 2 March",
    R.addMonths("2026-01-31", 1), "2026-02-28");
  eq("and in a leap year it is the 29th", R.addMonths("2028-01-31", 1), "2028-02-29");
  // And it must come BACK. Keeping the clamped day would bill on the 28th
  // forever after one February.
  eq("a month after that February, anchored to 31, is 31 March",
    R.addMonths("2026-02-28", 1, 31), "2026-03-31");
  eq("a month after 30 November is 30 December", R.addMonths("2026-11-30", 1), "2026-12-30");
  eq("a month after December crosses the year", R.addMonths("2026-12-10", 1), "2027-01-10");
  eq("a year after 29 February clamps to the 28th",
    R.addMonths("2028-02-29", 12), "2029-02-28");

  eq("day arithmetic crosses a month", R.addDays("2026-01-30", 3), "2026-02-02");
  eq("and a year", R.addDays("2026-12-31", 1), "2027-01-01");
  eq("days between two dates", R.dayDiff("2026-01-01", "2026-02-01"), 31);
  eq("backwards is negative", R.dayDiff("2026-02-01", "2026-01-01"), -31);
}

// =====================================================================
console.log("\n-- cadence from a gap, or nothing at all --");
// =====================================================================
{
  eq("seven days is weekly", R.gapCadence("2026-01-01", "2026-01-08"), "weekly");
  eq("a day either side is still weekly", R.gapCadence("2026-01-01", "2026-01-07"), "weekly");
  eq("fourteen days is fortnightly", R.gapCadence("2026-01-01", "2026-01-15"), "fortnightly");
  eq("a month is monthly", R.gapCadence("2026-01-04", "2026-02-04"), "monthly");
  eq("a billing day that slips two days is still monthly",
    R.gapCadence("2026-01-04", "2026-02-06"), "monthly");
  eq("month-end to month-end is monthly even though the days differ",
    R.gapCadence("2026-01-31", "2026-02-28"), "monthly");
  eq("three months is quarterly", R.gapCadence("2026-01-15", "2026-04-15"), "quarterly");
  eq("twelve months is yearly", R.gapCadence("2026-01-15", "2027-01-15"), "yearly");

  // The refusals. A guess here becomes an alarm later.
  eq("twenty days is NOT 'roughly monthly'", R.gapCadence("2026-01-01", "2026-01-21"), null);
  eq("a month apart but billed ten days later is not monthly",
    R.gapCadence("2026-01-04", "2026-02-14"), null);
  eq("two months is nothing we name", R.gapCadence("2026-01-15", "2026-03-15"), null);
  eq("the same day is not a gap", R.gapCadence("2026-01-15", "2026-01-15"), null);
  eq("backwards is not a gap", R.gapCadence("2026-02-15", "2026-01-15"), null);
  eq("four days is nothing", R.gapCadence("2026-01-01", "2026-01-05"), null);
}

// =====================================================================
console.log("\n-- amount shape --");
// =====================================================================
{
  eq("identical charges are stable", R.amountShape([13.99, 13.99, 13.99]).shape, "stable");
  eq("a cent of drift is still stable", R.amountShape([13.99, 14.00, 13.99]).shape, "stable");
  eq("and the expected amount is the middle one",
    R.amountShape([13.99, 13.99, 13.99]).expected, 13.99);

  const changed = R.amountShape([9.99, 9.99, 9.99, 13.99, 13.99]);
  eq("an old run and a new run is a price change", changed.shape, "price_changed");
  eq("the expected amount becomes the NEW price", changed.expected, 13.99);
  eq("and the old one is kept so the rise can be named", changed.previous, 9.99);

  // The whole reason false positives matter.
  eq("weekly groceries are not a subscription",
    R.amountShape([42.10, 61.35, 38.90, 55.20]).shape, "unstable");
  eq("nor is a wandering amount with one repeat",
    R.amountShape([10, 25, 10, 40]).shape, "unstable");
  eq("an empty run is unstable, not stable", R.amountShape([]).shape, "unstable");
}

// =====================================================================
console.log("\n-- detection --");
// =====================================================================
{
  const expenses = [
    // A monthly subscription, four months, identical.
    row("NETFLIX.COM", "2026-09-04", 13.99),
    row("NETFLIX.COM", "2026-10-04", 13.99),
    row("NETFLIX.COM", "2026-11-04", 13.99),
    row("NETFLIX.COM", "2026-12-04", 13.99),
    // Only twice. Not yet a pattern.
    row("SPOTIFY", "2026-11-09", 10.99),
    row("SPOTIFY", "2026-12-09", 10.99),
    // Weekly groceries: regular as clockwork, amounts all over the place.
    row("ALBERT HEIJN", "2026-11-14", 42.10),
    row("ALBERT HEIJN", "2026-11-21", 61.35),
    row("ALBERT HEIJN", "2026-11-28", 38.90),
    row("ALBERT HEIJN", "2026-12-05", 55.20),
    // Same amount every time, but at no particular interval.
    row("PARKING GARAGE", "2026-10-02", 4.50),
    row("PARKING GARAGE", "2026-10-19", 4.50),
    row("PARKING GARAGE", "2026-11-27", 4.50),
    // A yearly domain renewal.
    row("DOMAIN RENEWAL", "2024-03-12", 14.00),
    row("DOMAIN RENEWAL", "2025-03-12", 14.00),
    row("DOMAIN RENEWAL", "2026-03-12", 14.00),
    // A card bill: recurring, same day, but a transfer.
    row("AMEX PAYMENT", "2026-10-28", 812.33, { is_transfer: true }),
    row("AMEX PAYMENT", "2026-11-28", 655.10, { is_transfer: true }),
    row("AMEX PAYMENT", "2026-12-28", 744.02, { is_transfer: true }),
  ];

  const found = R.detectRules(expenses, { today: "2026-12-10" });
  const byLabel = (s) => found.find((r) => r.label.indexOf(s) === 0);

  eq("the monthly subscription is detected", !!byLabel("NETFLIX"), true);
  eq("with the right cadence", byLabel("NETFLIX").cadence, "monthly");
  eq("the right amount", byLabel("NETFLIX").expected_amount, 13.99);
  eq("the right billing day", byLabel("NETFLIX").anchor_day, 4);
  eq("and all four occurrences", byLabel("NETFLIX").occurrences, 4);

  eq("the yearly renewal is detected", !!byLabel("DOMAIN"), true);
  eq("as yearly", byLabel("DOMAIN").cadence, "yearly");

  // Everything below is a refusal, and the refusals are the feature.
  eq("two occurrences are not yet a pattern", !!byLabel("SPOTIFY"), false);
  eq("weekly groceries are NOT a subscription", !!byLabel("ALBERT"), false);
  eq("a repeated amount at no interval is not one either", !!byLabel("PARKING"), false);
  eq("and a credit-card bill is not a subscription: its amount is whatever\n" +
     "        was spent, so an expected figure for it would be invented",
    !!byLabel("AMEX"), false);

  eq("nothing else was detected", found.length, 2);

  // One irregular gap disqualifies the whole run. A pattern with an
  // exception is not a pattern you can raise an alarm from.
  const skipped = [
    row("GYM", "2026-08-01", 29.00),
    row("GYM", "2026-09-01", 29.00),
    row("GYM", "2026-11-01", 29.00),
  ];
  eq("a missed month in the history is not a monthly rule",
    R.detectRules(skipped).length, 0);

  // Two charges on one day are not evidence of a cadence.
  const sameDay = [
    row("COFFEE", "2026-10-01", 3.50),
    row("COFFEE", "2026-10-01", 3.50),
    row("COFFEE", "2026-11-01", 3.50),
  ];
  eq("two charges on the same day do not make a third occurrence",
    R.detectRules(sameDay).length, 0);

  // A merchant string with a terminal number must not split the run.
  const terminals = [
    row("NETFLIX 4471", "2026-09-04", 13.99),
    row("NETFLIX 9982", "2026-10-04", 13.99),
    row("NETFLIX 1203", "2026-11-04", 13.99),
  ];
  eq("a changing terminal number is still one merchant",
    R.detectRules(terminals).length, 1);

  // Different accounts are different subscriptions.
  const twoAccounts = [
    row("CLOUD BACKUP", "2026-09-10", 5.00, { account_id: "accA" }),
    row("CLOUD BACKUP", "2026-10-10", 5.00, { account_id: "accA" }),
    row("CLOUD BACKUP", "2026-11-10", 5.00, { account_id: "accA" }),
    row("CLOUD BACKUP", "2026-09-10", 5.00, { account_id: "accB" }),
    row("CLOUD BACKUP", "2026-10-10", 5.00, { account_id: "accB" }),
    row("CLOUD BACKUP", "2026-11-10", 5.00, { account_id: "accB" }),
  ];
  const two = R.detectRules(twoAccounts);
  eq("the same service on two accounts is two rules, not one at double the\n" +
     "        price", two.length, 2);
  eq("each at its own amount", two[0].expected_amount, 5.00);

  // Dismissed suggestions must stay dismissed.
  const key = byLabel("NETFLIX").key;
  eq("a known key is not suggested again",
    R.detectRules(expenses, { known: [key] }).length, 1);

  // A price rise is detected AS a subscription, with the rise named.
  const risen = [
    row("STREAMING", "2026-08-20", 9.99),
    row("STREAMING", "2026-09-20", 9.99),
    row("STREAMING", "2026-10-20", 13.99),
    row("STREAMING", "2026-11-20", 13.99),
  ];
  const r = R.detectRules(risen)[0];
  eq("a subscription whose price went up is still detected", !!r, true);
  eq("the expected amount is the new price", r.expected_amount, 13.99);
  eq("the old price is kept", r.previous_amount, 9.99);
  eq("and the change is flagged rather than absorbed", r.price_changed, true);

  // Month-end billing, which is where the date arithmetic earns its keep.
  const monthEnd = [
    row("HOSTING", "2026-08-31", 7.50),
    row("HOSTING", "2026-09-30", 7.50),
    row("HOSTING", "2026-10-31", 7.50),
  ];
  const me = R.detectRules(monthEnd)[0];
  eq("a month-end subscription is detected", !!me, true);
  eq("and is anchored to the 31st, not to whichever shorter month it last\n" +
     "        landed in", me.anchor_day, 31);
}

// =====================================================================
console.log("\n-- what a confirmed rule says about now --");
// =====================================================================
{
  const rule = {
    id: "r1",
    label: "NETFLIX.COM",
    merchant_norm: "netflix com",
    currency: "EUR",
    account_id: "acc1",
    cadence: "monthly",
    anchor_day: 4,
    expected_amount: 13.99,
    tolerance_pct: 5,
    status: "active",
  };
  const history = [
    row("NETFLIX.COM", "2026-09-04", 13.99),
    row("NETFLIX.COM", "2026-10-04", 13.99),
    row("NETFLIX.COM", "2026-11-04", 13.99),
  ];

  let st = R.ruleStatus(rule, history, "2026-11-10");
  eq("a charge that has arrived reads as arrived", st.state, "arrived");
  eq("and the next one is a month later", st.nextExpectedOn, "2026-12-04");

  st = R.ruleStatus(rule, history, "2026-12-01");
  eq("a few days before the next charge it is due, not late", st.state, "due");

  st = R.ruleStatus(rule, history, "2026-12-07");
  eq("three days past the billing day it is late", st.state, "late");
  eq("and says how late", st.daysLate, 3);

  st = R.ruleStatus(rule, history, "2026-12-14");
  eq("past the grace period it is missed", st.state, "missed");
  eq("with the days counted", st.daysLate, 10);

  // The rule that stops a cancelled subscription alarming forever.
  st = R.ruleStatus(rule, history, "2027-02-20");
  eq("after two whole periods of silence it reads as ended, not missed",
    st.state, "ended");

  // A price change is a fact about the charge that arrived, reported
  // alongside the timing rather than instead of it.
  const dearer = history.concat([row("NETFLIX.COM", "2026-12-04", 15.99)]);
  st = R.ruleStatus(rule, dearer, "2026-12-10");
  eq("the charge arrived", st.state, "arrived");
  eq("and the price change is flagged", st.priceChanged, true);
  eq("with the amount that was expected", st.previousAmount, 13.99);
  eq("and the amount that came", st.lastAmount, 15.99);

  // Within tolerance is not a price change.
  const rounded = history.concat([row("NETFLIX.COM", "2026-12-04", 14.10)]);
  eq("a few cents is not a price rise",
    R.ruleStatus(rule, rounded, "2026-12-10").priceChanged, false);

  // A confirmed rule with nothing behind it says so.
  eq("a rule with no history says so rather than inventing a next date",
    R.ruleStatus(rule, [], "2026-12-10").state, "no_history");
  eq("and names no next date",
    R.ruleStatus(rule, [], "2026-12-10").nextExpectedOn, null);
}

// =====================================================================
console.log("\n-- the forecast is not a ledger --");
// =====================================================================
{
  const rules = [
    { id: "r1", label: "NETFLIX.COM", merchant_norm: "netflix com", currency: "EUR",
      account_id: "acc1", cadence: "monthly", anchor_day: 4, expected_amount: 13.99,
      tolerance_pct: 5, status: "active" },
    { id: "r2", label: "GYM", merchant_norm: "gym", currency: "EUR",
      account_id: "acc1", cadence: "monthly", anchor_day: 20, expected_amount: 29.00,
      tolerance_pct: 5, status: "active" },
    { id: "r3", label: "OLD THING", merchant_norm: "old thing", currency: "EUR",
      account_id: "acc1", cadence: "monthly", anchor_day: 1, expected_amount: 4.00,
      tolerance_pct: 5, status: "dismissed" },
  ];
  const history = [
    row("NETFLIX.COM", "2026-11-04", 13.99),
    row("NETFLIX.COM", "2026-12-04", 13.99),
    row("GYM", "2026-11-20", 29.00),
    row("GYM", "2026-12-20", 29.00),
    row("OLD THING", "2026-12-01", 4.00),
  ];

  const up = R.outlook(rules, history, "2026-12-22", 45);
  eq("a dismissed rule forecasts nothing", up.filter((e) => e.ruleId === "r3").length, 0);
  eq("the two active ones are forecast", up.length, 2);
  eq("soonest first", up[0].expectedOn, "2027-01-04");

  // THE assertion of this file. A forecast must be unusable as a ledger row.
  const e = up[0];
  check("a forecast has no id", !("id" in e), JSON.stringify(e));
  check("no amount_eur, so nothing that totals expenses can see it",
    !("amount_eur" in e), JSON.stringify(e));
  check("and no spent_on, because it has not been spent",
    !("spent_on" in e), JSON.stringify(e));
  check("what it has instead is expectedOn and expectedAmount",
    e.expectedOn === "2027-01-04" && e.expectedAmount === 13.99, JSON.stringify(e));

  // And the belt-and-braces proof: run the forecast through the same
  // function the dashboard totals expenses with.
  const ED = require("../expense-display.js");
  eq("the app's own total reads zero from a list of forecasts",
    ED.netTotalEUR(up), 0);

  // Combining actual expenses with forecasts must not change the total.
  const actualTotal = ED.netTotalEUR(history);
  eq("and adding forecasts to real expenses leaves the total untouched",
    ED.netTotalEUR(history.concat(up)), actualTotal);
}

// =====================================================================
console.log("\n-- what actually wants a person --");
// =====================================================================
{
  const rules = [
    { id: "ok", label: "FINE", merchant_norm: "fine", currency: "EUR", account_id: "acc1",
      cadence: "monthly", anchor_day: 10, expected_amount: 5, tolerance_pct: 5, status: "active" },
    { id: "gone", label: "MISSING", merchant_norm: "missing", currency: "EUR", account_id: "acc1",
      cadence: "monthly", anchor_day: 1, expected_amount: 8, tolerance_pct: 5, status: "active" },
    { id: "dear", label: "DEARER", merchant_norm: "dearer", currency: "EUR", account_id: "acc1",
      cadence: "monthly", anchor_day: 15, expected_amount: 10, tolerance_pct: 5, status: "active" },
  ];
  const history = [
    row("FINE", "2026-12-10", 5),
    row("MISSING", "2026-10-01", 8),
    row("DEARER", "2026-12-15", 18),
  ];
  const flagged = R.needsAttention(rules, history, "2026-12-20");
  const ids = flagged.map((f) => f.ruleId).sort();
  eq("a charge that arrived on time is not flagged", ids.indexOf("ok"), -1);
  eq("a missing charge is", ids.indexOf("gone") >= 0, true);
  eq("so is a price rise", ids.indexOf("dear") >= 0, true);
  eq("and nothing else is", flagged.length, 2);

  // Once a subscription has clearly ended it stops being a problem: a list
  // of real problems that never empties is a list nobody reads.
  const long = R.needsAttention(rules, history, "2027-06-01");
  eq("a long-cancelled subscription is no longer flagged",
    long.filter((f) => f.ruleId === "gone").length, 0);
}

// =====================================================================
console.log("\n-- custom intervals: every N --");
// =====================================================================
{
  // The cadence is the unit and interval_count multiplies it, so "every six
  // weeks" needs no new vocabulary and no second piece of date arithmetic.
  eq("every 6 weeks", R.advance("2026-01-01", "weekly", null, 6), "2026-02-12");
  eq("every 2 months", R.advance("2026-01-15", "monthly", 15, 2), "2026-03-15");
  eq("every 2 years", R.advance("2026-03-01", "yearly", 1, 2), "2028-03-01");
  eq("and the anchor day still comes back after a short month",
    R.advance("2026-01-31", "monthly", 31, 1), "2026-02-28");

  const rule = {
    id: "r", label: "VEG BOX", merchant_norm: "veg box", currency: "EUR",
    account_id: "acc1", cadence: "weekly", interval_count: 3,
    expected_amount: 22.5, tolerance_pct: 5, status: "active",
  };
  const history = [row("VEG BOX", "2026-12-01", 22.5)];
  eq("a three-weekly rule expects three weeks on, not one",
    R.ruleStatus(rule, history, "2026-12-05").nextExpectedOn, "2026-12-22");
  eq("and is not late a week later",
    R.ruleStatus(rule, history, "2026-12-09").state, "due");

  eq("a missing interval_count means every one",
    R.intervalOf({ cadence: "monthly" }), 1);
  eq("as does a nonsense one", R.intervalOf({ interval_count: 0 }), 1);
}

// =====================================================================
console.log("\n-- fixed and variable amounts --");
// =====================================================================
{
  const base = {
    id: "r", label: "ENERGY", merchant_norm: "energy", currency: "EUR",
    account_id: "acc1", cadence: "monthly", anchor_day: 12,
    expected_amount: 120, tolerance_pct: 5, status: "active",
  };
  const history = [
    row("ENERGY", "2026-10-12", 118),
    row("ENERGY", "2026-11-12", 134),
    row("ENERGY", "2026-12-12", 97),
  ];

  const fixed = R.ruleStatus(Object.assign({}, base, { amount_mode: "fixed" }),
    history, "2026-12-15");
  eq("on a FIXED rule a different amount is a price change",
    fixed.priceChanged, true);

  const variable = R.ruleStatus(Object.assign({}, base, { amount_mode: "variable" }),
    history, "2026-12-15");
  eq("on a VARIABLE rule it is simply the amount -- an energy bill that\n" +
     "        moves every month is not a price rise every month",
    variable.priceChanged, false);
  eq("and the mode is reported so the screen can say which it is",
    variable.amountMode, "variable");

  // The timing is still watched. A variable bill that never arrives is every
  // bit as wrong as a fixed one that never arrives.
  const late = R.ruleStatus(Object.assign({}, base, { amount_mode: "variable" }),
    history, "2027-01-25");
  eq("a variable bill that did not arrive is still missed", late.state, "missed");

  eq("and only the fixed one reaches the attention list",
    R.needsAttention([
      Object.assign({}, base, { id: "f", amount_mode: "fixed" }),
      Object.assign({}, base, { id: "v", amount_mode: "variable" }),
    ], history, "2026-12-15").map((s) => s.ruleId).join(","), "f");
}

// =====================================================================
console.log("\n-- a rule created before its first charge --");
// =====================================================================
{
  // The whole reason starts_on exists: no amount of history can anchor a
  // subscription that has not been charged yet.
  const rule = {
    id: "new", label: "NEW GYM", merchant_norm: "new gym", currency: "EUR",
    account_id: "acc1", cadence: "monthly", anchor_day: 5,
    expected_amount: 35, tolerance_pct: 5, status: "active",
    starts_on: "2027-01-05",
  };
  let st = R.ruleStatus(rule, [], "2026-12-28");
  eq("it expects its start date", st.nextExpectedOn, "2027-01-05");
  eq("and is 'due' rather than 'no history'", st.state, "due");

  st = R.ruleStatus(rule, [], "2026-11-01");
  eq("far out it is merely scheduled", st.state, "scheduled");

  st = R.ruleStatus(rule, [], "2027-01-20");
  eq("if the first charge never comes it is missed", st.state, "missed");
  eq("with the days counted", st.daysLate, 15);

  eq("a rule with neither history nor a start date still says so",
    R.ruleStatus(Object.assign({}, rule, { starts_on: null }), [], "2026-12-28").state,
    "no_history");
}

// =====================================================================
console.log("\n-- ending, pausing and archiving --");
// =====================================================================
{
  const rule = {
    id: "r", label: "CONTRACT", merchant_norm: "contract", currency: "EUR",
    account_id: "acc1", cadence: "monthly", anchor_day: 1,
    expected_amount: 50, tolerance_pct: 5, status: "active",
  };
  const history = [
    row("CONTRACT", "2026-11-01", 50),
    row("CONTRACT", "2026-12-01", 50),
  ];

  // A twelve-month contract stops expecting when it is over rather than
  // being reported missing every month for ever.
  const ending = Object.assign({}, rule, { ends_on: "2026-12-31" });
  eq("past its end date a rule is ended, not missed",
    R.ruleStatus(ending, history, "2027-02-10").state, "ended");
  eq("and forecasts nothing", R.outlook([ending], history, "2027-02-10", 60).length, 0);
  // The December charge has already happened and January is past the end,
  // so there is nothing left to expect -- which is the point of ends_on.
  eq("once the last charge inside the term has arrived, nothing more is\n" +
     "        expected", R.ruleStatus(ending, history, "2026-12-20").nextExpectedOn, null);
  // But a charge still inside the term is expected normally.
  eq("a charge still inside the term is expected as usual",
    R.ruleStatus(ending, [history[0]], "2026-11-20").nextExpectedOn, "2026-12-01");

  // Paused is a deliberate silence, not a fault.
  const paused = Object.assign({}, rule, { status: "paused" });
  eq("a paused rule reads as paused", R.ruleStatus(paused, history, "2027-03-01").state, "paused");
  eq("forecasts nothing", R.outlook([paused], history, "2027-03-01", 60).length, 0);
  eq("and never reaches the attention list, however long it is paused",
    R.needsAttention([paused], history, "2027-06-01").length, 0);

  ["dismissed", "ended", "archived"].forEach((status) => {
    const r = Object.assign({}, rule, { status });
    eq(`a ${status} rule forecasts nothing`,
      R.outlook([r], history, "2027-01-05", 60).length, 0);
    eq(`and raises nothing`, R.needsAttention([r], history, "2027-06-01").length, 0);
  });

  eq("only an active rule is running", R.isRunning(rule), true);
  eq("a paused one is not", R.isRunning(paused), false);
}

// =====================================================================
console.log("\n-- expected monthly spending --");
// =====================================================================
{
  // Normalised through the YEAR, not by calling a month four weeks. Four
  // weeks a month undercounts by most of a payment a year, which on a €40
  // weekly box is €160 nobody budgeted for.
  eq("a weekly charge is 52/12 a month, not 4",
    Math.round(R.monthlyAmount({ cadence: "weekly", expected_amount: 12 }) * 100) / 100,
    52);
  eq("a monthly charge is itself",
    R.monthlyAmount({ cadence: "monthly", expected_amount: 13.99 }), 13.99);
  eq("a quarterly charge is a third of itself",
    R.monthlyAmount({ cadence: "quarterly", expected_amount: 30 }), 10);
  eq("a yearly charge is a twelfth",
    R.monthlyAmount({ cadence: "yearly", expected_amount: 120 }), 10);
  eq("and every-two-months is half of monthly",
    R.monthlyAmount({ cadence: "monthly", expected_amount: 20, interval_count: 2 }), 10);

  const rules = [
    { id: "a", cadence: "monthly", expected_amount: 13.99, currency: "EUR", status: "active" },
    { id: "b", cadence: "yearly", expected_amount: 120, currency: "EUR", status: "active" },
    { id: "c", cadence: "monthly", expected_amount: 9.99, currency: "USD", status: "active",
      amount_mode: "variable" },
    { id: "d", cadence: "monthly", expected_amount: 99, currency: "EUR", status: "paused" },
    { id: "e", cadence: "monthly", expected_amount: 99, currency: "EUR", status: "archived" },
  ];
  const m = R.monthlyOutlook(rules, "2026-12-09");

  // Grouped, not converted. Converting a future amount at today's rate would
  // state a figure the household has never been charged and will not be.
  eq("currencies are kept apart rather than converted",
    m.byCurrency.map((b) => b.currency).join(","), "EUR,USD");
  near("the euro total adds the yearly one as a twelfth",
    m.byCurrency[0].total, 13.99 + 10);
  near("the dollar total is its own", m.byCurrency[1].total, 9.99);
  eq("paused and archived rules cost nothing", m.ruleCount, 3);
  eq("and the variable ones are counted separately, because an average of\n" +
     "        the past is not a price", m.variableCount, 1);

  const ended = R.monthlyOutlook([
    { id: "x", cadence: "monthly", expected_amount: 50, currency: "EUR",
      status: "active", ends_on: "2026-11-30" },
  ], "2026-12-09");
  eq("a rule past its end date costs nothing either", ended.ruleCount, 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
