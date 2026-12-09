// Recurring rules, as the reconciliation engine sees them.
//
// The engine knows nothing about subscriptions, and it should not: its job
// is to decide whether two observations are one transaction. This module
// adds one narrow question on top of that:
//
//   a charge the engine is about to record as NEW looks very much like the
//   payment an active subscription is waiting for, except that the merchant
//   is not the one the rule knows.
//
// "NETFLIX.COM" is expected on the 4th; "NETFLIX INTL BV" arrives on the
// 4th, on the same account, for exactly the expected amount. Linking them
// automatically would be a guess about money, and ROADMAP §2.4 is explicit
// that an ambiguous match is parked rather than merged. So it goes to the
// review queue a person already looks at, with a reason of its own.
//
// ---------------------------------------------------------------------------
// WHAT THIS MODULE DELIBERATELY DOES NOT DO
// ---------------------------------------------------------------------------
//
//   * No date arithmetic. `next_expected_on` is read from the
//     `recurring_expectations` view, because Postgres already does month
//     arithmetic correctly and a second hand-written copy is how two answers
//     drift apart.
//   * No merchant normaliser of its own. It uses the engine's, which is the
//     same one `transaction_events.merchant_norm` is already written with.
//   * It never links, writes an expense, or creates a rule. Its whole output
//     is "this one should be looked at, and here is which rule".

// `q` and `Db` come from import-core.ts rather than rest.ts on purpose:
// rest.ts reads Deno.env at module load, which makes it unimportable from a
// Node test however the test stubs Deno afterwards — ES imports are
// evaluated before any test body runs.
import { normalizeMerchant } from "./reconciliation.ts";
import { q, type Db } from "./import-core.ts";

/** A row of `public.recurring_expectations`. */
export type Expectation = {
  rule_id: string;
  household_id: string;
  account_id: string | null;
  merchant_norm: string;
  label: string;
  currency: string;
  cadence: string;
  amount_mode: string;
  expected_amount: number | string;
  tolerance_pct: number | string | null;
  status: string;
  next_expected_on: string | null;
  ends_on: string | null;
};

/**
 * How far from the expected day a charge may fall and still be the one the
 * rule is waiting for.
 *
 * Wider than the "is it late" grace period, and on purpose: this decides
 * whether to ASK a person, not whether to act. A few extra questions in a
 * queue is a much cheaper mistake than a missed one.
 */
const WINDOW_DAYS: Record<string, number> = {
  weekly: 3,
  fortnightly: 4,
  monthly: 6,
  quarterly: 10,
  yearly: 14,
};

const DEFAULT_TOLERANCE_PCT = 5;

function dayDiff(a: string, b: string): number | null {
  const ta = Date.parse(a.slice(0, 10) + "T00:00:00Z");
  const tb = Date.parse(b.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null;
  return Math.round((tb - ta) / 86400000);
}

function withinTolerance(a: number, b: number, pct: number): boolean {
  if (!(a > 0) || !(b > 0)) return false;
  return Math.abs(a - b) <= Math.max(a, b) * (pct / 100);
}

export type RecurringAmbiguity = {
  ruleId: string;
  label: string;
  expectedOn: string;
  expectedAmount: number;
};

/**
 * Whether an incoming charge is an ambiguous match for a recurring rule.
 *
 * Every condition below exists to keep the queue quiet:
 *
 *   * `amount_mode` must be `fixed`. On a variable rule the amount carries
 *     no information, so an amount coincidence means nothing and every bill
 *     of roughly the right size would be queued.
 *   * The merchant must DIFFER. If it matches, this is the rule's ordinary
 *     charge and there is nothing ambiguous about it.
 *   * Same account and same currency. A €13.99 charge on a different account
 *     is a different payment.
 *   * Inside the window around the expected day. Without this, every charge
 *     of a common amount would be queued for ever.
 *
 * Returns the single best candidate — the rule whose expected day is nearest
 * — or null. One question is answerable; five about the same charge are not.
 */
export function recurringAmbiguity(
  charge: {
    accountId: string | null;
    merchantRaw: string | null;
    amount: number;
    currency: string;
    occurredAt: string;
  },
  expectations: Expectation[],
): RecurringAmbiguity | null {
  if (!charge.accountId || !(charge.amount > 0)) return null;
  const merchant = normalizeMerchant(charge.merchantRaw);
  const day = charge.occurredAt.slice(0, 10);
  const currency = String(charge.currency || "").toUpperCase();

  let best: RecurringAmbiguity | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const e of expectations) {
    if (e.status !== "active") continue;
    if (e.amount_mode !== "fixed") continue;
    if (!e.next_expected_on) continue;
    if (e.account_id !== charge.accountId) continue;
    if (String(e.currency || "").toUpperCase() !== currency) continue;
    // A rule past its own end is not waiting for anything.
    if (e.ends_on && day > e.ends_on) continue;
    // The same merchant is not ambiguous; it is simply the charge.
    if (e.merchant_norm && merchant && e.merchant_norm === merchant) continue;
    // Neither is a charge with no description at all: there is nothing to be
    // ambiguous ABOUT, and queueing it would ask a question with no answer.
    if (!merchant) continue;

    const expected = Number(e.expected_amount);
    const pct = e.tolerance_pct == null ? DEFAULT_TOLERANCE_PCT : Number(e.tolerance_pct);
    if (!withinTolerance(charge.amount, expected, pct)) continue;

    const distance = dayDiff(e.next_expected_on, day);
    if (distance === null) continue;
    const window = WINDOW_DAYS[e.cadence] ?? WINDOW_DAYS.monthly;
    if (Math.abs(distance) > window) continue;

    if (Math.abs(distance) < bestDistance) {
      bestDistance = Math.abs(distance);
      best = {
        ruleId: e.rule_id,
        label: e.label,
        expectedOn: e.next_expected_on,
        expectedAmount: expected,
      };
    }
  }
  return best;
}

/**
 * The household's live expectations.
 *
 * Read from the view rather than the table, so the next expected date is
 * Postgres's answer and not a second implementation of it. Failure is
 * swallowed to an empty list on purpose: a project that has not applied the
 * Phase 6b migration must still be able to import transactions, and losing
 * an optional review hint is a far smaller fault than refusing the import.
 */
export async function loadExpectations(
  db: Db,
  householdId: string,
): Promise<Expectation[]> {
  try {
    const rows = await db.select(
      `recurring_expectations?household_id=eq.${q(householdId)}` +
        `&status=eq.active&select=rule_id,household_id,account_id,merchant_norm,` +
        `label,currency,cadence,amount_mode,expected_amount,tolerance_pct,status,` +
        `next_expected_on,ends_on`,
    );
    return rows as unknown as Expectation[];
  } catch {
    return [];
  }
}
