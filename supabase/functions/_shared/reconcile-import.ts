// The engine's database half: turning a decision into rows.
//
// _shared/reconciliation.ts decides. This module does what the decision says
// and nothing more, so the hard part stays pure and exhaustively testable and
// the part that cannot be pure stays small enough to read in one sitting.
//
// It is NOT wired in by default. `reconcileEnabled()` reads RECONCILE_ENABLED
// from the environment and is false unless it is set, so the existing direct
// path keeps running untouched and rollback is unsetting a variable rather
// than reverting a deploy or migrating data back. ROADMAP.md Phase 2,
// "Migration & rollback".
//
// CRASH SAFETY
//
// The event row is written BEFORE the expense, unlinked. A crash between the
// two therefore leaves an event with expense_id = null, and the next attempt
// recognises it as its own unfinished work and completes it, rather than
// either skipping the import (money lost) or repeating it (money doubled).
// This is the same shape as the email ledger's claim-before-fetch, for the
// same reason.

import {
  DEFAULT_TIMEZONE, buildExpenseRow, calendarDayIn, perEur, q, safeError,
  type CategoryOverride, type Db, type ImportContext, type NormalizedTransaction, type Row,
} from "./import-core.ts";
import {
  DEFAULT_POLICY, buildEventRow, counterpartAccountId, expenseCorrection, fingerprintOf,
  isTransferKind, normalizeMerchant, reconcile, reducesSpending,
  type AccountRef, type CandidateEvent, type Confidence, type Decision,
  type EventKind, type Policy, type StoredEvent,
} from "./reconciliation.ts";
import { loadExpectations, recurringAmbiguity } from "./recurring-match.ts";

/**
 * Whether imports route through the engine. Off unless RECONCILE_ENABLED is
 * "1" or "true" — anything else, including the variable being absent or
 * misspelled, leaves the existing path in charge. A flag that fails open
 * would make a typo a silent cutover.
 */
export function reconcileEnabled(
  read: (k: string) => string | undefined = (k) =>
    // deno-lint-ignore no-explicit-any
    (globalThis as any).Deno?.env?.get(k),
): boolean {
  let raw: string | undefined;
  try {
    raw = read("RECONCILE_ENABLED");
  } catch {
    return false;                   // env access denied or absent: off
  }
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export type ReconcileOutcome =
  /** A new ledger row was created from this observation. */
  | { status: "imported"; expenseId: string | null; eventId: string | null;
      category: string; categoryFallback: boolean }
  /** The observation belonged to an expense that already existed. */
  | { status: "linked"; expenseId: string; eventId: string | null; upgraded: boolean }
  /** Stored and flagged; a person decides. No expense was created or changed. */
  | { status: "held"; eventId: string | null; reason: string; suggestedExpenseId: string | null }
  /** This exact observation was already recorded. Nothing to do. */
  | { status: "duplicate"; eventId: string }
  | { status: "failed"; reason: string };

export type ReconcileInput = {
  /** Which system is speaking: "wise_email", "apple_pay", "statement", … */
  source: string;
  /** That system's own id for this observation, when it has one. */
  sourceEventId: string | null;
  confidence: Confidence;
  /** Overrides the kind derived from the transaction. Phase 3's parsers use it. */
  kind?: EventKind;
  accountId?: string | null;
  cardId?: string | null;
  externalRef?: string | null;
  /** Free-form provenance stored on the event. Never read by a decision. */
  payload?: Record<string, unknown> | null;
  /**
   * True when the caller guarantees that no other worker is importing this
   * same observation right now. The email importer claims its ledger row
   * before it reaches the engine, so it does. A caller that cannot promise
   * this leaves it unset and a crashed import is picked up after
   * policy.resumeAfterMinutes instead of immediately.
   */
  holdsLock?: boolean;
};

// ---------------------------------------------------------------------------
// From a NormalizedTransaction to a candidate event
// ---------------------------------------------------------------------------

/**
 * What kind of movement this transaction is, from what the parser already
 * established. Deliberately conservative: anything not clearly a return of
 * money is a purchase, and a parser that knows better says so explicitly
 * through `input.kind`.
 */
export function deriveKind(tx: NormalizedTransaction, input: ReconcileInput): EventKind {
  if (input.kind) return input.kind;
  if (tx.status === "refund") return "refund";
  if (tx.direction === "in") return "refund";
  return "purchase";
}

export function buildCandidate(
  ctx: ImportContext,
  tx: NormalizedTransaction,
  input: ReconcileInput,
  occurredAt: string,
): CandidateEvent {
  return {
    householdId: ctx.householdId,
    accountId: input.accountId ?? null,
    cardId: input.cardId ?? null,
    source: input.source,
    sourceEventId: input.sourceEventId,
    confidence: input.confidence,
    kind: deriveKind(tx, input),
    direction: tx.direction,
    amount: { value: tx.amount.value, currency: tx.amount.currency.toUpperCase() },
    merchantAmount: tx.merchantAmount
      ? { value: tx.merchantAmount.value, currency: tx.merchantAmount.currency.toUpperCase() }
      : null,
    merchantRaw: tx.merchant,
    occurredAt,
    externalRef: input.externalRef ?? null,
    reversalOf: tx.reversalOf
      ? {
        merchant: tx.reversalOf.merchant,
        amount: {
          value: tx.reversalOf.amount.value,
          currency: tx.reversalOf.amount.currency.toUpperCase(),
        },
      }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Loading the pool
// ---------------------------------------------------------------------------

const EVENT_COLS =
  "id,household_id,account_id,card_id,source,source_event_id,confidence,kind," +
  "direction,amount_value,amount_currency,merchant_amount,merchant_currency," +
  "merchant_raw,occurred_at,external_ref,fingerprint,expense_id,needs_review," +
  "created_at,reverses_expense_id";

/**
 * A pool event carries one field the pure engine does not need but this
 * module does: whether it is already held for review. A held event is NOT
 * unfinished work to resume -- it is finished work waiting on a person.
 */
export type PoolEvent = StoredEvent & {
  needsReview: boolean;
  createdAt: string | null;
  /** The expense this event already undid, if any. */
  reversesExpenseId: string | null;
};

const toStored = (r: Row): PoolEvent => ({
  id: String(r.id),
  householdId: String(r.household_id),
  accountId: r.account_id == null ? null : String(r.account_id),
  cardId: r.card_id == null ? null : String(r.card_id),
  source: String(r.source),
  sourceEventId: r.source_event_id == null ? null : String(r.source_event_id),
  confidence: String(r.confidence) as Confidence,
  kind: String(r.kind) as EventKind,
  direction: r.direction === "in" ? "in" : "out",
  amount: { value: Number(r.amount_value), currency: String(r.amount_currency) },
  // Carried because it is the ONLY thing a cancelled payment and the
  // purchase it undoes agree on: both state the merchant's own amount.
  merchantAmount: r.merchant_amount == null || r.merchant_currency == null
    ? null
    : { value: Number(r.merchant_amount), currency: String(r.merchant_currency) },
  merchantRaw: r.merchant_raw == null ? null : String(r.merchant_raw),
  occurredAt: new Date(String(r.occurred_at)).toISOString(),
  externalRef: r.external_ref == null ? null : String(r.external_ref),
  expenseId: r.expense_id == null ? null : String(r.expense_id),
  fingerprint: r.fingerprint == null ? null : String(r.fingerprint),
  needsReview: r.needs_review === true,
  createdAt: r.created_at == null ? null : new Date(String(r.created_at)).toISOString(),
  reversesExpenseId: r.reverses_expense_id == null ? null : String(r.reverses_expense_id),
});

/**
 * The events a decision could possibly involve. Four targeted queries rather
 * than one wide one, because the layers do not all live in the same place:
 *
 *   * source identity and the fingerprint are matched regardless of WHEN the
 *     earlier observation happened — a message reprocessed a month later is
 *     still the same message;
 *   * external_ref likewise: a reference holds however late the statement
 *     arrives;
 *   * only the amount/window layers need a time range, and that range is the
 *     FUZZY window (the wider of the two), doubled, so an event that would
 *     be offered as a candidate is never missed because it sat one minute
 *     outside the fetch.
 *
 * Any query failing takes the whole import down rather than silently
 * narrowing the pool: a reconciliation decision made against half the
 * evidence is worse than one not made at all.
 */
export async function loadPool(
  db: Db,
  candidate: CandidateEvent,
  policy: Policy = DEFAULT_POLICY,
): Promise<PoolEvent[]> {
  const span = Math.max(policy.windowMinutes, policy.fuzzyWindowMinutes) * 2;
  const at = new Date(candidate.occurredAt).getTime();
  const from = new Date(at - span * 60000).toISOString();
  const to = new Date(at + span * 60000).toISOString();
  const hh = q(candidate.householdId);

  const queries: string[] = [
    `transaction_events?household_id=eq.${hh}&occurred_at=gte.${q(from)}` +
      `&occurred_at=lte.${q(to)}&select=${EVENT_COLS}`,
  ];
  if (candidate.sourceEventId) {
    queries.push(
      `transaction_events?source=eq.${q(candidate.source)}` +
        `&source_event_id=eq.${q(candidate.sourceEventId)}&select=${EVENT_COLS}`,
    );
  }
  if (candidate.externalRef) {
    queries.push(
      `transaction_events?household_id=eq.${hh}&external_ref=eq.${q(candidate.externalRef)}` +
        `&select=${EVENT_COLS}`,
    );
  }
  const fp = fingerprintOf(candidate);
  if (fp) {
    queries.push(
      `transaction_events?household_id=eq.${hh}&source=eq.${q(candidate.source)}` +
        `&fingerprint=eq.${q(fp)}&select=${EVENT_COLS}`,
    );
  }

  const seen = new Map<string, PoolEvent>();
  for (const path of queries) {
    for (const r of await db.select(path)) {
      const e = toStored(r);
      if (!seen.has(e.id)) seen.set(e.id, e);
    }
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// The expense a created transaction becomes
// ---------------------------------------------------------------------------

/**
 * buildExpenseRow() with the things only the engine knows applied on top:
 * the event's own confidence rather than a hardcoded "notified", a refund's
 * negative sign, and the transfer flags.
 *
 * `expenses.amount_orig` carries no positivity constraint, which is what
 * lets a refund be the same shape of row as a purchase. Representing it as a
 * negative expense keeps every existing total, filter and chart correct with
 * no special case: a refund simply subtracts.
 */
export function buildReconciledExpense(
  ctx: ImportContext,
  tx: NormalizedTransaction,
  candidate: CandidateEvent,
  accounts: readonly AccountRef[],
  categoryOverride?: CategoryOverride,
): { row: Row; category: { category: string; source: string; matched: string | null } } {
  const { row, category } = buildExpenseRow(
    ctx,
    tx,
    { sourceProvider: candidate.source, accountId: candidate.accountId },
    categoryOverride,
  );
  const out: Row = { ...row };

  out.verification = candidate.confidence;
  if (candidate.accountId) out.account_id = candidate.accountId;

  // reducesSpending(), not spendEffect() === "refund": cashback has its own
  // effect so it stays distinguishable from a shop refund, and comparing
  // against one value silently stopped negating it.
  if (reducesSpending(candidate.kind, candidate.direction)) {
    out.amount_orig = -Math.abs(Number(out.amount_orig));
    out.amount_eur = -Math.abs(Number(out.amount_eur));
    if (out.merchant_amount != null) {
      out.merchant_amount = -Math.abs(Number(out.merchant_amount));
    }
  }

  out.is_transfer = isTransferKind(candidate.kind);
  out.counterpart_account_id =
    counterpartAccountId(candidate.kind, candidate.accountId, accounts, candidate.merchantRaw);

  return { row: out, category };
}

/** The household's accounts, for working out what a repayment pays off. */
export async function loadAccounts(db: Db, householdId: string): Promise<AccountRef[]> {
  try {
    const rows = await db.select(
      `accounts?household_id=eq.${q(householdId)}` +
        `&select=id,household_id,settles_to_account_id,kind,active,label`,
    );
    return rows.map((r) => ({
      id: String(r.id),
      householdId: String(r.household_id),
      settlesToAccountId:
        r.settles_to_account_id == null ? null : String(r.settles_to_account_id),
      // `kind` and `active` are what let an ATM withdrawal find the cash
      // account it moves money into.
      kind: r.kind == null ? undefined : String(r.kind),
      active: r.active !== false,
      // The recipient a transfer names is a NAME, not an id, so the labels
      // are what decide whether it moved between the household's own
      // accounts or left the household entirely.
      label: r.label == null ? null : String(r.label),
    }));
  } catch {
    // Only affects counterpart attribution, never whether money is counted.
    return [];
  }
}

// ---------------------------------------------------------------------------
// The whole thing
// ---------------------------------------------------------------------------

const isUniqueViolation = (e: unknown): boolean =>
  /23505|duplicate key|already exists/i.test(e instanceof Error ? e.message : String(e));

/**
 * Reconciles one observation and writes whatever the decision calls for.
 *
 * The caller still owns its own ledger row (the email importer claims a
 * message before it ever gets here), so this function is responsible only
 * for the events table and the expense.
 */
export async function reconcileTransaction(
  db: Db,
  ctx: ImportContext,
  tx: NormalizedTransaction,
  input: ReconcileInput,
  categoryOverride?: CategoryOverride,
  policy: Policy = DEFAULT_POLICY,
): Promise<ReconcileOutcome> {
  try {
    const occurredAt = new Date(
      tx.occurredAt ?? tx.receivedAt ?? ctx.now.toISOString(),
    ).toISOString();
    const candidate = buildCandidate(ctx, tx, input, occurredAt);

    const pool = await loadPool(db, candidate, policy);
    let decision: Decision = reconcile(candidate, pool, policy);

    // --- resume our own unfinished work ------------------------------------
    // An event with no expense and no review flag is the first half of an
    // import that crashed. Re-deciding WITHOUT it and then completing that
    // row is what makes a retry finish the job instead of skipping it.
    let existingEventId: string | null = null;
    // Captured into a const: `decision` is reassigned below, so TypeScript
    // cannot narrow it inside this block on its own.
    const firstPass = decision;
    if (firstPass.action === "duplicate") {
      const prior = pool.find((e) => e.id === firstPass.eventId);
      if (!prior) return { status: "duplicate", eventId: firstPass.eventId };
      const settled = prior.expenseId !== null || prior.needsReview;
      const ageMinutes = prior.createdAt
        ? (ctx.now.getTime() - new Date(prior.createdAt).getTime()) / 60000
        : Number.POSITIVE_INFINITY;
      const safeToResume = input.holdsLock === true || ageMinutes >= policy.resumeAfterMinutes;
      if (!settled && safeToResume) {
        existingEventId = prior.id;
        decision = reconcile(candidate, pool.filter((e) => e.id !== prior.id), policy);
      } else {
        // Either finished work waiting on a person, or possibly another
        // worker's import still in flight. Neither is ours to complete.
        return { status: "duplicate", eventId: prior.id };
      }
    }

    // --- write the event first, unlinked -----------------------------------
    const eventRow = buildEventRow(candidate, decision, {
      merchantAmount: tx.merchantAmount ?? null,
      payload: input.payload ?? null,
    });
    const unlinked: Row = { ...eventRow, expense_id: null };

    let eventId: string | null = existingEventId;
    if (existingEventId) {
      await db.patch(`transaction_events?id=eq.${q(existingEventId)}`, unlinked);
    } else {
      try {
        const ins = await db.insert("transaction_events", unlinked);
        eventId = ins[0]?.id ? String(ins[0].id) : null;
      } catch (e) {
        // Another worker won the race between loadPool and here. The unique
        // index is the authority; our in-memory check was only an optimisation.
        if (isUniqueViolation(e)) {
          // The unique index is the authority; the in-memory check above is
          // only an optimisation. Report the row that won, so the caller can
          // point its ledger at something real.
          const won = candidate.sourceEventId
            ? await db.select(
                `transaction_events?source=eq.${q(candidate.source)}` +
                  `&source_event_id=eq.${q(candidate.sourceEventId)}&select=id&limit=1`,
              ).catch(() => [] as Row[])
            : [];
          return { status: "duplicate", eventId: won[0]?.id ? String(won[0].id) : "" };
        }
        throw e;
      }
    }

    if (decision.action === "review") {
      return {
        status: "held",
        eventId,
        reason: decision.reason,
        suggestedExpenseId: decision.suggestedExpenseId,
      };
    }

    // --- a reversal mirrors the row it undoes -------------------------------
    //
    // Deliberately NOT a fresh conversion. The cancellation mail states the
    // merchant's amount only, and converting that at today's rate would
    // reverse a different number from the one that was taken -- leaving the
    // pair not quite netting to zero, forever. Copying amount_eur,
    // amount_orig, currency and rate_used from the original and negating
    // them is exact, and leaves the original row untouched.
    if (decision.action === "reverse") {
      const target = (await db.select(
        `expenses?id=eq.${q(decision.targetExpenseId)}` +
          `&select=id,amount_orig,currency,amount_eur,rate_used,category,note,` +
          `account_id,payer,kind,merchant_amount,merchant_currency`,
      ))[0];
      if (!target) {
        if (eventId) {
          await db.patch(`transaction_events?id=eq.${q(eventId)}`, {
            needs_review: true, review_reason: "reversal_target_not_found",
            match_method: null, reverses_expense_id: null,
          });
        }
        return {
          status: "held", eventId,
          reason: "reversal_target_not_found", suggestedExpenseId: null,
        };
      }

      const occurred = new Date(candidate.occurredAt).toISOString();
      const row: Row = {
        household_id: ctx.householdId,
        amount_orig: -Math.abs(Number(target.amount_orig)),
        currency: target.currency,
        amount_eur: -Math.abs(Number(target.amount_eur)),
        rate_used: target.rate_used,
        kind: target.kind,
        payer: target.payer,
        // Same category as the purchase, so the reversal lands in the same
        // bucket it is cancelling out rather than in "other".
        category: target.category,
        note: ("Cancelled: " + String(target.note ?? "")).slice(0, 60),
        spent_on: calendarDayIn(occurred, ctx.timezone ?? DEFAULT_TIMEZONE),
        created_by: ctx.userId,
        merchant_amount: target.merchant_amount == null
          ? null
          : -Math.abs(Number(target.merchant_amount)),
        merchant_currency: target.merchant_currency,
        had_currency_conversion: target.merchant_currency != null,
        amount_authority: "reversal_of_original",
        source_provider: candidate.source,
        occurred_at: occurred,
        account_id: target.account_id,
        verification: candidate.confidence,
        is_transfer: false,
      };
      const inserted = await db.insert("expenses", row);
      const expenseId = inserted[0]?.id ? String(inserted[0].id) : null;
      if (eventId) {
        await db.patch(`transaction_events?id=eq.${q(eventId)}`, {
          expense_id: expenseId,
          reverses_expense_id: decision.targetExpenseId,
        });
      }
      return {
        status: "imported",
        expenseId,
        eventId,
        category: String(target.category),
        categoryFallback: false,
      };
    }

    // --- then the ledger ----------------------------------------------------
    if (decision.action === "create") {
      const accounts = await loadAccounts(db, ctx.householdId);

      // A transfer that names a recipient the household has no account for
      // is ambiguous in a way that matters: treating it as a transfer hides
      // real money leaving, and treating it as spending counts a move
      // between your own accounts as consumption. Only a person knows which.
      if (candidate.kind === "transfer" &&
          counterpartAccountId(
            candidate.kind, candidate.accountId, accounts, candidate.merchantRaw,
          ) === null) {
        if (eventId) {
          await db.patch(`transaction_events?id=eq.${q(eventId)}`, {
            needs_review: true,
            review_reason: "transfer_destination_unknown",
            match_method: null,
          });
        }
        return {
          status: "held", eventId,
          reason: "transfer_destination_unknown", suggestedExpenseId: null,
        };
      }

      // An ambiguous recurring match. The charge looks very much like the
      // payment an active subscription is waiting for -- same account, same
      // currency, the expected amount, on the expected day -- but under a
      // merchant the rule does not know.
      //
      // Held rather than linked, because linking would be a guess about
      // money and §2.4 is explicit that an ambiguous match is parked. Held
      // rather than created, because creating it silently is how a
      // subscription ends up recorded twice under two names.
      if (candidate.kind === "purchase") {
        const ambiguous = recurringAmbiguity({
          accountId: candidate.accountId,
          merchantRaw: candidate.merchantRaw,
          amount: Math.abs(Number(candidate.amount.value)),
          currency: candidate.amount.currency,
          occurredAt: candidate.occurredAt,
        }, await loadExpectations(db, ctx.householdId));
        if (ambiguous && eventId) {
          await db.patch(`transaction_events?id=eq.${q(eventId)}`, {
            needs_review: true,
            review_reason: "recurring_candidate",
            match_method: null,
          });
          return {
            status: "held", eventId,
            reason: "recurring_candidate", suggestedExpenseId: null,
          };
        }
      }

      const { row, category } = buildReconciledExpense(
        ctx, tx, candidate, accounts, categoryOverride,
      );
      const inserted = await db.insert("expenses", row);
      const expenseId = inserted[0]?.id ? String(inserted[0].id) : null;
      if (eventId && expenseId) {
        await db.patch(`transaction_events?id=eq.${q(eventId)}`, { expense_id: expenseId });
      }
      return {
        status: "imported",
        expenseId,
        eventId,
        category: category.category,
        categoryFallback: category.source === "fallback",
      };
    }

    // Every other action returned above; this is the link case. Asserted
    // rather than assumed, so a new Decision variant cannot slip through as
    // a silent no-op.
    if (decision.action !== "link") {
      return { status: "failed", reason: "unreachable_decision" };
    }
    const expenseId = decision.expenseId;
    const existing = await db.select(
      `expenses?id=eq.${q(expenseId)}&select=id,household_id,verification,manual_overrides`,
    );
    const target = existing[0];
    if (!target) {
      // The expense vanished between the pool load and now. Leave the event
      // unlinked and flag it rather than inventing a second ledger row.
      if (eventId) {
        await db.patch(`transaction_events?id=eq.${q(eventId)}`, {
          needs_review: true, review_reason: "ambiguous_candidates", match_method: null,
        });
      }
      return {
        status: "held", eventId,
        reason: "ambiguous_candidates", suggestedExpenseId: null,
      };
    }

    const accounts = await loadAccounts(db, ctx.householdId);
    const proposed = buildReconciledExpense(ctx, tx, candidate, accounts, categoryOverride).row;
    const { patch, upgraded } = expenseCorrection(
      candidate,
      {
        id: String(target.id),
        householdId: String(target.household_id),
        verification: target.verification == null ? null : String(target.verification),
        manualOverrides: Array.isArray(target.manual_overrides)
          ? (target.manual_overrides as string[])
          : [],
      },
      {
        amount_orig: Number(proposed.amount_orig),
        currency: String(proposed.currency),
        amount_eur: Number(proposed.amount_eur),
        rate_used: Number(proposed.rate_used),
        spent_on: String(proposed.spent_on),
        occurred_at: String(proposed.occurred_at),
        occurred_at_source: proposed.occurred_at_source == null
          ? undefined : String(proposed.occurred_at_source),
        account_id: candidate.accountId,
      },
      {
        counterpartAccountId: counterpartAccountId(
          candidate.kind, candidate.accountId, accounts, candidate.merchantRaw,
        ),
      },
    );

    if (Object.keys(patch).length) {
      await db.patch(`expenses?id=eq.${q(expenseId)}`, patch, "return=minimal");
    }
    if (eventId) {
      await db.patch(`transaction_events?id=eq.${q(eventId)}`, { expense_id: expenseId });
    }
    return { status: "linked", expenseId, eventId, upgraded };
  } catch (e) {
    return { status: "failed", reason: safeError(e) };
  }
}

/** Re-exported so callers need only this module to use the engine. */
export { normalizeMerchant, perEur };
