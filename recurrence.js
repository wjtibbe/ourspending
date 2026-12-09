// OurSpending — recurring payments and subscriptions.
//
// Pure and dependency-free (no React, no DOM, no network) so it can be loaded
// as a classic script by the browser and required directly by tests, the same
// way accounts.js, expense-display.js and control-dashboard.js are.
//
// ---------------------------------------------------------------------------
// THE ONE RULE THIS FILE EXISTS TO ENFORCE
// ---------------------------------------------------------------------------
//
// An EXPECTATION IS NOT AN EXPENSE. Netflix will probably charge €13.99 on the
// 4th; that is a forecast, not money that has left an account. It is never
// written to `expenses`, never carries an `amount_eur`, and never reaches a
// total.
//
// That is a structural guarantee, not a habit. The objects returned by
// `outlook()` deliberately do NOT have the shape of an expense row: no `id`,
// no `amount_eur`, no `spent_on`. Anything that sums expenses would read zero
// from them, and anything that tried to save one would fail. Double counting
// a subscription is therefore not something that has to be remembered — it is
// something the data shape does not permit.
//
// When the real charge arrives it is an ordinary imported expense like any
// other. Reconciling the two is done by DERIVING the match at read time from
// the expenses themselves. Nothing is written, so there is nothing to get out
// of step and nothing to count twice.
//
// ---------------------------------------------------------------------------
// WHAT IS DETECTED, AND WHAT IS DELIBERATELY NOT
// ---------------------------------------------------------------------------
//
// Detection is a suggestion about the past: "this has happened three times, a
// month apart, for the same amount". Only a rule a PERSON has confirmed
// produces expectations about the future, and only a confirmed rule can go
// missing. A guess that raises an alarm is worse than no guess at all.
(function () {
  // ---------------------------------------------------------------------
  // Dates. Plain YYYY-MM-DD strings throughout.
  // ---------------------------------------------------------------------
  //
  // Deliberately NOT Date arithmetic for the month cadences. "A month after
  // 31 January" is 28 February, not 2 March, and `setMonth` gives the second
  // answer. A subscription billed on the 31st would drift a day further into
  // the next month every cycle until it was being expected in the wrong month
  // entirely.

  function parts(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
    if (!m) return null;
    return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  }

  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }

  function toIso(y, m, d) {
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  /** Whole days from a to b. Negative when b is earlier. */
  function dayDiff(a, b) {
    const pa = parts(a), pb = parts(b);
    if (!pa || !pb) return null;
    const ta = Date.UTC(pa.y, pa.m - 1, pa.d);
    const tb = Date.UTC(pb.y, pb.m - 1, pb.d);
    return Math.round((tb - ta) / 86400000);
  }

  function addDays(iso, n) {
    const p = parts(iso);
    if (!p) return null;
    const t = Date.UTC(p.y, p.m - 1, p.d) + n * 86400000;
    const d = new Date(t);
    return toIso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  /** Whole months from a to b, ignoring the day. */
  function monthsBetween(a, b) {
    const pa = parts(a), pb = parts(b);
    if (!pa || !pb) return null;
    return (pb.y - pa.y) * 12 + (pb.m - pa.m);
  }

  /**
   * `n` months on from `iso`, keeping the anchor day and CLAMPING to the end
   * of the shorter month. A subscription billed on the 31st is billed on the
   * 28th in February and on the 31st again in March -- it does not become the
   * 28th forever, which is what keeping the clamped day would do.
   */
  function addMonths(iso, n, anchorDay) {
    const p = parts(iso);
    if (!p) return null;
    const want = anchorDay || p.d;
    let y = p.y;
    let m = p.m + n;
    y += Math.floor((m - 1) / 12);
    m = ((m - 1) % 12 + 12) % 12 + 1;
    return toIso(y, m, Math.min(want, daysInMonth(y, m)));
  }

  // ---------------------------------------------------------------------
  // Cadences
  // ---------------------------------------------------------------------
  //
  // `days` is only used for the two short cadences. The month-based ones are
  // counted in months, because 30 days is not a month and the difference
  // compounds.
  const CADENCES = {
    weekly: { months: 0, days: 7, minGap: 6, maxGap: 8, graceDays: 2 },
    fortnightly: { months: 0, days: 14, minGap: 13, maxGap: 15, graceDays: 3 },
    monthly: { months: 1, days: 0, graceDays: 5 },
    quarterly: { months: 3, days: 0, graceDays: 7 },
    yearly: { months: 12, days: 0, graceDays: 10 },
  };
  const CADENCE_NAMES = Object.keys(CADENCES);

  /** How far the billing day may wander and still be the same cadence. */
  const DAY_OF_MONTH_SLACK = 3;

  /**
   * Which cadence, if any, separates two dates.
   *
   * Returns null rather than a best guess. Two payments 20 days apart are not
   * "roughly monthly": calling them monthly would produce an expectation that
   * is wrong by a week and an alarm when it does not arrive.
   */
  function gapCadence(a, b) {
    const gap = dayDiff(a, b);
    if (gap == null || gap <= 0) return null;
    if (gap >= CADENCES.weekly.minGap && gap <= CADENCES.weekly.maxGap) return "weekly";
    if (gap >= CADENCES.fortnightly.minGap && gap <= CADENCES.fortnightly.maxGap) return "fortnightly";

    const months = monthsBetween(a, b);
    const pa = parts(a), pb = parts(b);
    if (!pa || !pb) return null;
    // Month-end billing: 31 Jan -> 28 Feb is the same billing day, clamped.
    const bothMonthEnd = pa.d === daysInMonth(pa.y, pa.m) && pb.d === daysInMonth(pb.y, pb.m);
    const sameDay = bothMonthEnd || Math.abs(pa.d - pb.d) <= DAY_OF_MONTH_SLACK;
    if (!sameDay) return null;
    if (months === 1) return "monthly";
    if (months === 3) return "quarterly";
    if (months === 12) return "yearly";
    return null;
  }

  /**
   * The date `n` cadence periods on from `iso`.
   *
   * `n` is the rule's `interval_count`: the cadence is the unit and this
   * multiplies it, so "every six weeks" and "every two years" need no new
   * vocabulary and no second piece of date arithmetic. It mirrors
   * `public.next_recurrence()`, and a test holds the two together.
   */
  function advance(iso, cadence, anchorDay, n) {
    const c = CADENCES[cadence];
    if (!c) return null;
    const count = Math.max(1, Math.floor(Number(n) || 1));
    return c.months ? addMonths(iso, c.months * count, anchorDay) : addDays(iso, c.days * count);
  }

  /** The `interval_count` of a rule, whatever shape it arrives in. */
  function intervalOf(rule) {
    const n = Number(rule && (rule.interval_count != null ? rule.interval_count : rule.intervalCount));
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  }

  /**
   * The first expected date strictly after `after`.
   *
   * Starts from the last real charge, or -- for a rule a person created
   * before its first charge ever arrived -- from `starts_on`. That is the
   * whole reason `starts_on` exists: no amount of history can anchor a
   * subscription that has not been charged yet.
   *
   * Bounded so a rule whose last payment was years ago cannot spin.
   */
  function nextExpectedOn(rule, after) {
    if (!rule || !rule.cadence || !CADENCES[rule.cadence]) return null;
    const anchor = rule.anchor_day || rule.anchorDay || null;
    const n = intervalOf(rule);
    const startsOn = rule.starts_on || rule.startsOn || null;
    let at = rule.last_seen_on || rule.lastSeenOn || null;

    if (!at) {
      if (!startsOn) return null;
      // The start date is itself the first expectation, not a date to count
      // from: a subscription starting on the 1st is expected on the 1st.
      if (!after || startsOn > after) return endsBefore(rule, startsOn) ? null : startsOn;
      at = startsOn;
    }
    for (let i = 0; i < 400; i++) {
      at = advance(at, rule.cadence, anchor, n);
      if (!at) return null;
      if (!after || at > after) return endsBefore(rule, at) ? null : at;
    }
    return at;
  }

  /**
   * Whether a date falls after the rule's own end.
   *
   * A twelve-month contract stops expecting when it is over, rather than
   * being reported missing every month for ever.
   */
  function endsBefore(rule, iso) {
    const endsOn = rule && (rule.ends_on || rule.endsOn);
    return !!(endsOn && iso && iso > endsOn);
  }

  // ---------------------------------------------------------------------
  // Which rows can even be part of a subscription
  // ---------------------------------------------------------------------
  //
  // Transfers are excluded, and this is the exclusion worth explaining. A
  // credit-card bill IS recurring, and it would be convenient to expect it.
  // But its amount is whatever happened to be spent on the card, so an
  // "expected amount" for it would be a number nobody can justify -- and a
  // fabricated figure on a forecast is exactly what the control centre was
  // built not to show. The bill is already visible as a transfer; what it
  // will be is a question only the card's own spending answers.
  //
  // Money coming back is excluded for the simpler reason that a recurring
  // refund is not a subscription.
  function isCandidateRow(e) {
    if (!e) return false;
    if (e.is_transfer === true) return false;
    const amount = Number(e.amount_orig);
    if (!Number.isFinite(amount) || amount <= 0) return false;
    if (!e.spent_on || !parts(e.spent_on)) return false;
    return true;
  }

  /**
   * The key two payments must share to be the same subscription.
   *
   * Merchant AND currency AND account. A €9.99 charge on the Wise card and a
   * €9.99 charge on the Amex are two subscriptions to the same service far
   * more often than they are one that moved, and merging them would make the
   * expected amount twice what either actually is.
   */
  /**
   * The merchant key.
   *
   * This is DELIBERATELY character-for-character the same as
   * `normalizeMerchant()` in `_shared/reconciliation.ts`, which is what the
   * engine already writes into `transaction_events.merchant_norm`. A second,
   * nearly-identical normaliser would mean the app held two different ideas
   * of "the same merchant" -- so a subscription could match an event the
   * engine thought was a different shop, or miss one it thought was the same.
   *
   * There are three copies (here, the engine's TypeScript, and
   * `public.normalize_merchant` in SQL) because three runtimes need it, and
   * `tests/recurrence-schema.test.js` runs all three over one corpus and
   * fails if any of them disagrees.
   */
  function normalizeMerchant(s) {
    if (s == null) return "";
    return String(s)
      // Strip diacritics: "Éxito" and "Exito" are one shop.
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      // A run of digits is a store or terminal number, not part of the name:
      // "NETFLIX 4471" and "NETFLIX 9982" are one merchant.
      .replace(/\b\d{2,}\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function groupKey(e) {
    return [
      normalizeMerchant(e.note),
      String(e.currency || "").toUpperCase(),
      e.account_id || "",
    ].join("|");
  }

  // ---------------------------------------------------------------------
  // Amount stability
  // ---------------------------------------------------------------------

  const DEFAULT_TOLERANCE_PCT = 5;

  function median(nums) {
    const s = nums.slice().sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function withinTolerance(a, b, pct) {
    if (!(a > 0) || !(b > 0)) return false;
    return Math.abs(a - b) <= Math.max(a, b) * (pct / 100);
  }

  /**
   * Whether a run of amounts looks like a subscription, and whether the price
   * changed along the way.
   *
   * Three outcomes, and the middle one is the point of the function:
   *
   *   stable         every charge within tolerance of the others.
   *   price_changed  an older run and a newer run, each stable in itself.
   *                  This is a real subscription whose price went up, and it
   *                  must be SURFACED -- a price rise that is absorbed
   *                  silently is the single most common way a subscription
   *                  costs more than anyone realises.
   *   unstable       neither. Weekly groceries at the same shop live here,
   *                  which is how they stay out of the subscription list.
   */
  function amountShape(amounts, tolerancePct) {
    const pct = tolerancePct == null ? DEFAULT_TOLERANCE_PCT : tolerancePct;
    if (!amounts.length) return { shape: "unstable", expected: null };

    const med = median(amounts);
    if (amounts.every((a) => withinTolerance(a, med, pct))) {
      return { shape: "stable", expected: med, previous: null, changedAt: null };
    }

    // One step, newest run last. Walk back from the end while the run holds.
    const last = amounts[amounts.length - 1];
    let i = amounts.length - 1;
    while (i >= 0 && withinTolerance(amounts[i], last, pct)) i--;
    const older = amounts.slice(0, i + 1);
    const newer = amounts.slice(i + 1);
    if (older.length >= 1 && newer.length >= 1) {
      const olderMed = median(older);
      if (older.every((a) => withinTolerance(a, olderMed, pct))) {
        return {
          shape: "price_changed",
          expected: median(newer),
          previous: olderMed,
          changedAt: amounts.length - newer.length,
        };
      }
    }
    return { shape: "unstable", expected: null };
  }

  // ---------------------------------------------------------------------
  // Detection
  // ---------------------------------------------------------------------

  const MIN_OCCURRENCES = 3;

  /**
   * Recurring patterns in a household's own history.
   *
   * These are SUGGESTIONS about the past. Nothing here expects a future
   * payment or raises an alarm; only a rule a person has confirmed does that.
   *
   * `known` is the merchant keys that already have a rule -- confirmed or
   * dismissed. A dismissed suggestion must stay dismissed, or the screen asks
   * the same question every month.
   */
  function detectRules(expenses, opts) {
    const o = opts || {};
    const minOccurrences = o.minOccurrences || MIN_OCCURRENCES;
    const tolerancePct = o.tolerancePct == null ? DEFAULT_TOLERANCE_PCT : o.tolerancePct;
    const known = new Set(o.known || []);

    const groups = {};
    (expenses || []).filter(isCandidateRow).forEach((e) => {
      const key = groupKey(e);
      // A charge with no description at all cannot be told from another one.
      if (!key.split("|")[0]) return;
      (groups[key] = groups[key] || []).push(e);
    });

    const out = [];
    Object.keys(groups).forEach((key) => {
      if (known.has(key)) return;
      const rows = groups[key].slice().sort((a, b) => String(a.spent_on).localeCompare(String(b.spent_on)));
      // Two charges on the same day are one purchase recorded twice or two
      // genuinely separate buys; neither is evidence of a cadence.
      const dates = [];
      const kept = [];
      rows.forEach((r) => {
        if (dates[dates.length - 1] === r.spent_on) return;
        dates.push(r.spent_on);
        kept.push(r);
      });
      if (kept.length < minOccurrences) return;

      // Every gap must be the SAME cadence. One irregular gap is enough to
      // disqualify: a pattern with an exception is not a pattern you can
      // raise an alarm from.
      let cadence = null;
      for (let i = 1; i < dates.length; i++) {
        const c = gapCadence(dates[i - 1], dates[i]);
        if (!c) return;
        if (cadence === null) cadence = c;
        else if (cadence !== c) return;
      }
      if (!cadence) return;

      const amounts = kept.map((r) => Number(r.amount_orig));
      const shape = amountShape(amounts, tolerancePct);
      if (shape.shape === "unstable") return;

      const lastRow = kept[kept.length - 1];
      const lastParts = parts(lastRow.spent_on);
      out.push({
        key,
        label: lastRow.note || "",
        merchant_norm: key.split("|")[0],
        currency: String(lastRow.currency || "").toUpperCase(),
        account_id: lastRow.account_id || null,
        card_id: lastRow.card_id || null,
        cadence,
        // The billing day. Taken from the LAST occurrence and from the whole
        // run's month-end behaviour, so a subscription billed on the 31st is
        // anchored to 31 and not to whichever shorter month it last landed in.
        anchor_day: kept.every((r) => {
          const p = parts(r.spent_on);
          return p && p.d === daysInMonth(p.y, p.m);
        }) ? 31 : lastParts.d,
        expected_amount: shape.expected,
        previous_amount: shape.previous || null,
        price_changed: shape.shape === "price_changed",
        occurrences: kept.length,
        first_seen_on: dates[0],
        last_seen_on: dates[dates.length - 1],
        expense_ids: kept.map((r) => r.id),
        tolerance_pct: tolerancePct,
      });
    });

    // Most recent first: a subscription that charged yesterday is the one a
    // person recognises, and recognising it is the whole decision.
    return out.sort((a, b) => String(b.last_seen_on).localeCompare(String(a.last_seen_on)));
  }

  // ---------------------------------------------------------------------
  // Matching a confirmed rule against what actually happened
  // ---------------------------------------------------------------------

  /** The real payments that belong to a rule, oldest first. */
  function occurrencesFor(rule, expenses) {
    if (!rule) return [];
    const key = [
      rule.merchant_norm || "",
      String(rule.currency || "").toUpperCase(),
      rule.account_id || "",
    ].join("|");
    return (expenses || [])
      .filter(isCandidateRow)
      .filter((e) => groupKey(e) === key)
      .sort((a, b) => String(a.spent_on).localeCompare(String(b.spent_on)));
  }

  /**
   * How many cadence periods of silence before a rule is treated as finished
   * rather than as a problem.
   *
   * Three, which is deliberately generous at both ends. A subscription that
   * misses one or two charges is the case a person most wants to hear about
   * -- an expired card, a failed payment, a price dispute -- so calling it
   * "probably cancelled" that early would hide the only moment the warning
   * was useful. After three it almost certainly is cancelled, and continuing
   * to flag it forever is how a list of real problems becomes a list nobody
   * reads.
   */
  const PERIODS_BEFORE_ENDED = 3;

  /**
   * How soon a charge has to be before it is worth a line on screen.
   * Fourteen days: a yearly renewal shown as "due" eleven months out would
   * bury the ones that are actually about to happen.
   */
  const DUE_HORIZON_DAYS = 14;

  /**
   * What a confirmed rule says about right now.
   *
   *   arrived        the current period's charge is in the ledger.
   *   due            expected soon, nothing yet. Not a problem.
   *   late           the expected day has passed, within the grace period.
   *   missed         past grace. Worth a person's attention.
   *   ended          silent for two whole periods. Probably cancelled.
   *   price_changed  it arrived, for a different amount than expected.
   *
   * Nothing here writes, creates or cancels anything.
   */
  function ruleStatus(rule, expenses, today) {
    const now = today || null;
    const occ = occurrencesFor(rule, expenses);
    const lastRow = occ.length ? occ[occ.length - 1] : null;
    const lastSeenOn = lastRow ? lastRow.spent_on : (rule.last_seen_on || null);
    const expected = Number(rule.expected_amount);
    const pct = rule.tolerance_pct == null ? DEFAULT_TOLERANCE_PCT : Number(rule.tolerance_pct);
    const cad = CADENCES[rule.cadence] || CADENCES.monthly;

    const base = {
      ruleId: rule.id || null,
      label: rule.label || rule.merchant_norm || "",
      cadence: rule.cadence,
      currency: rule.currency,
      expectedAmount: Number.isFinite(expected) ? expected : null,
      lastSeenOn,
      lastAmount: lastRow ? Number(lastRow.amount_orig) : null,
      occurrences: occ.length,
      nextExpectedOn: null,
      daysLate: null,
      priceChanged: false,
      previousAmount: null,
      state: "unknown",
    };

    const startsOn = rule.starts_on || rule.startsOn || null;
    if (!lastSeenOn && !startsOn) {
      // A confirmed rule with nothing behind it and no start date. Says so
      // rather than pretending to know when the next charge is.
      base.state = "no_history";
      return base;
    }

    const next = nextExpectedOn({ ...rule, last_seen_on: lastSeenOn }, null);
    base.nextExpectedOn = next;

    // A price change is a fact about the charge that DID arrive, so it is
    // reported alongside whatever the timing says rather than instead of it.
    //
    // Only for a FIXED amount. On a variable rule -- an energy bill, a usage
    // charge -- a different figure every month is the amount, not a price
    // rise, and calling it one would turn the attention list into noise.
    // The timing is still watched: a variable bill that never arrives is
    // every bit as wrong as a fixed one that never arrives.
    const variable = (rule.amount_mode || rule.amountMode) === "variable";
    base.amountMode = variable ? "variable" : "fixed";
    if (!variable && base.lastAmount != null && Number.isFinite(expected)
        && !withinTolerance(base.lastAmount, expected, pct)) {
      base.priceChanged = true;
      base.previousAmount = expected;
    }

    // A paused rule is a deliberate choice, not a fault. It keeps its dates
    // so the screen can say when it resumes, and raises nothing meanwhile.
    if (rule.status === "paused") {
      base.state = "paused";
      return base;
    }

    if (!now) return base;

    // Past its own end date: finished on purpose, and silent.
    const endsOn = rule.ends_on || rule.endsOn || null;
    if (endsOn && now > endsOn) {
      base.state = "ended";
      return base;
    }

    if (!lastSeenOn) {
      // Created before its first charge. There is a date to expect but no
      // history to judge it against, so the timing states below apply and
      // nothing pretends a charge has already arrived.
      const until = next ? dayDiff(next, now) : null;
      base.state = until == null ? "unknown"
        : until < 0 ? (-until <= DUE_HORIZON_DAYS ? "due" : "scheduled")
        : until <= cad.graceDays ? "late" : "missed";
      base.daysLate = until != null && until > 0 ? until : null;
      return base;
    }

    const sinceLast = dayDiff(lastSeenOn, now);
    const overdueBy = next ? dayDiff(next, now) : null;

    // Three whole periods of silence: treat as finished, not as broken.
    const endedAfter = (() => {
      let at = lastSeenOn;
      const n = intervalOf(rule);
      for (let i = 0; i < PERIODS_BEFORE_ENDED; i++) {
        at = advance(at, rule.cadence, rule.anchor_day, n);
      }
      return at;
    })();
    if (endedAfter && now > addDays(endedAfter, cad.graceDays)) {
      base.state = "ended";
      base.daysLate = overdueBy;
      return base;
    }

    if (overdueBy == null) {
      base.state = "unknown";
    } else if (overdueBy < 0) {
      // The next charge is still ahead. `due` and `arrived` are the same
      // fact seen from different distances: this period's charge is in the
      // ledger either way, and the only question is whether the next one is
      // close enough to be worth a line on screen. Showing a yearly renewal
      // as "due" eleven months out would bury the ones that are actually
      // about to happen.
      base.state = -overdueBy <= DUE_HORIZON_DAYS ? "due" : "arrived";
    } else if (overdueBy <= cad.graceDays) {
      base.state = "late";
      base.daysLate = overdueBy;
    } else {
      base.state = "missed";
      base.daysLate = overdueBy;
    }
    return base;
  }

  /**
   * The upcoming expected payments, for a forecast panel.
   *
   * THESE ARE NOT EXPENSES. The objects have no `id`, no `amount_eur` and no
   * `spent_on`, deliberately: anything that totals expenses reads nothing
   * from them, and anything that tried to save one would fail. A subscription
   * cannot be double counted by a forecast that cannot be mistaken for a
   * ledger row.
   */
  function outlook(rules, expenses, today, horizonDays) {
    const horizon = horizonDays == null ? 45 : horizonDays;
    const until = today ? addDays(today, horizon) : null;
    const out = [];
    (rules || []).forEach((rule) => {
      // Only a rule that is actually running forecasts anything. A paused
      // one is a deliberate silence; a dismissed, ended or archived one is
      // over. None of them should put a date on a screen.
      if (!rule || !isRunning(rule)) return;
      const st = ruleStatus(rule, expenses, today);
      if (st.state === "ended" || st.state === "no_history" || st.state === "paused") return;
      if (!st.nextExpectedOn) return;
      if (until && st.nextExpectedOn > until && st.state !== "missed" && st.state !== "late") return;
      out.push({
        ruleId: st.ruleId,
        label: st.label,
        // `expectedOn` and `expectedAmount`, never `spent_on` and
        // `amount_eur`. The names are the guarantee.
        expectedOn: st.nextExpectedOn,
        expectedAmount: st.expectedAmount,
        currency: st.currency,
        cadence: st.cadence,
        state: st.state,
        daysLate: st.daysLate,
        priceChanged: st.priceChanged,
        previousAmount: st.previousAmount,
        lastSeenOn: st.lastSeenOn,
      });
    });
    return out.sort((a, b) => String(a.expectedOn).localeCompare(String(b.expectedOn)));
  }

  /** What the control centre shows as a count: only what wants a person. */
  function needsAttention(rules, expenses, today) {
    return (rules || [])
      .filter(isRunning)
      .map((r) => ruleStatus(r, expenses, today))
      .filter((s) => s.state === "missed" || s.priceChanged);
  }

  // ---------------------------------------------------------------------
  // Expected monthly spending
  // ---------------------------------------------------------------------
  //
  // Still a forecast, and still not an expense: the figure below is NOT the
  // sum of anything in the ledger and must never be shown as though it were.
  // It answers "what do the subscriptions cost per month", which is the one
  // number a person actually wants from this screen.
  //
  // Every cadence is normalised to a month using the YEAR, not the month: a
  // weekly charge is 52/12 a month, not 4. Four weeks a month undercounts by
  // most of a payment a year, which on a €40 weekly box is €160 nobody
  // budgeted for.
  const PER_YEAR = {
    weekly: 52,
    fortnightly: 26,
    monthly: 12,
    quarterly: 4,
    yearly: 1,
  };

  /** A rule's expected cost per month, in its own currency. */
  function monthlyAmount(rule) {
    const per = PER_YEAR[rule && rule.cadence];
    const amount = Number(rule && rule.expected_amount);
    if (!per || !Number.isFinite(amount)) return null;
    return amount * per / 12 / intervalOf(rule);
  }

  /** Whether a rule is currently expecting anything at all. */
  function isRunning(rule) {
    return !!rule && rule.status === "active";
  }

  /**
   * Expected monthly spending, grouped by currency.
   *
   * Grouped rather than converted, because converting a future amount at
   * today's rate would state a figure the household has never been charged
   * and will not be. The screen shows "€31.98 + $9.99 a month", which is
   * what is actually known.
   *
   * Variable-amount rules are counted but reported separately, since their
   * figure is an average of the past rather than a price.
   */
  function monthlyOutlook(rules, today) {
    const byCurrency = {};
    let variableCount = 0;
    let counted = 0;
    (rules || []).filter(isRunning).forEach((rule) => {
      // A rule whose end date has passed costs nothing from here on.
      const endsOn = rule.ends_on || rule.endsOn || null;
      if (today && endsOn && today > endsOn) return;
      const m = monthlyAmount(rule);
      if (m == null) return;
      const cur = String(rule.currency || "").toUpperCase() || "?";
      const bucket = byCurrency[cur] || (byCurrency[cur] = { currency: cur, total: 0, count: 0, variable: 0 });
      bucket.total += m;
      bucket.count += 1;
      counted += 1;
      if ((rule.amount_mode || rule.amountMode) === "variable") {
        bucket.variable += 1;
        variableCount += 1;
      }
    });
    return {
      byCurrency: Object.keys(byCurrency).sort().map((k) => byCurrency[k]),
      ruleCount: counted,
      variableCount,
    };
  }

  const api = {
    PER_YEAR,
    isRunning,
    intervalOf,
    endsBefore,
    monthlyAmount,
    monthlyOutlook,
    CADENCES,
    CADENCE_NAMES,
    MIN_OCCURRENCES,
    DEFAULT_TOLERANCE_PCT,
    PERIODS_BEFORE_ENDED,
    DUE_HORIZON_DAYS,
    dayDiff,
    addDays,
    addMonths,
    monthsBetween,
    daysInMonth,
    gapCadence,
    advance,
    nextExpectedOn,
    normalizeMerchant,
    groupKey,
    isCandidateRow,
    amountShape,
    detectRules,
    occurrencesFor,
    ruleStatus,
    outlook,
    needsAttention,
  };
  if (typeof window !== "undefined") window.Recurrence = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
