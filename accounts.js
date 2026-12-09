// Accounts, cards and currency formatting — the pure half.
//
// Loaded as a classic script by index.html (window.Accounts) and `require`d
// by tests/accounts.test.js. Same arrangement as sync-health.js and
// expense-display.js: no React, no DOM, no network, so the rules can be
// asserted directly instead of through a browser.
//
// Two jobs:
//
//   1. Validation and shaping for the Settings -> Accounts screen, so the
//      React component is rendering and the decisions live here.
//   2. Currency formatting and conversion driven by the `currencies`
//      REGISTRY rather than by hard-coded lists. app.js has had
//      CURRENCIES = ["EUR","USD","COP"], a SYMBOL map, a perEur() that
//      branches on three codes and a ceilCur() that special-cases COP. Four
//      places to edit for one new currency. Everything here reads the
//      registry, so adding KES stays what Phase 1 promised: one row.

(function () {
  "use strict";

  var ACCOUNT_KINDS = ["payment", "credit_card", "ewallet", "cash"];
  var CARD_KINDS = ["debit", "credit", "virtual"];

  // --- currency, registry-driven -----------------------------------------

  /** The registry row for a code, or null. Accepts the array the app loads. */
  function currencyOf(code, registry) {
    if (!code || !Array.isArray(registry)) return null;
    var up = String(code).toUpperCase();
    for (var i = 0; i < registry.length; i++) {
      if (registry[i] && String(registry[i].code).toUpperCase() === up) return registry[i];
    }
    return null;
  }

  /**
   * How many of `code` one euro buys, from the household's stored rates.
   * Returns null when the rate is unknown -- deliberately NOT 1, because
   * silently treating an unknown currency as par would misstate a total
   * rather than reveal that a rate is missing.
   */
  function perEur(code, rates) {
    if (!code || !rates) return null;
    var up = String(code).toUpperCase();
    if (Object.prototype.hasOwnProperty.call(rates, up)) {
      var v = Number(rates[up]);
      return isFinite(v) && v > 0 ? v : null;
    }
    return null;
  }

  function toEUR(amount, code, rates) {
    var r = perEur(code, rates);
    return r === null ? null : Number(amount) / r;
  }

  function fromEUR(amount, code, rates) {
    var r = perEur(code, rates);
    return r === null ? null : Number(amount) * r;
  }

  /**
   * Round UP to the currency's own precision -- the app's long-standing rule,
   * now read from the registry instead of `cur === "COP"`. A zero-decimal
   * currency rounds to whole units, a two-decimal one to whole cents.
   * Unknown currency: fall back to cents rather than inventing a precision.
   */
  function ceilCur(value, code, registry) {
    var c = currencyOf(code, registry);
    var step = c && Number(c.round_up_to) > 0 ? Number(c.round_up_to) : 0.01;
    // Work in integer units of `step` to dodge binary floating point: at
    // step 0.01, 1.005 must not round down because it is really 1.00499...
    var units = Math.ceil(Number((Number(value) / step).toFixed(6)));
    return Number((units * step).toFixed(6));
  }

  /** Display string. Symbol and decimal count come from the registry. */
  function formatMoney(value, code, registry, locale) {
    var v = Number(value) || 0;
    var c = currencyOf(code, registry);
    var decimals = c && c.decimals != null ? Number(c.decimals) : 2;
    var symbol = (c && c.symbol) || String(code || "").toUpperCase();
    var text = v.toLocaleString(locale || undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    return symbol + " " + text;
  }

  /** Codes for a picker, in the registry's own order, actives only. */
  function currencyOptions(registry) {
    if (!Array.isArray(registry)) return [];
    return registry
      .filter(function (c) { return c && c.active !== false; })
      .slice()
      .sort(function (a, b) {
        var d = (a.sort_order == null ? 100 : a.sort_order) -
                (b.sort_order == null ? 100 : b.sort_order);
        return d !== 0 ? d : String(a.code).localeCompare(String(b.code));
      })
      .map(function (c) { return String(c.code).toUpperCase(); });
  }

  // --- accounts ----------------------------------------------------------

  /** Who holds it. null/"" owner means the whole household. */
  function ownerLabel(ownerUserId, members, sharedLabel) {
    if (!ownerUserId) return sharedLabel || "Shared";
    for (var i = 0; i < (members || []).length; i++) {
      if (members[i] && members[i].id === ownerUserId) {
        return members[i].display_name || sharedLabel || "Shared";
      }
    }
    // An owner who is no longer a household member: show the raw state
    // rather than silently relabelling the account as shared.
    return "?";
  }

  /**
   * Accounts a card account may settle to. Excludes itself (the database
   * forbids it), anything in another household, and archived accounts --
   * pointing a live card at an archived account would make Phase 2's
   * transfer detection depend on a row the user thinks is gone.
   */
  function settlementOptions(accounts, selfId) {
    return (accounts || []).filter(function (a) {
      return a && a.id !== selfId && a.active !== false;
    });
  }

  function normalizeWalletName(name) {
    return String(name == null ? "" : name).trim().toLowerCase();
  }

  /** Active first, then archived; each alphabetical. Stable for rendering. */
  function groupAccounts(accounts) {
    var active = [], archived = [];
    (accounts || []).forEach(function (a) {
      (a && a.active === false ? archived : active).push(a);
    });
    var byLabel = function (x, y) {
      return String(x.label || "").localeCompare(String(y.label || ""));
    };
    return { active: active.sort(byLabel), archived: archived.sort(byLabel) };
  }

  /**
   * Validation for the account form. Returns { ok, errors } with one key per
   * bad field, so the component can mark fields rather than show one banner.
   * Mirrors the database constraints so a user sees the problem before a
   * round trip, never instead of one -- the database stays the authority.
   */
  function validateAccount(draft, opts) {
    var o = opts || {};
    var errors = {};
    var label = String((draft && draft.label) || "").trim();
    if (label.length < 2 || label.length > 40) errors.label = "length";
    else if ((o.existingLabels || []).some(function (l) {
      return String(l).toLowerCase() === label.toLowerCase();
    })) errors.label = "duplicate";

    if (ACCOUNT_KINDS.indexOf(draft && draft.kind) < 0) errors.kind = "invalid";

    var cur = String((draft && draft.currency) || "").toUpperCase();
    if (!cur) errors.currency = "required";
    else if (o.currencies && !currencyOf(cur, o.currencies)) errors.currency = "unknown";

    if (!String((draft && draft.institution) || "").trim()) errors.institution = "required";

    if (draft && draft.settles_to_account_id) {
      if (draft.settles_to_account_id === draft.id) errors.settles_to_account_id = "self";
      else if (o.settlementIds &&
               o.settlementIds.indexOf(draft.settles_to_account_id) < 0) {
        errors.settles_to_account_id = "unknown";
      }
    }
    return { ok: Object.keys(errors).length === 0, errors: errors };
  }

  function validateCard(draft, opts) {
    var o = opts || {};
    var errors = {};
    var label = String((draft && draft.label) || "").trim();
    if (label.length < 1 || label.length > 40) errors.label = "length";
    else if ((o.existingLabels || []).some(function (l) {
      return String(l).toLowerCase() === label.toLowerCase();
    })) errors.label = "duplicate";

    if (CARD_KINDS.indexOf(draft && draft.kind) < 0) errors.kind = "invalid";

    var last4 = String((draft && draft.last4) || "").trim();
    if (last4 && !/^[0-9]{4}$/.test(last4)) errors.last4 = "format";

    var wallet = normalizeWalletName(draft && draft.wallet_card_name);
    if (wallet && (o.takenWalletNames || []).some(function (w) {
      return normalizeWalletName(w) === wallet;
    })) errors.wallet_card_name = "duplicate";

    return { ok: Object.keys(errors).length === 0, errors: errors };
  }

  /**
   * The exact row the Settings -> Accounts screen writes for an account.
   *
   * This lives here, not in the component, for the same reason the validation
   * does -- and for one more: PostgREST rejects the whole request when a
   * payload names a column that does not exist, and a write has no `select`
   * for tests/migration-replay.test.js's column checker to look at. With the
   * row built by a function, that test can take these keys and check every
   * one against the real schema.
   */
  function accountRow(form, householdId) {
    var kind = (form && form.kind) || null;
    return {
      household_id: householdId,
      owner_user_id: (form && form.owner_user_id) || null,
      institution: String((form && form.institution) || "").trim(),
      kind: kind,
      label: String((form && form.label) || "").trim(),
      currency: String((form && form.currency) || "").toUpperCase(),
      // Only a credit card settles anywhere. Clearing the column when the
      // kind changes stops Phase 2 reading a stale relationship off an
      // account that is no longer a card.
      settles_to_account_id:
        kind === "credit_card" ? (form && form.settles_to_account_id) || null : null,
      active: !(form && form.active === false),
    };
  }

  /**
   * The row for a card. account_cards has no household_id of its own: its RLS
   * policy follows the account, so adding one here would be rejected.
   */
  function cardRow(form) {
    var last4 = String((form && form.last4) == null ? "" : form.last4).trim();
    var wallet = normalizeWalletName(form && form.wallet_card_name);
    return {
      account_id: (form && form.account_id) || null,
      label: String((form && form.label) || "").trim(),
      owner_user_id: (form && form.owner_user_id) || null,
      kind: (form && form.kind) || null,
      last4: last4 || null,
      // Lowercased on write so Phase 4 can match a Wallet event without
      // worrying about how the Shortcut capitalises the card's name.
      wallet_card_name: wallet || null,
      active: !(form && form.active === false),
    };
  }

  // --- the engine's vocabulary, for the browser --------------------------
  //
  // These mirror _shared/reconciliation.ts. They are repeated here rather
  // than imported because the browser cannot load a Deno module, and
  // tests/reconciliation.test.ts asserts the two agree kind by kind -- so a
  // change on one side that is not made on the other fails a test instead of
  // quietly giving the app a different answer from the importer.

  var TRANSFER_KINDS = ["transfer", "card_repayment", "atm_withdrawal"];
  var MONEY_BACK_KINDS = ["refund", "cashback"];

  /** Money moved between the household's own accounts: not spending. */
  function isTransferEventKind(kind) {
    return TRANSFER_KINDS.indexOf(String(kind)) >= 0;
  }

  /** Whether this movement gives money back rather than taking it. */
  function reducesSpendingKind(kind, direction) {
    if (isTransferEventKind(kind)) return false;
    if (MONEY_BACK_KINDS.indexOf(String(kind)) >= 0) return true;
    return direction === "in";
  }

  /**
   * The signed amount for the ledger. Anything that gives money back is
   * stored negative, so every total subtracts it with no special case.
   */
  function signedForKind(value, kind, direction) {
    var magnitude = Math.abs(Number(value));
    return reducesSpendingKind(kind, direction) ? -magnitude : magnitude;
  }

  /**
   * Archiving is never a delete. The caller writes active=false; expenses
   * keep pointing at the row, so history still resolves its account name.
   * This returns the patch so there is exactly one definition of what
   * "archive" means, and no screen can quietly make it something else.
   */
  function archivePatch() { return { active: false }; }
  function restorePatch() { return { active: true }; }

  var api = {
    ACCOUNT_KINDS: ACCOUNT_KINDS,
    CARD_KINDS: CARD_KINDS,
    currencyOf: currencyOf,
    perEur: perEur,
    toEUR: toEUR,
    fromEUR: fromEUR,
    ceilCur: ceilCur,
    formatMoney: formatMoney,
    currencyOptions: currencyOptions,
    ownerLabel: ownerLabel,
    settlementOptions: settlementOptions,
    normalizeWalletName: normalizeWalletName,
    groupAccounts: groupAccounts,
    validateAccount: validateAccount,
    validateCard: validateCard,
    accountRow: accountRow,
    cardRow: cardRow,
    TRANSFER_KINDS: TRANSFER_KINDS,
    isTransferEventKind: isTransferEventKind,
    reducesSpendingKind: reducesSpendingKind,
    signedForKind: signedForKind,
    archivePatch: archivePatch,
    restorePatch: restorePatch,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.Accounts = api;
})();
