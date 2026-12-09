// OurSpending — the control centre's logic.
//
// Pure and dependency-free (no React, no DOM, no network) so it can be loaded
// as a classic script by the browser and required directly by tests, the same
// way expense-display.js, accounts.js and sync-health.js are.
//
// Everything here decides only what to SHOW. Nothing syncs, writes or
// reconciles: a wrong answer here can mislead, but cannot touch a transaction.
//
// TWO RULES, and they are the reason this file exists at all rather than the
// screens working it out inline.
//
//   1. NOTHING IS INVENTED. Every state below is reached from a recorded
//      fact. Where a fact is missing the state says so -- `not_configured`,
//      `never_used`, `unknown` -- and never falls back to the reassuring
//      answer. A dashboard that shows green because it has no data is worse
//      than no dashboard: it is a reason not to look.
//
//   2. ONE LADDER PER QUESTION. Gmail's health ladder already exists in
//      sync-health.js and Apple Pay's already exists in the SQL view
//      `apple_pay_health`, both tested. This file does NOT re-derive either.
//      It delegates, and maps the answers onto one vocabulary so a single
//      list can show all three integrations. The only ladder defined here is
//      the statement one, because nothing else defines it.
(function () {
  const SyncHealth = (typeof window !== "undefined" && window.SyncHealth)
    || (typeof require === "function" ? require("./sync-health.js") : null);

  // ---------------------------------------------------------------------
  // The shared vocabulary
  // ---------------------------------------------------------------------
  //
  // Severity, not colour: the screen picks colours, and a test can assert an
  // ordering. 0 nothing to do, 1 worth a look, 2 broken until someone acts.
  //
  //   not_configured  never set up. Not a fault.
  //   disabled        set up and deliberately switched off. Not a fault.
  //   never_used      set up, and has never once succeeded. The state that
  //                   matters most: an unfinished Shortcut looks exactly
  //                   like a healthy one unless this is said out loud.
  //   healthy         succeeded inside its window.
  //   stale           no success inside its window, and nothing errored.
  //   failing         the last attempt recorded an error.
  //   reconnect       the authorisation is gone. Waiting does not fix it.
  //   unknown         the facts do not support any of the above. Listed as a
  //                   state of its own rather than folded into `healthy`,
  //                   because "we cannot tell" is worth a look and "fine" is
  //                   not.
  const SEVERITY = {
    not_configured: 0,
    disabled: 0,
    healthy: 0,
    never_used: 1,
    stale: 1,
    unknown: 1,
    failing: 2,
    reconnect: 2,
  };

  /** Every state this module can return, worst first. */
  const STATES = Object.keys(SEVERITY).sort((a, b) => SEVERITY[b] - SEVERITY[a]);

  function severityOf(state) {
    return Object.prototype.hasOwnProperty.call(SEVERITY, state) ? SEVERITY[state] : 1;
  }

  // ---------------------------------------------------------------------
  // Email import
  // ---------------------------------------------------------------------
  //
  // sync-health.js owns the thresholds. This only renames its states into the
  // shared vocabulary; `delayed` and `awaiting` are the same ideas as `stale`
  // and `never_used`, and giving them one name each is what lets the three
  // integrations appear in a single list.
  const EMAIL_STATE_MAP = {
    none: "not_configured",
    disabled: "disabled",
    reconnect: "reconnect",
    failed: "failing",
    delayed: "stale",
    awaiting: "never_used",
    healthy: "healthy",
  };

  function emailStatus(conn, now) {
    if (!SyncHealth) {
      // Refusing rather than guessing. A missing module is a deployment
      // fault, and reporting "healthy" because the checker is absent is the
      // exact failure this file is written to avoid.
      return status("email", "unknown", { reason: "sync_health_unavailable" });
    }
    const h = SyncHealth.syncHealth(conn || null, now instanceof Date ? now : new Date());
    const state = EMAIL_STATE_MAP[h.state] || "unknown";
    return status("email", state, {
      lastSuccessAt: h.lastSuccessAt,
      nextExpectedAt: h.nextExpectedAt,
      reason: h.reason,
      detail: conn && conn.account_email ? conn.account_email : null,
      hoursSinceSuccess: h.hoursSinceSuccess,
    });
  }

  // ---------------------------------------------------------------------
  // Apple Pay
  // ---------------------------------------------------------------------
  //
  // The ladder is the SQL view `apple_pay_health`, which the setup screen
  // already reads. Re-deriving it here from `last_event_at` and
  // `failure_count` would give the app two answers for one question, and they
  // would disagree the first time a threshold moved. So this maps the view's
  // own `state`, and `quiet` -- used nowhere else -- becomes `stale`.
  const APPLE_STATE_MAP = {
    disabled: "disabled",
    never_used: "never_used",
    failing: "failing",
    quiet: "stale",
    healthy: "healthy",
  };

  function applePayStatus(health) {
    if (!health) return status("apple_pay", "not_configured", {});
    const state = APPLE_STATE_MAP[health.state] || "unknown";
    return status("apple_pay", state, {
      lastSuccessAt: health.last_event_at || null,
      reason: health.last_error || null,
      // The device label is something a person typed. The token hint, the
      // digest and anything else credential-shaped is deliberately not
      // carried through: this object is what reaches the screen.
      detail: health.device_label || null,
      eventsTotal: health.events_total == null ? null : Number(health.events_total),
      eventsInReview: health.events_in_review == null ? null : Number(health.events_in_review),
    });
  }

  // ---------------------------------------------------------------------
  // Statement import
  // ---------------------------------------------------------------------
  //
  // The one ladder defined here, because statements have no connection to be
  // healthy or unhealthy -- importing one is something a person does.
  //
  // There is therefore no "late". What there is, is a household that has not
  // uploaded anything for longer than a statement cycle, which is how a month
  // of spending goes unchecked. 45 days: a monthly statement has then
  // certainly been issued and certainly not been imported. Deliberately
  // generous -- the brief asks for coverage gaps to be visible, not for a
  // warning to appear a day after a cycle closes.
  const STATEMENT_STALE_DAYS = 45;

  function daysBetween(iso, now) {
    if (!iso) return null;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return null;
    return (now.getTime() - t) / 86400000;
  }

  /**
   * @param {Array} coverage rows from the `statement_coverage` view
   * @param {Date}  now
   */
  function statementStatus(coverage, now) {
    const at = now instanceof Date ? now : new Date();
    const rows = Array.isArray(coverage) ? coverage : [];
    if (!rows.length) return status("statement", "not_configured", {});

    let newest = null;
    rows.forEach(function (r) {
      const t = Date.parse(r.last_imported_at || "");
      if (Number.isFinite(t) && (newest === null || t > newest)) newest = t;
    });
    if (newest === null) {
      // Coverage rows exist but none carries a usable timestamp. Something is
      // wrong with the data, and saying so beats picking a state.
      return status("statement", "unknown", { reason: "no_import_timestamp" });
    }

    const lastSuccessAt = new Date(newest).toISOString();
    const age = daysBetween(lastSuccessAt, at);
    return status("statement", age > STATEMENT_STALE_DAYS ? "stale" : "healthy", {
      lastSuccessAt,
      daysSinceImport: age,
      accountsCovered: rows.length,
    });
  }

  function status(integration, state, extra) {
    return Object.assign({
      integration,
      state,
      severity: severityOf(state),
      lastSuccessAt: null,
      reason: null,
      detail: null,
    }, extra || {}, { integration, state, severity: severityOf(state) });
  }

  /**
   * The list the control centre renders, worst first so a problem is never
   * below the fold on a phone.
   *
   * Ties keep a fixed order rather than whatever the inputs happened to be
   * in, so the list does not reshuffle itself between renders.
   */
  const ORDER = { email: 0, apple_pay: 1, statement: 2 };

  function integrationRows(input, now) {
    const at = now instanceof Date ? now : new Date();
    const src = input || {};
    const rows = [
      emailStatus(src.emailConnection || null, at),
      applePayStatus(src.applePayHealth || null),
      statementStatus(src.statementCoverage || [], at),
    ];
    return rows.sort(function (a, b) {
      if (b.severity !== a.severity) return b.severity - a.severity;
      return ORDER[a.integration] - ORDER[b.integration];
    });
  }

  // ---------------------------------------------------------------------
  // Statement coverage per account
  // ---------------------------------------------------------------------
  //
  // Accounts are the spine, not the coverage rows: an account with no
  // statement ever imported is the single most useful line on this screen,
  // and joining the other way round would leave it out entirely.
  //
  // Cash accounts are excluded. No institution issues a statement for the
  // notes in someone's pocket, so listing one as "never imported" would be a
  // permanent warning that no action can clear.
  const NO_STATEMENT_KINDS = new Set(["cash"]);

  function coverageByAccount(accounts, coverage, gaps, now) {
    const at = now instanceof Date ? now : new Date();
    const cov = {};
    (coverage || []).forEach(function (r) { cov[r.account_id] = r; });
    const gapsBy = {};
    (gaps || []).forEach(function (g) {
      (gapsBy[g.account_id] = gapsBy[g.account_id] || []).push(g);
    });

    return (accounts || [])
      .filter(function (a) { return a && a.active !== false && !NO_STATEMENT_KINDS.has(a.kind); })
      .map(function (a) {
        const c = cov[a.id] || null;
        const accountGaps = (gapsBy[a.id] || []).slice().sort(function (x, y) {
          return String(x.gap_start).localeCompare(String(y.gap_start));
        });
        if (!c) {
          return {
            accountId: a.id,
            label: a.label,
            kind: a.kind,
            currency: a.currency,
            state: "never_imported",
            importCount: 0,
            coveredFrom: null,
            coveredTo: null,
            lastPeriodStart: null,
            lastPeriodEnd: null,
            lastImportedAt: null,
            lastFormat: null,
            periodStated: false,
            daysSinceImport: null,
            gaps: accountGaps,
          };
        }
        const age = daysBetween(c.last_imported_at, at);
        return {
          accountId: a.id,
          label: a.label,
          kind: a.kind,
          currency: a.currency,
          // `gaps` is a stronger signal than age: a household that imports
          // every month but skipped March has a hole that getting another
          // statement tomorrow will not fill.
          state: accountGaps.length ? "has_gaps"
            : (age !== null && age > STATEMENT_STALE_DAYS ? "stale" : "covered"),
          importCount: Number(c.import_count || 0),
          coveredFrom: c.covered_from || null,
          coveredTo: c.covered_to || null,
          lastPeriodStart: c.last_period_start || null,
          lastPeriodEnd: c.last_period_end || null,
          lastImportedAt: c.last_imported_at || null,
          lastFormat: c.last_format || null,
          // A CSV cannot say "and there was nothing else that week", so
          // coverage inferred from its rows is a weaker claim than a period
          // the file stated. The screen says which, rather than presenting
          // the two as the same thing.
          periodStated: c.any_period_stated === true,
          daysSinceImport: age,
          gaps: accountGaps,
        };
      });
  }

  // ---------------------------------------------------------------------
  // What a row of money IS
  // ---------------------------------------------------------------------
  //
  // Five classes, because adding them together is wrong in five different
  // ways. The brief asks for spending, refunds, cashback, fees and internal
  // transfers to be told apart, and this is the one place that decides.
  //
  // `credit` is the honest sixth: a negative amount whose event kind is not
  // recorded. Money came back, and nothing says whether it was a refund for
  // a purchase or cashback. Calling it either would be a guess, and a guess
  // here would move a number on a dashboard.
  const MOVEMENT = ["spend", "refund", "cashback", "fee", "transfer", "credit"];

  /** The event kinds that reduce spending rather than adding to it. */
  const REDUCING_KINDS = new Set(["refund", "cashback"]);

  function eventKindsOf(row) {
    if (!row) return [];
    if (Array.isArray(row.event_kinds)) return row.event_kinds.filter(Boolean);
    if (typeof row.event_kinds === "string" && row.event_kinds) {
      return row.event_kinds.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    }
    if (typeof row.eventKind === "string" && row.eventKind) return [row.eventKind];
    return [];
  }

  /**
   * @param {object} row an expense row, optionally carrying `event_kinds`
   *   from `recent_imported_transactions`.
   * @returns {"spend"|"refund"|"cashback"|"fee"|"transfer"|"credit"}
   */
  function movementOf(row) {
    if (!row) return "spend";

    // is_transfer wins over everything. It is the column the ledger uses to
    // keep a card bill out of a total, and a card bill that also carried a
    // fee kind must still not be counted as spending.
    if (row.is_transfer === true) return "transfer";

    const kinds = eventKindsOf(row);
    if (kinds.indexOf("fee") !== -1) return "fee";
    if (kinds.indexOf("cashback") !== -1) return "cashback";
    if (kinds.indexOf("refund") !== -1) return "refund";
    if (kinds.indexOf("atm_withdrawal") !== -1 || kinds.indexOf("card_repayment") !== -1
        || kinds.indexOf("transfer") !== -1) {
      // Reached only for a row whose event says "transfer" while the ledger
      // row says otherwise. The event is the better-informed of the two.
      return "transfer";
    }

    const eur = Number(row.amount_eur);
    if (Number.isFinite(eur) && eur < 0) return "credit";
    return "spend";
  }

  /** Whether a class belongs in "what the household spent". */
  function countsTowardsSpending(movement) {
    return movement !== "transfer";
  }

  // ---------------------------------------------------------------------
  // Breakdowns
  // ---------------------------------------------------------------------

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function addTo(map, key, row, movement) {
    const k = key === null || key === undefined ? "__unknown__" : String(key);
    const bucket = map[k] || (map[k] = { key: k, net: 0, count: 0, byMovement: {} });
    const eur = num(row.amount_eur);
    bucket.byMovement[movement] = num(bucket.byMovement[movement]) + eur;
    bucket.count += 1;
    if (countsTowardsSpending(movement)) bucket.net += eur;
    return bucket;
  }

  function sortedBuckets(map) {
    return Object.keys(map).map(function (k) { return map[k]; })
      .sort(function (a, b) {
        if (b.net !== a.net) return b.net - a.net;
        return String(a.key).localeCompare(String(b.key));
      });
  }

  /**
   * Everything the breakdown panel shows, from one pass over the rows.
   *
   * All sums are in EUR, because amount_eur is the one figure every row
   * carries and the only one that can be added across currencies without
   * re-deriving a past amount from today's rate. The currencies actually
   * present are reported alongside, so the screen can say a total spans more
   * than one rather than implying everything was paid in euros.
   *
   * `payment method` is the CARD where a source named one, and otherwise the
   * account's own kind. Two debit cards on one account are two payment
   * methods and one account; that distinction is the whole reason cards have
   * owners.
   */
  function breakdown(rows, opts) {
    const o = opts || {};
    const list = Array.isArray(rows) ? rows : [];

    const totals = {};
    MOVEMENT.forEach(function (m) { totals[m] = 0; });
    let net = 0;
    const byMember = {};
    const byAccount = {};
    const byMethod = {};
    const byCategory = {};
    const currencies = {};
    let unknownAccount = 0;
    let unknownCard = 0;

    list.forEach(function (row) {
      const movement = movementOf(row);
      const eur = num(row.amount_eur);
      totals[movement] = num(totals[movement]) + eur;
      if (countsTowardsSpending(movement)) net += eur;

      if (row.currency) currencies[row.currency] = num(currencies[row.currency]) + 1;

      // Member: whoever the money actually left. A shared expense is
      // attributed to its payer, which is the same rule the Overview's
      // "paid by" uses -- two screens disagreeing about who paid is how
      // someone stops trusting both.
      const slot = row.kind === "p0" ? 0 : row.kind === "p1" ? 1
        : (row.payer === 0 || row.payer === 1 ? row.payer : null);
      const mb = addTo(byMember, slot, row, movement);
      mb.slot = slot;
      mb.shared = num(mb.shared) + (row.kind === "shared" && countsTowardsSpending(movement) ? eur : 0);
      mb.private = num(mb.private) + (row.kind !== "shared" && countsTowardsSpending(movement) ? eur : 0);

      const acc = addTo(byAccount, row.account_id, row, movement);
      acc.accountId = row.account_id || null;

      const methodKey = row.card_id ? "card:" + row.card_id
        : row.account_id ? "account:" + row.account_id : null;
      const mth = addTo(byMethod, methodKey, row, movement);
      mth.cardId = row.card_id || null;
      mth.accountId = row.account_id || null;

      // Counted only for rows that are spending. A card repayment has no
      // card by its nature -- it is the bill, not a purchase -- and counting
      // it as "we do not know which card" would overstate how incomplete
      // the breakdown is and send someone looking for a cause that is not
      // there.
      if (countsTowardsSpending(movement)) {
        if (!row.account_id) unknownAccount += 1;
        if (!row.card_id) unknownCard += 1;
      }

      const cat = addTo(byCategory, row.category, row, movement);
      cat.category = row.category || null;
    });

    return {
      totals,
      net,
      rowCount: list.length,
      currencies: Object.keys(currencies).sort(),
      byMember: sortedBuckets(byMember),
      byAccount: sortedBuckets(byAccount),
      byMethod: sortedBuckets(byMethod),
      byCategory: sortedBuckets(byCategory),
      // Counts, not a silence. "41 of 120 rows do not say which card" is a
      // fact about the data; a breakdown that omits them and presents the
      // rest as the whole is not.
      unknownAccount,
      unknownCard,
      members: o.members || null,
    };
  }

  // ---------------------------------------------------------------------
  // Verification
  // ---------------------------------------------------------------------
  //
  // The four rungs, in the engine's own order. `null` for a row that says
  // nothing -- which is not the same as `manual`, and conflating them would
  // claim a person checked something nobody has looked at.
  const CONFIDENCE_RANK = { settled: 3, notified: 2, observed: 1, manual: 0 };

  function verificationOf(row) {
    if (!row) return null;
    const v = row.best_confidence || row.verification || row.confidence || null;
    if (!v) return null;
    return Object.prototype.hasOwnProperty.call(CONFIDENCE_RANK, v) ? v : null;
  }

  function confidenceRank(v) {
    return Object.prototype.hasOwnProperty.call(CONFIDENCE_RANK, v) ? CONFIDENCE_RANK[v] : -1;
  }

  /** Counts per rung, plus the rows that claim nothing. */
  function verificationMix(rows) {
    const out = { settled: 0, notified: 0, observed: 0, manual: 0, unknown: 0 };
    (rows || []).forEach(function (r) {
      const v = verificationOf(r);
      if (v) out[v] += 1; else out.unknown += 1;
    });
    return out;
  }

  /** Every source that observed a row, as a list. */
  function sourcesOf(row) {
    if (!row) return [];
    if (Array.isArray(row.sources)) return row.sources.filter(Boolean);
    if (typeof row.sources === "string" && row.sources) {
      return row.sources.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    }
    if (typeof row.source_provider === "string" && row.source_provider) return [row.source_provider];
    return [];
  }

  const api = {
    SEVERITY,
    STATES,
    STATEMENT_STALE_DAYS,
    MOVEMENT,
    REDUCING_KINDS,
    severityOf,
    emailStatus,
    applePayStatus,
    statementStatus,
    integrationRows,
    coverageByAccount,
    movementOf,
    countsTowardsSpending,
    breakdown,
    verificationOf,
    verificationMix,
    confidenceRank,
    sourcesOf,
  };
  if (typeof window !== "undefined") window.ControlDashboard = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
