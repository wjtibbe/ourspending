// Phase 7 — the control centre's logic.
//
//   node tests/control-dashboard.test.js
//
// Two things carry the weight here, and both are about honesty rather than
// arithmetic.
//
//   * A dashboard that shows green because it has no data is worse than no
//     dashboard: it is a reason not to look. So every assertion about an
//     absent fact checks that the state SAYS it is absent -- not_configured,
//     never_used, unknown -- and never that it quietly became healthy.
//
//   * The classes of money must not be added together. A card repayment, a
//     refund and a fee are wrong to sum in three different ways, and the
//     breakdown's job is to keep them apart. The tests that matter most are
//     the ones proving a transfer never lands in a spending total.
//
// Zero dependencies, like everything else here.

const CD = require("../control-dashboard.js");
require("../sync-health.js");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};
const eq = (name, got, want) =>
  check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const near = (name, got, want, tol = 0.005) =>
  check(name, Math.abs(got - want) <= tol, `got ${got}, want ${want}`);

const NOW = new Date("2026-12-09T12:00:00Z");
const iso = (d) => new Date(d).toISOString();
const hoursAgo = (h) => iso(NOW.getTime() - h * 3600000);
const daysAgo = (d) => iso(NOW.getTime() - d * 86400000);

// =====================================================================
console.log("-- email: the ladder is sync-health's, renamed --");
// =====================================================================
{
  eq("no connection is not_configured, never healthy",
    CD.emailStatus(null, NOW).state, "not_configured");
  eq("and carries severity 0 -- nothing is wrong, it was never set up",
    CD.emailStatus(null, NOW).severity, 0);

  const fresh = { enabled: true, last_synced_at: hoursAgo(0.5), account_email: "a@example.test" };
  eq("a sync half an hour ago is healthy", CD.emailStatus(fresh, NOW).state, "healthy");
  eq("and the mailbox is shown as the detail",
    CD.emailStatus(fresh, NOW).detail, "a@example.test");

  eq("connected but never synced is never_used, NOT healthy and NOT stale",
    CD.emailStatus({ enabled: true, last_synced_at: null }, NOW).state, "never_used");

  eq("no success for three hours is stale",
    CD.emailStatus({ enabled: true, last_synced_at: hoursAgo(3) }, NOW).state, "stale");

  eq("a dead grant is reconnect, not stale -- waiting does not fix it",
    CD.emailStatus({ enabled: true, last_synced_at: hoursAgo(1), last_error: "invalid_grant" }, NOW).state,
    "reconnect");
  eq("and it outranks everything else on the screen",
    CD.emailStatus({ enabled: true, last_error: "invalid_grant" }, NOW).severity, 2);

  eq("any other error is failing",
    CD.emailStatus({ enabled: true, last_synced_at: hoursAgo(1), last_error: "boom" }, NOW).state,
    "failing");
  eq("the error text is carried so the screen can show it",
    CD.emailStatus({ enabled: true, last_error: "boom" }, NOW).reason, "boom");

  eq("switched off is disabled, which is a choice and not a fault",
    CD.emailStatus({ enabled: false, last_synced_at: hoursAgo(100) }, NOW).state, "disabled");
  eq("and severity 0",
    CD.emailStatus({ enabled: false }, NOW).severity, 0);

  // The point of delegating rather than re-deriving: this file must agree
  // with sync-health.js on every input, by construction.
  const SH = require("../sync-health.js");
  const cases = [
    null,
    { enabled: true, last_synced_at: hoursAgo(0.1) },
    { enabled: true, last_synced_at: hoursAgo(5) },
    { enabled: true, last_synced_at: null },
    { enabled: false },
    { enabled: true, last_error: "insufficient_scope" },
    { enabled: true, last_error: "nope" },
  ];
  const MAP = {
    none: "not_configured", disabled: "disabled", reconnect: "reconnect",
    failed: "failing", delayed: "stale", awaiting: "never_used", healthy: "healthy",
  };
  let agree = 0;
  cases.forEach((c) => {
    if (CD.emailStatus(c, NOW).state === MAP[SH.syncHealth(c, NOW).state]) agree++;
  });
  eq("every input maps straight through from sync-health.js", agree, cases.length);
}

// =====================================================================
console.log("\n-- apple pay: the ladder is the SQL view's --");
// =====================================================================
{
  eq("no connection row is not_configured",
    CD.applePayStatus(null).state, "not_configured");

  eq("the view's 'never_used' passes through unchanged -- an unfinished\n" +
     "        Shortcut must never read as healthy",
    CD.applePayStatus({ state: "never_used" }).state, "never_used");
  eq("the view's 'quiet' becomes 'stale'",
    CD.applePayStatus({ state: "quiet", last_event_at: daysAgo(40) }).state, "stale");
  eq("'failing' passes through", CD.applePayStatus({ state: "failing" }).state, "failing");
  eq("'healthy' passes through", CD.applePayStatus({ state: "healthy" }).state, "healthy");
  eq("'disabled' passes through", CD.applePayStatus({ state: "disabled" }).state, "disabled");
  eq("a state the view does not define becomes 'unknown', not 'healthy'",
    CD.applePayStatus({ state: "something_new" }).state, "unknown");
  eq("and 'unknown' is worth a look rather than fine",
    CD.applePayStatus({ state: "something_new" }).severity, 1);

  // No credential ever reaches the screen. This object IS what the screen
  // renders, so the assertion is on the object itself.
  const st = CD.applePayStatus({
    state: "healthy", device_label: "Willem's iPhone", last_event_at: hoursAgo(2),
    token_hint: "abcd1234", token_sha256: "deadbeef", last_error: null,
    events_total: 7, events_in_review: 1,
  });
  eq("the device label is shown", st.detail, "Willem's iPhone");
  check("the token hint is NOT carried to the screen",
    !("token_hint" in st) && !JSON.stringify(st).includes("abcd1234"), JSON.stringify(st));
  check("nor is the digest",
    !JSON.stringify(st).includes("deadbeef"), JSON.stringify(st));
  eq("event counts come through as numbers", st.eventsTotal, 7);
  eq("so does the review count", st.eventsInReview, 1);
}

// =====================================================================
console.log("\n-- statements: no schedule, so no 'late' until a cycle is missed --");
// =====================================================================
{
  eq("nothing ever imported is not_configured",
    CD.statementStatus([], NOW).state, "not_configured");
  eq("and so is a null", CD.statementStatus(null, NOW).state, "not_configured");

  eq("an import last week is healthy",
    CD.statementStatus([{ account_id: "a", last_imported_at: daysAgo(7) }], NOW).state, "healthy");

  eq("a monthly cycle not yet missed is still healthy at 44 days",
    CD.statementStatus([{ account_id: "a", last_imported_at: daysAgo(44) }], NOW).state, "healthy");
  eq("but 46 days means a statement was certainly issued and not imported",
    CD.statementStatus([{ account_id: "a", last_imported_at: daysAgo(46) }], NOW).state, "stale");

  eq("the newest import across accounts is what counts",
    CD.statementStatus([
      { account_id: "a", last_imported_at: daysAgo(90) },
      { account_id: "b", last_imported_at: daysAgo(2) },
    ], NOW).state, "healthy");

  eq("coverage rows with no usable timestamp are 'unknown', not 'healthy'",
    CD.statementStatus([{ account_id: "a", last_imported_at: null }], NOW).state, "unknown");
  eq("and the reason says why",
    CD.statementStatus([{ account_id: "a", last_imported_at: "" }], NOW).reason,
    "no_import_timestamp");
}

// =====================================================================
console.log("\n-- the list: worst first, stable order within a severity --");
// =====================================================================
{
  const rows = CD.integrationRows({
    emailConnection: { enabled: true, last_synced_at: hoursAgo(0.2) },
    applePayHealth: { state: "failing", last_error: "bad_token" },
    statementCoverage: [{ account_id: "a", last_imported_at: daysAgo(3) }],
  }, NOW);
  eq("three integrations, always", rows.length, 3);
  eq("the broken one is first", rows[0].integration, "apple_pay");
  eq("and it is the only severity 2", rows.filter((r) => r.severity === 2).length, 1);

  const allFine = CD.integrationRows({
    emailConnection: { enabled: true, last_synced_at: hoursAgo(0.2) },
    applePayHealth: { state: "healthy", last_event_at: hoursAgo(1) },
    statementCoverage: [{ account_id: "a", last_imported_at: daysAgo(3) }],
  }, NOW);
  eq("with nothing wrong the order is fixed: email first",
    allFine.map((r) => r.integration).join(","), "email,apple_pay,statement");

  const nothingSetUp = CD.integrationRows({}, NOW);
  eq("an empty household lists all three as not_configured",
    nothingSetUp.filter((r) => r.state === "not_configured").length, 3);
  eq("and none of them claims to be healthy",
    nothingSetUp.filter((r) => r.state === "healthy").length, 0);
}

// =====================================================================
console.log("\n-- coverage per account: accounts are the spine --");
// =====================================================================
{
  const accounts = [
    { id: "acc1", label: "ABN Current", kind: "payment", currency: "EUR", active: true },
    { id: "acc2", label: "Amex Green", kind: "credit_card", currency: "EUR", active: true },
    { id: "acc3", label: "Cash", kind: "cash", currency: "EUR", active: true },
    { id: "acc4", label: "Old account", kind: "payment", currency: "EUR", active: false },
  ];
  const coverage = [{
    account_id: "acc1", import_count: 3,
    covered_from: "2026-09-01", covered_to: "2026-11-30",
    last_period_start: "2026-11-01", last_period_end: "2026-11-30",
    last_imported_at: daysAgo(4), last_format: "camt053", any_period_stated: true,
  }];
  const gaps = [{ account_id: "acc1", gap_start: "2026-10-01", gap_end: "2026-10-05", gap_days: 5 }];

  const rows = CD.coverageByAccount(accounts, coverage, gaps, NOW);
  eq("cash is excluded -- no institution issues a statement for pocket money",
    rows.filter((r) => r.kind === "cash").length, 0);
  eq("an archived account is excluded too",
    rows.filter((r) => r.accountId === "acc4").length, 0);
  eq("two accounts remain", rows.length, 2);

  const a1 = rows.find((r) => r.accountId === "acc1");
  const a2 = rows.find((r) => r.accountId === "acc2");

  eq("an account with no import ever says exactly that",
    a2.state, "never_imported");
  eq("and reports zero imports rather than a blank", a2.importCount, 0);
  eq("with no invented period", a2.lastPeriodEnd, null);

  eq("a recent import with a hole in it reports the hole, not the recency",
    a1.state, "has_gaps");
  eq("the gap is carried through", a1.gaps.length, 1);
  eq("the last imported period is the newest import's own period, not the\n" +
     "        furthest date ever covered", a1.lastPeriodEnd, "2026-11-30");
  eq("a stated period is marked as stated", a1.periodStated, true);

  const noGaps = CD.coverageByAccount(accounts, coverage, [], NOW);
  eq("without gaps a recent import is simply covered",
    noGaps.find((r) => r.accountId === "acc1").state, "covered");

  const old = CD.coverageByAccount(accounts,
    [Object.assign({}, coverage[0], { last_imported_at: daysAgo(60), any_period_stated: false })],
    [], NOW);
  const oldA1 = old.find((r) => r.accountId === "acc1");
  eq("an import 60 days ago with no gaps is stale", oldA1.state, "stale");
  eq("and an inferred period is not presented as a stated one",
    oldA1.periodStated, false);
}

// =====================================================================
console.log("\n-- what a row of money IS --");
// =====================================================================
{
  eq("a plain positive row is spend",
    CD.movementOf({ amount_eur: 12.5 }), "spend");
  eq("is_transfer wins over everything",
    CD.movementOf({ amount_eur: 400, is_transfer: true, event_kinds: "fee" }), "transfer");
  eq("a fee event is a fee", CD.movementOf({ amount_eur: 1.2, event_kinds: "fee" }), "fee");
  eq("a cashback event is cashback",
    CD.movementOf({ amount_eur: -3.1, event_kinds: "cashback" }), "cashback");
  eq("a refund event is a refund",
    CD.movementOf({ amount_eur: -27.3, event_kinds: "refund" }), "refund");
  eq("cashback outranks refund when a row somehow carries both",
    CD.movementOf({ amount_eur: -5, event_kinds: "refund,cashback" }), "cashback");
  eq("an ATM withdrawal is a transfer even if the ledger row forgot to say so",
    CD.movementOf({ amount_eur: 100, event_kinds: "atm_withdrawal" }), "transfer");
  eq("so is a card repayment",
    CD.movementOf({ amount_eur: 800, event_kinds: "card_repayment" }), "transfer");

  // The honest sixth class.
  eq("money back with no recorded kind is 'credit', not a guessed refund",
    CD.movementOf({ amount_eur: -9.99 }), "credit");
  check("and 'credit' is not one of the kinds we claim to know",
    CD.MOVEMENT.indexOf("credit") !== -1 && CD.movementOf({ amount_eur: -9.99 }) !== "refund");

  eq("an array of event kinds works as well as a comma string",
    CD.movementOf({ amount_eur: -1, event_kinds: ["refund"] }), "refund");
  eq("so does a single eventKind",
    CD.movementOf({ amount_eur: -1, eventKind: "cashback" }), "cashback");

  eq("only transfers are kept out of spending",
    CD.MOVEMENT.filter((m) => !CD.countsTowardsSpending(m)).join(","), "transfer");
}

// =====================================================================
console.log("\n-- the breakdown --");
// =====================================================================
{
  const rows = [
    // Willem's shared groceries, Wise card on the Wise account.
    { id: "e1", amount_eur: 40, currency: "EUR", kind: "shared", payer: 0,
      category: "groceries", account_id: "accW", card_id: "cardW", event_kinds: "purchase" },
    // Steffie's shared groceries, same account, HER card.
    { id: "e2", amount_eur: 60, currency: "EUR", kind: "shared", payer: 1,
      category: "groceries", account_id: "accW", card_id: "cardS", event_kinds: "purchase" },
    // Willem's private transport, in COP.
    { id: "e3", amount_eur: 10, currency: "COP", kind: "p0", payer: 0,
      category: "transport", account_id: "accW", card_id: "cardW", event_kinds: "purchase" },
    // A refund of part of the groceries.
    { id: "e4", amount_eur: -15, currency: "EUR", kind: "shared", payer: 0,
      category: "groceries", account_id: "accW", card_id: "cardW", event_kinds: "refund" },
    // Cashback, which is neither a purchase nor a refund.
    { id: "e5", amount_eur: -2, currency: "EUR", kind: "shared", payer: 0,
      category: "other", account_id: "accW", event_kinds: "cashback" },
    // A Wise fee.
    { id: "e6", amount_eur: 1.5, currency: "EUR", kind: "shared", payer: 0,
      category: "other", account_id: "accW", event_kinds: "fee" },
    // The Amex bill, paid from the bank account. NOT spending.
    { id: "e7", amount_eur: 500, currency: "EUR", kind: "shared", payer: 0,
      category: "other", account_id: "accABN", is_transfer: true, event_kinds: "card_repayment" },
    // A manual row with no account at all.
    { id: "e8", amount_eur: 7, currency: "EUR", kind: "p1", payer: 1, category: "eating_out" },
  ];

  const b = CD.breakdown(rows);

  eq("every row is counted", b.rowCount, 8);
  near("spend is only the purchases and the unattributed manual row",
    b.totals.spend, 40 + 60 + 10 + 7);
  near("the refund is its own figure", b.totals.refund, -15);
  near("so is the cashback", b.totals.cashback, -2);
  near("so is the fee", b.totals.fee, 1.5);
  near("and the card bill is a transfer", b.totals.transfer, 500);

  // The assertion with the most weight in this file.
  near("the net total excludes the card bill entirely -- counting it would\n" +
       "        count the same purchases twice", b.net, 40 + 60 + 10 + 7 - 15 - 2 + 1.5);
  check("and the €500 appears nowhere in the net total",
    Math.abs(b.net - 601.5) > 1, String(b.net));

  eq("both currencies present are reported", b.currencies.join(","), "COP,EUR");

  const w = b.byMember.find((m) => m.slot === 0);
  const s = b.byMember.find((m) => m.slot === 1);
  near("Willem's net is his shared payments plus his private spending",
    w.net, 40 + 10 - 15 - 2 + 1.5);
  near("Steffie's is hers", s.net, 60 + 7);
  near("and the shared/private split is kept", s.private, 7);

  const accW = b.byAccount.find((a) => a.accountId === "accW");
  near("the Wise account carries everything that happened on it",
    accW.net, 40 + 60 + 10 - 15 - 2 + 1.5);
  const accABN = b.byAccount.find((a) => a.accountId === "accABN");
  near("the bank account's only row is the transfer, so its net is zero",
    accABN.net, 0);
  near("though the transfer is still recorded against it",
    accABN.byMovement.transfer, 500);

  eq("one account and two cards make two payment methods, not one",
    b.byMethod.filter((m) => m.cardId).length, 2);
  const mW = b.byMethod.find((m) => m.cardId === "cardW");
  near("Willem's card's own net", mW.net, 40 + 10 - 15);

  eq("spending rows with no card are counted rather than quietly dropped",
    b.unknownCard, 3);
  eq("and so are spending rows with no account", b.unknownAccount, 1);
  // The card bill is the row that must NOT inflate that count: a repayment
  // has no card by its nature, and reporting it as missing data would send
  // someone looking for a cause that is not there.
  check("the card bill is not counted as missing a card", b.unknownCard === 3);

  const cats = b.byCategory.map((c) => c.category);
  check("categories are present", cats.indexOf("groceries") !== -1, cats.join(","));
  const gro = b.byCategory.find((c) => c.category === "groceries");
  near("groceries nets the refund off", gro.net, 40 + 60 - 15);

  const empty = CD.breakdown([]);
  eq("an empty list nets zero rather than throwing", empty.net, 0);
  eq("and reports no currencies", empty.currencies.length, 0);
  eq("a null list is the same", CD.breakdown(null).rowCount, 0);
}

// =====================================================================
console.log("\n-- verification status --");
// =====================================================================
{
  eq("the engine's answer is used when there is one",
    CD.verificationOf({ best_confidence: "settled", verification: "manual" }), "settled");
  eq("the row's own recorded verification is the fallback",
    CD.verificationOf({ verification: "notified" }), "notified");
  eq("a row that says nothing returns null, NOT 'manual' -- nobody checked it",
    CD.verificationOf({}), null);
  eq("and a value off the ladder is null rather than passed through",
    CD.verificationOf({ verification: "probably_fine" }), null);

  eq("the ladder's order matches the engine's", CD.confidenceRank("settled"), 3);
  eq("notified below settled", CD.confidenceRank("notified"), 2);
  eq("observed below notified", CD.confidenceRank("observed"), 1);
  eq("manual at the bottom", CD.confidenceRank("manual"), 0);
  eq("an unknown rung ranks below all of them, so no comparison against it\n" +
     "        is silently true", CD.confidenceRank("nonsense"), -1);

  const mix = CD.verificationMix([
    { best_confidence: "settled" }, { best_confidence: "settled" },
    { verification: "notified" }, { best_confidence: "observed" },
    { verification: "manual" }, {},
  ]);
  eq("settled counted", mix.settled, 2);
  eq("notified counted", mix.notified, 1);
  eq("observed counted", mix.observed, 1);
  eq("manual counted", mix.manual, 1);
  eq("and the row that claims nothing is counted separately", mix.unknown, 1);
}

// =====================================================================
console.log("\n-- sources --");
// =====================================================================
{
  eq("a comma string from the view becomes a list",
    CD.sourcesOf({ sources: "apple_pay,wise_email" }).join("|"), "apple_pay|wise_email");
  eq("an array passes through",
    CD.sourcesOf({ sources: ["statement"] }).join("|"), "statement");
  eq("a pre-engine row falls back to source_provider",
    CD.sourcesOf({ source_provider: "wise" }).join("|"), "wise");
  eq("a manual row has no sources at all, which is not an empty string",
    CD.sourcesOf({}).length, 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
