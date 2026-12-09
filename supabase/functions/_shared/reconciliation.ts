// The central transaction reconciliation engine — the pure half.
//
// Phase 2 of ROADMAP.md. Nothing here touches a database, a network or a
// clock it was not handed. Every decision is a function of its arguments, so
// the rules can be asserted exhaustively in tests/reconciliation.test.ts
// rather than inferred from a log after the fact.
//
// THE PROBLEM
//
// One purchase can be observed three times: the device sees the tap, the
// bank emails a notification, the statement books it a day later. Each is a
// real observation and all three must be kept, but the household's ledger
// must show ONE expense, at the highest confidence any source reached.
//
// The opposite error is worse. Two coffees bought a minute apart at the same
// café for the same amount are TWO purchases, and a deduplicator that cannot
// tell them from one purchase seen twice will quietly delete money from the
// ledger. Everything below is arranged around keeping those two cases apart.
//
// THE RULES, in order. The first that answers, wins.
//
//   0. Source identity. Same source, same source_event_id -> the same
//      observation arriving twice. Not a match: a no-op.
//   1. external_ref. Two events carrying the same provider reference are the
//      same transaction. No window, no tolerance, no doubt.
//   2. Account + amount + window, ACROSS SOURCES ONLY. Same account, same
//      amount in the same currency, same direction and kind, within the
//      window. Restricted to other sources because two identical events from
//      ONE source are two purchases -- that is the coffee case, and it is the
//      single most important restriction in this file.
//   3. Fuzzy. Amount within tolerance (a pre-authorisation and its
//      settlement differ) and merchant strings similar. This NEVER merges on
//      its own: the event is held for review with its candidate recorded.
//   4. Otherwise, a new transaction.
//
// Ambiguity is never resolved by guessing. Where more than one candidate
// matches and the candidates are not interchangeable, the event goes to the
// review queue.

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export type Confidence = "settled" | "notified" | "observed" | "manual";
export type Direction = "out" | "in";

export type EventKind =
  | "purchase"
  | "refund"
  | "cashback"
  | "transfer"
  | "card_repayment"
  | "atm_withdrawal"
  | "fee";

export const EVENT_KINDS: readonly EventKind[] = [
  "purchase", "refund", "cashback", "transfer",
  "card_repayment", "atm_withdrawal", "fee",
];

export type MatchMethod =
  | "new"
  | "external_ref"
  | "account_amount_window"
  | "fingerprint"
  | "reversal"
  | "manual_link";

export type ReviewReason =
  | "fuzzy_candidate"
  | "ambiguous_candidates"
  | "unknown_account"
  | "unsupported_currency"
  | "missing_amount"
  | "reversal_target_not_found"
  | "transfer_destination_unknown"
  | "stale_observed";

/** The ladder of ROADMAP.md §2.2. Higher wins; mirrors confidence_rank() in SQL. */
const RANK: Record<Confidence, number> = {
  settled: 3,
  notified: 2,
  observed: 1,
  manual: 0,
};

/**
 * Rank of a confidence value, or -1 for anything unrecognised — including
 * null, which is what an expense written before Phase 1 carries. -1 rather
 * than 0 so that ANY real observation outranks "we have no idea", while an
 * unknown string can never outrank something real.
 */
export function confidenceRank(c: string | null | undefined): number {
  if (c == null) return -1;
  return Object.prototype.hasOwnProperty.call(RANK, c) ? RANK[c as Confidence] : -1;
}

export function outranks(a: string | null | undefined, b: string | null | undefined): boolean {
  return confidenceRank(a) > confidenceRank(b);
}

// ---------------------------------------------------------------------------
// What a movement means for the household's spending
// ---------------------------------------------------------------------------

/**
 * Money between the household's own accounts is not spend. A credit-card
 * bill is the case that matters: the spending already counted when the card
 * was used, so counting the repayment too would double it.
 *
 * An ATM withdrawal is a transfer too, into cash. The money has left the
 * bank but has not been spent on anything yet; it is spent later, in shops
 * that send no notification. Counting the withdrawal itself as consumption
 * gets the running total right only by accident and gets every category
 * wrong, so the withdrawal moves money to the cash account and the spending
 * is recorded when it actually happens.
 */
export function isTransferKind(kind: EventKind): boolean {
  return kind === "transfer" || kind === "card_repayment" || kind === "atm_withdrawal";
}

/**
 * What a movement does to the household's NET spending.
 *
 *   spend     adds to it
 *   refund    subtracts from it — money back for a specific purchase
 *   cashback  subtracts from it, but is not a refund of anything: it is
 *             earned on a balance, belongs to no purchase and no shop.
 *             Folding it in with refunds would make "how much did that shop
 *             give back" unanswerable, so it is counted separately.
 *   excluded  neither — the money moved between accounts the household owns
 */
export type SpendEffect = "spend" | "refund" | "cashback" | "excluded";

export function spendEffect(kind: EventKind, direction: Direction): SpendEffect {
  if (isTransferKind(kind)) return "excluded";
  if (kind === "cashback") return "cashback";
  if (kind === "refund") return "refund";
  // A purchase that arrives with direction "in" is a reversal of one.
  return direction === "in" ? "refund" : "spend";
}

/** Whether this movement gives money back rather than taking it. */
export function reducesSpending(kind: EventKind, direction: Direction): boolean {
  const e = spendEffect(kind, direction);
  return e === "refund" || e === "cashback";
}

/**
 * The signed amount for the ledger: anything that gives money back is stored
 * negative, so every existing total, filter and chart subtracts it with no
 * special case. `expenses.amount_orig` carries no positivity constraint,
 * which is what makes that representable without a second table.
 */
export function signedAmount(value: number, kind: EventKind, direction: Direction): number {
  const magnitude = Math.abs(value);
  return reducesSpending(kind, direction) ? -magnitude : magnitude;
}

export type AccountRef = {
  id: string;
  householdId: string;
  settlesToAccountId: string | null;
  /** "payment" | "credit_card" | "ewallet" | "cash". Optional: older callers. */
  kind?: string;
  active?: boolean;
  /** The account's display name, used to recognise a transfer's recipient. */
  label?: string | null;
};

/**
 * Where the money went, for a movement between the household's own accounts.
 *
 *   card_repayment  the card it pays off: the account that names this one as
 *                   the account that settles it. More than one card settling
 *                   to the same current account is normal, and the debit
 *                   alone cannot say which, so null is returned rather than
 *                   a guess between them.
 *   atm_withdrawal  the household's cash account, when it has exactly one.
 *
 * Null is the honest answer when it cannot be determined: the movement is
 * still excluded from spend, it just has no counterpart recorded.
 */
export function counterpartAccountId(
  kind: EventKind,
  accountId: string | null,
  accounts: readonly AccountRef[],
  /** The recipient a transfer names, when the source states one. */
  recipient?: string | null,
): string | null {
  if (!accountId) return null;
  if (kind === "card_repayment") {
    const cards = accounts.filter((a) => a.settlesToAccountId === accountId);
    return cards.length === 1 ? cards[0].id : null;
  }
  if (kind === "atm_withdrawal") {
    const cash = accounts.filter((a) => a.kind === "cash" && a.active !== false);
    return cash.length === 1 ? cash[0].id : null;
  }
  if (kind === "transfer") {
    // A transfer names a recipient, not an account id. It is a movement
    // between the household's OWN accounts only when that name is one of
    // them; a transfer to another person is money leaving the household,
    // which is a different thing entirely and not for this function to
    // guess at.
    const name = (recipient ?? "").trim();
    if (!name) return null;
    const matches = accounts.filter((a) =>
      a.id !== accountId && a.active !== false && a.label != null &&
      merchantSimilarity(a.label, name) >= DEFAULT_POLICY.merchantThreshold
    );
    return matches.length === 1 ? matches[0].id : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Merchant normalisation and similarity
// ---------------------------------------------------------------------------

/**
 * One normalisation for every source, so "ÉXITO EXPRESS #123" from a
 * statement and "Exito Express" from an email compare as the strings a
 * person would say they are.
 *
 * Trailing digit runs are dropped because card descriptors append store and
 * terminal numbers that differ between the notification and the statement
 * for the same shop.
 */
export function normalizeMerchant(raw: string | null | undefined): string {
  if (raw == null) return "";
  return String(raw)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\b\d{2,}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Dice coefficient over character bigrams: 0 for nothing in common, 1 for
 * identical. Chosen over edit distance because it is symmetric, cheap, and
 * tolerant of the word order and padding that card descriptors add
 * ("AMZN Mktp DE" vs "Amazon Marketplace DE" scores poorly either way, which
 * is the correct outcome — that pair goes to review, not to a silent merge).
 */
export function merchantSimilarity(a: string, b: string): number {
  const x = normalizeMerchant(a);
  const y = normalizeMerchant(b);
  if (!x && !y) return 0;          // two blanks are not evidence of anything
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;

  const bigrams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ax = bigrams(x);
  const by = bigrams(y);
  let shared = 0;
  let total = 0;
  for (const n of ax.values()) total += n;
  for (const [g, n] of by) {
    total += n;
    const have = ax.get(g);
    if (have) shared += Math.min(have, n);
  }
  return total === 0 ? 0 : (2 * shared) / total;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export type Policy = {
  /** Half-width of the cross-source match window, in minutes. */
  windowMinutes: number;
  /** Half-width of the fuzzy window. Wider: a statement books a day or two late. */
  fuzzyWindowMinutes: number;
  /** Fractional amount drift allowed by the fuzzy layer (pre-auth vs final). */
  amountTolerance: number;
  /** Smallest absolute drift allowed, so tiny amounts are not held to cents. */
  amountToleranceFloor: number;
  /** Merchant similarity at or above which the fuzzy layer offers a candidate. */
  merchantThreshold: number;
  /** How long an `observed` event may go unmatched before review. */
  observedGraceMinutes: number;
  /**
   * How old an unlinked event must be before a later attempt treats it as
   * its own crashed work and finishes it.
   *
   * Without this, two workers importing the same observation at the same
   * instant could both see the other's half-written event, both "resume" it
   * and both create an expense. A caller that holds a per-observation lock
   * (the email importer claims its ledger row before it ever reaches the
   * engine) can skip the wait by saying so; anything else waits, and a
   * genuinely crashed import is minutes old by the next sync anyway.
   */
  resumeAfterMinutes: number;
  /** Currencies the app can convert. Anything else is held, never guessed at. */
  supportedCurrencies: readonly string[];
};

export const DEFAULT_POLICY: Policy = {
  windowMinutes: 48 * 60,
  fuzzyWindowMinutes: 96 * 60,
  amountTolerance: 0.05,
  amountToleranceFloor: 0.02,
  merchantThreshold: 0.72,
  observedGraceMinutes: 72 * 60,
  resumeAfterMinutes: 5,
  supportedCurrencies: ["EUR", "USD", "COP"],
};

/**
 * Per-source dedupe policy — ROADMAP.md §2.4.
 *
 * The fingerprint layer (merchant + amount + currency + minute) is a sound
 * last resort for a source that cannot identify its own messages. It is
 * WRONG for Apple Pay, where two identical taps in one minute are a real
 * scenario and the Shortcut supplies an authoritative event id. So the layer
 * is switched off per source rather than widened, which is the distinction
 * between "we cannot tell these apart" and "these are the same".
 */
export type SourcePolicy = { fingerprint: boolean };

export const SOURCE_POLICY: Readonly<Record<string, SourcePolicy>> = {
  apple_pay: { fingerprint: false },
  statement: { fingerprint: false },
  manual: { fingerprint: false },
};

export function sourcePolicy(source: string): SourcePolicy {
  return SOURCE_POLICY[source] ?? { fingerprint: true };
}

/**
 * The last-resort identity key, or null when this source does not use one.
 * Scoped to the source by the caller (the unique index includes `source`),
 * so two sources describing one purchase never collide here — that is layer
 * 2's job, not this one's.
 */
export function fingerprintOf(ev: CandidateEvent): string | null {
  if (ev.sourceEventId) return null;              // identity already established
  if (!sourcePolicy(ev.source).fingerprint) return null;
  const minute = ev.occurredAt.slice(0, 16);      // YYYY-MM-DDTHH:MM
  return [
    normalizeMerchant(ev.merchantRaw),
    Math.abs(ev.amount.value).toFixed(4),
    ev.amount.currency.toUpperCase(),
    minute,
  ].join("|");
}

// ---------------------------------------------------------------------------
// The events
// ---------------------------------------------------------------------------

export type Money = { value: number; currency: string };

export type CandidateEvent = {
  householdId: string;
  accountId: string | null;
  cardId: string | null;
  source: string;
  sourceEventId: string | null;
  confidence: Confidence;
  kind: EventKind;
  direction: Direction;
  amount: Money;
  /** The merchant's own amount when a conversion happened. Metadata — except
   *  for a reversal, where it is the only thing that identifies the original. */
  merchantAmount?: Money | null;
  merchantRaw: string | null;
  /** ISO 8601 UTC. */
  occurredAt: string;
  externalRef: string | null;
  /**
   * Set when this event UNDOES an earlier one and states its amount in the
   * merchant's currency, not the account's — a cancelled card payment. The
   * engine finds the original and mirrors its euro amount, so the pair nets
   * to zero without converting anything at a rate that did not apply then.
   */
  reversalOf?: { merchant: string | null; amount: Money } | null;
};

/** An event already in the database, with whatever reconciliation decided. */
export type StoredEvent = CandidateEvent & {
  id: string;
  expenseId: string | null;
  fingerprint: string | null;
  /** The expense this event already undid. Optional: older callers. */
  reversesExpenseId?: string | null;
};

export type ExpenseRef = {
  id: string;
  householdId: string;
  verification: string | null;
  manualOverrides: readonly string[];
};

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export type Decision =
  /** This exact observation is already stored. Do nothing. */
  | { action: "duplicate"; eventId: string; reason: "source_event_id" | "fingerprint" }
  /** Belongs to an expense that already exists. */
  | { action: "link"; expenseId: string; matchMethod: MatchMethod }
  /** A transaction nothing else has seen. */
  | { action: "create"; matchMethod: "new" }
  /**
   * Undoes an earlier transaction. The new ledger row mirrors the target's
   * own amount and rate, negated — never a fresh conversion.
   */
  | { action: "reverse"; targetExpenseId: string; targetEventId: string }
  /** Not decidable without a person. The event is stored and flagged. */
  | { action: "review"; reason: ReviewReason; suggestedExpenseId: string | null };

const minutesBetween = (a: string, b: string): number =>
  Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 60000;

const sameMoney = (a: Money, b: Money): boolean =>
  a.currency.toUpperCase() === b.currency.toUpperCase() &&
  Math.abs(Math.abs(a.value) - Math.abs(b.value)) < 1e-9;

const withinTolerance = (a: Money, b: Money, p: Policy): boolean => {
  if (a.currency.toUpperCase() !== b.currency.toUpperCase()) return false;
  const x = Math.abs(a.value);
  const y = Math.abs(b.value);
  const allowed = Math.max(Math.max(x, y) * p.amountTolerance, p.amountToleranceFloor);
  return Math.abs(x - y) <= allowed;
};

/**
 * A total order over candidates, so a tie is broken the same way every time
 * regardless of the order the database returned rows in. Reconciliation that
 * depends on row order is not reconciliation; it is a race.
 */
const byOccurredThenId = (a: StoredEvent, b: StoredEvent): number => {
  const d = new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime();
  if (d !== 0) return d;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * Whether a set of candidates are indistinguishable on everything the engine
 * would copy onto an expense. When they are, picking any one of them has the
 * same effect, so picking the first in a total order is safe and
 * deterministic. When they are not, the choice matters and only a person can
 * make it.
 */
function interchangeable(cands: readonly StoredEvent[]): boolean {
  if (cands.length <= 1) return true;
  const [first, ...rest] = cands;
  return rest.every((c) =>
    sameMoney(c.amount, first.amount) &&
    c.accountId === first.accountId &&
    c.kind === first.kind &&
    c.direction === first.direction &&
    normalizeMerchant(c.merchantRaw) === normalizeMerchant(first.merchantRaw)
  );
}

/** Sources that already have an event on a given expense. */
function sourcesOnExpense(events: readonly StoredEvent[], expenseId: string): Set<string> {
  const out = new Set<string>();
  for (const e of events) if (e.expenseId === expenseId) out.add(e.source);
  return out;
}

/**
 * Reconciles one candidate against the events already stored for its
 * household. `existing` is expected to be the household's events in a window
 * around the candidate; a wider list is correct but slower, a narrower one
 * may miss a match. Order of `existing` never affects the result.
 */
export function reconcile(
  candidate: CandidateEvent,
  existing: readonly StoredEvent[],
  policy: Policy = DEFAULT_POLICY,
): Decision {
  // Only this household's events are ever considered. The caller scopes the
  // query too; this is the second lock on the same door, because a leak here
  // would put another household's spending in a total.
  const pool = existing.filter((e) => e.householdId === candidate.householdId);

  // --- 0. source identity -------------------------------------------------
  if (candidate.sourceEventId) {
    const same = pool.find(
      (e) => e.source === candidate.source && e.sourceEventId === candidate.sourceEventId,
    );
    if (same) return { action: "duplicate", eventId: same.id, reason: "source_event_id" };
  }
  const fp = fingerprintOf(candidate);
  if (fp) {
    const same = pool.find((e) => e.source === candidate.source && e.fingerprint === fp);
    if (same) return { action: "duplicate", eventId: same.id, reason: "fingerprint" };
  }

  // Ordered BEFORE the guards below on purpose. A reversal's amount is the
  // merchant's, in the merchant's currency, and it is never converted --
  // the original's euro figure is mirrored instead. Running the
  // unsupported-currency guard first would hold every cancellation of a
  // payment made in a currency the household holds no rate for, which is
  // exactly the case this path exists to handle.
  // --- 0b. a reversal names the transaction it undoes ---------------------
  //
  // A cancelled card payment states the MERCHANT's amount ("Taxi App
  // cancelled your payment of 1,565 KES") and never says what returned to
  // the account. Converting 1,565 KES at today's rate would reverse a
  // different number from the one that was taken, and would leave the pair
  // not quite netting to zero forever after. So the original is found by the
  // one thing both mails agree on -- the merchant's own amount -- and its
  // euro figure is mirrored.
  if (candidate.reversalOf) {
    const want = candidate.reversalOf.amount;
    const targets = pool
      .filter((e) =>
        e.expenseId &&
        e.direction === "out" &&
        !isTransferKind(e.kind) &&
        e.merchantAmount != null &&
        sameMoney(e.merchantAmount, want) &&
        minutesBetween(e.occurredAt, candidate.occurredAt) <= policy.fuzzyWindowMinutes &&
        (candidate.reversalOf!.merchant == null ||
          merchantSimilarity(e.merchantRaw ?? "", candidate.reversalOf!.merchant) >=
            policy.merchantThreshold)
      )
      .sort(byOccurredThenId);

    // Already-reversed originals are not offered twice. The key is what each
    // event REVERSED, not what expense it created: a reversal's own
    // expense_id points at the new negative row, so matching on that would
    // never exclude anything and every cancellation would undo the same
    // purchase -- showing refunds that never happened.
    const claimed = new Set(
      pool
        .map((e) => (e as { reversesExpenseId?: string | null }).reversesExpenseId)
        .filter((id): id is string => !!id),
    );
    const free = targets.filter((t) => !claimed.has(t.expenseId!));

    if (free.length === 1 || (free.length > 1 && interchangeable(free))) {
      return {
        action: "reverse",
        targetExpenseId: free[0].expenseId!,
        targetEventId: free[0].id,
      };
    }
    if (free.length > 1) {
      return {
        action: "review",
        reason: "ambiguous_candidates",
        suggestedExpenseId: free[0].expenseId,
      };
    }
    // Nothing to undo. Possibly the original was never imported, possibly it
    // is older than the window. Either way, inventing an amount is the one
    // thing that must not happen.
    return {
      action: "review",
      reason: "reversal_target_not_found",
      suggestedExpenseId: targets[0]?.expenseId ?? null,
    };
  }


  // --- guards that must not be guessed at ---------------------------------
  if (!Number.isFinite(candidate.amount.value) || candidate.amount.value === 0) {
    return { action: "review", reason: "missing_amount", suggestedExpenseId: null };
  }
  if (!policy.supportedCurrencies.includes(candidate.amount.currency.toUpperCase())) {
    // Never convert at a rate the household does not hold. An unsupported
    // currency is held, not approximated.
    return { action: "review", reason: "unsupported_currency", suggestedExpenseId: null };
  }
  if (!candidate.accountId && candidate.confidence === "settled") {
    // A statement line we cannot place. Importing it would attribute real,
    // settled money to no account at all.
    return { action: "review", reason: "unknown_account", suggestedExpenseId: null };
  }

  // --- 1. external_ref ----------------------------------------------------
  if (candidate.externalRef) {
    const hits = pool
      .filter((e) => e.externalRef === candidate.externalRef && e.expenseId)
      .sort(byOccurredThenId);
    const expenses = new Set(hits.map((h) => h.expenseId!));
    if (expenses.size === 1) {
      return { action: "link", expenseId: hits[0].expenseId!, matchMethod: "external_ref" };
    }
    if (expenses.size > 1) {
      // One reference pointing at two ledger rows is a defect somewhere
      // upstream. Merging on a guess would hide it.
      return {
        action: "review",
        reason: "ambiguous_candidates",
        suggestedExpenseId: hits[0].expenseId,
      };
    }
  }

  // --- 2. account + amount + window, across sources -----------------------
  //
  // `e.source !== candidate.source` is the coffee rule. Two identical events
  // from one source are two purchases: that source already told us they were
  // distinct by giving them distinct ids, and nothing about matching should
  // second-guess it.
  const exact = pool
    .filter((e) =>
      e.expenseId &&
      e.source !== candidate.source &&
      e.accountId === candidate.accountId &&
      candidate.accountId !== null &&
      e.kind === candidate.kind &&
      e.direction === candidate.direction &&
      sameMoney(e.amount, candidate.amount) &&
      minutesBetween(e.occurredAt, candidate.occurredAt) <= policy.windowMinutes
    )
    .sort(byOccurredThenId);

  if (exact.length) {
    // An expense that already carries an event from this source is spoken
    // for: a second event of the same source is a second purchase.
    const free = exact.filter(
      (e) => !sourcesOnExpense(pool, e.expenseId!).has(candidate.source),
    );
    const usable = free.length ? free : [];
    const distinct = new Set(usable.map((e) => e.expenseId!));

    if (distinct.size === 1) {
      return {
        action: "link",
        expenseId: usable[0].expenseId!,
        matchMethod: "account_amount_window",
      };
    }
    if (distinct.size > 1) {
      // Several equally good candidates. If they are indistinguishable on
      // everything that would be copied, any of them gives the same ledger,
      // so take the first in the total order. If they differ, a person
      // decides.
      if (interchangeable(usable)) {
        return {
          action: "link",
          expenseId: usable[0].expenseId!,
          matchMethod: "account_amount_window",
        };
      }
      return {
        action: "review",
        reason: "ambiguous_candidates",
        suggestedExpenseId: usable[0].expenseId,
      };
    }
    // Every exact candidate is already claimed by this source: this is a
    // genuinely separate purchase. Fall through to create.
    return { action: "create", matchMethod: "new" };
  }

  // --- 3. fuzzy: a candidate, never a merge -------------------------------
  //
  // A pre-authorisation and its settlement differ in amount; a statement
  // books a day or two late. Both are real, and both are exactly the shape
  // of two separate purchases. The engine therefore records what it suspects
  // and stops, which is what "send ambiguous matches to a review queue
  // rather than automatically merging them" asks for.
  const fuzzy = pool
    .filter((e) =>
      e.expenseId &&
      e.source !== candidate.source &&
      // Kind is part of this layer too, not only the exact one. A card
      // repayment and a purchase of the same amount at the same merchant
      // string are never the same transaction, and offering them as a
      // candidate would invite a review that can only be answered "no".
      e.kind === candidate.kind &&
      e.direction === candidate.direction &&
      e.accountId === candidate.accountId &&
      withinTolerance(e.amount, candidate.amount, policy) &&
      minutesBetween(e.occurredAt, candidate.occurredAt) <= policy.fuzzyWindowMinutes &&
      merchantSimilarity(e.merchantRaw ?? "", candidate.merchantRaw ?? "") >=
        policy.merchantThreshold
    )
    .sort(byOccurredThenId);

  if (fuzzy.length) {
    const free = fuzzy.filter(
      (e) => !sourcesOnExpense(pool, e.expenseId!).has(candidate.source),
    );
    const pick = (free.length ? free : fuzzy)[0];
    return {
      action: "review",
      reason: free.length ? "fuzzy_candidate" : "ambiguous_candidates",
      suggestedExpenseId: pick.expenseId,
    };
  }

  // --- 4. new -------------------------------------------------------------
  return { action: "create", matchMethod: "new" };
}

// ---------------------------------------------------------------------------
// What a link does to the expense
// ---------------------------------------------------------------------------

/** Expense columns a higher-confidence event is allowed to correct. */
const CORRECTABLE = [
  "amount_orig",
  "currency",
  "amount_eur",
  "rate_used",
  "spent_on",
  "occurred_at",
  "occurred_at_source",
  "note",
  "account_id",
  "is_transfer",
  "counterpart_account_id",
] as const;

export type ExpenseCorrection = {
  amount_orig?: number;
  currency?: string;
  amount_eur?: number;
  rate_used?: number;
  spent_on?: string;
  occurred_at?: string;
  occurred_at_source?: string;
  note?: string;
  account_id?: string | null;
  is_transfer?: boolean;
  counterpart_account_id?: string | null;
};

/**
 * The patch a linked event applies to its expense.
 *
 * Two rules, and they are the whole of it:
 *
 *   1. A lower- or equal-confidence event changes nothing but `verification`,
 *      and only ever upwards. A Wise email arriving after the statement must
 *      not reopen a settled row.
 *   2. A column a PERSON has edited is never touched, whatever the
 *      confidence. expenses.manual_overrides records those columns, written
 *      by a database trigger rather than by a call site, so the protection
 *      cannot be forgotten.
 *
 * Returns an empty object when there is nothing to do, so the caller can skip
 * the write entirely.
 */
export function expenseCorrection(
  event: CandidateEvent,
  expense: ExpenseRef,
  proposed: ExpenseCorrection,
  opts: { counterpartAccountId?: string | null } = {},
): { patch: Record<string, unknown>; upgraded: boolean } {
  const patch: Record<string, unknown> = {};
  const upgraded = outranks(event.confidence, expense.verification);

  if (upgraded) {
    patch.verification = event.confidence;
    const blocked = new Set(expense.manualOverrides ?? []);
    for (const col of CORRECTABLE) {
      if (blocked.has(col)) continue;
      const v = (proposed as Record<string, unknown>)[col];
      if (v !== undefined) patch[col] = v;
    }
    if (!blocked.has("is_transfer")) {
      patch.is_transfer = isTransferKind(event.kind);
      if (opts.counterpartAccountId !== undefined && !blocked.has("counterpart_account_id")) {
        patch.counterpart_account_id = opts.counterpartAccountId;
      }
    }
  }
  return { patch, upgraded };
}

// ---------------------------------------------------------------------------
// The stale-observed sweep
// ---------------------------------------------------------------------------

/**
 * `observed` events that never found a settling counterpart. An Apple Pay
 * tap that no bank ever confirmed is either a payment the importer has not
 * seen yet or one that never happened, and the difference matters: it is
 * surfaced for review rather than silently trusted (ROADMAP.md §2.2).
 *
 * Pure and clock-injected, so "has the grace window elapsed" is testable
 * without waiting three days.
 */
export function staleObservedEvents(
  events: readonly StoredEvent[],
  now: Date,
  policy: Policy = DEFAULT_POLICY,
): StoredEvent[] {
  return events
    .filter((e) =>
      e.confidence === "observed" &&
      e.expenseId === null &&
      minutesBetween(e.occurredAt, now.toISOString()) > policy.observedGraceMinutes
    )
    .slice()
    .sort(byOccurredThenId);
}

// ---------------------------------------------------------------------------
// The row an event becomes
// ---------------------------------------------------------------------------

export type EventRow = Record<string, unknown>;

/**
 * The exact transaction_events row for a candidate and its decision. Built
 * here, in one place, so tests/migration-replay.test.ts can check every key
 * against the real schema — PostgREST rejects the whole request for an
 * unknown column, and a write offers no `select=` for a column check to read.
 */
export function buildEventRow(
  candidate: CandidateEvent,
  decision: Decision,
  extra: {
    merchantAmount?: Money | null;
    occurredAtSource?: string | null;
    payload?: Record<string, unknown> | null;
  } = {},
): EventRow {
  const linked = decision.action === "link" ? decision.expenseId : null;
  const review = decision.action === "review";
  const mm =
    decision.action === "link"
      ? decision.matchMethod
      : decision.action === "create"
      ? "new"
      : decision.action === "reverse"
      ? "reversal"
      : null;

  // A reversal's own amount IS the merchant amount, so the usual
  // "different currency means a real conversion" test would throw it away.
  // Keeping it is what lets a later reversal recognise the same original.
  const given = extra.merchantAmount ?? candidate.merchantAmount ?? null;
  const merchantAmount = candidate.reversalOf
    ? candidate.reversalOf.amount
    : given && given.currency.toUpperCase() !== candidate.amount.currency.toUpperCase()
    ? given
    : null;

  return {
    household_id: candidate.householdId,
    account_id: candidate.accountId,
    card_id: candidate.cardId,
    source: candidate.source,
    source_event_id: candidate.sourceEventId,
    confidence: candidate.confidence,
    kind: candidate.kind,
    direction: candidate.direction,
    amount_value: candidate.amount.value,
    amount_currency: candidate.amount.currency.toUpperCase(),
    merchant_amount: merchantAmount ? merchantAmount.value : null,
    merchant_currency: merchantAmount ? merchantAmount.currency.toUpperCase() : null,
    merchant_raw: candidate.merchantRaw,
    merchant_norm: normalizeMerchant(candidate.merchantRaw) || null,
    occurred_at: candidate.occurredAt,
    occurred_at_source: extra.occurredAtSource ?? null,
    external_ref: candidate.externalRef,
    fingerprint: fingerprintOf(candidate),
    expense_id: linked,
    match_method: mm,
    reverses_expense_id: decision.action === "reverse" ? decision.targetExpenseId : null,
    needs_review: review,
    review_reason: review ? decision.reason : null,
    suggested_expense_id: review ? decision.suggestedExpenseId : null,
    payload: extra.payload ?? null,
  };
}
