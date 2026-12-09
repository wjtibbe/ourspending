// Supabase Edge Function: bank statement import.
//
// Deploy WITH JWT verification (the default): this is called from the app by
// a signed-in person, and the household is derived from that session rather
// than from anything in the request.
//
// ---------------------------------------------------------------------------
// TWO CALLS, ONE FILE
// ---------------------------------------------------------------------------
//   1. { mode: "preview", text, accountId, … }
//      Parses in memory, reconciles as a DRY RUN, and returns what WOULD
//      happen — new / matched / duplicate / review — plus the normalised
//      transactions. Nothing is written.
//
//   2. { mode: "commit", transactions, accountId, … }
//      Takes back the normalised transactions the preview returned and
//      writes them.
//
// The raw file therefore crosses the wire ONCE, is parsed in memory, and is
// never stored anywhere — not in a bucket, not in a table, not in a log. The
// commit carries only normalised rows, which also means the person approved
// exactly what gets written rather than something re-parsed afterwards.
//
// ---------------------------------------------------------------------------
// TRUST RULES
// ---------------------------------------------------------------------------
//  1. The user comes from the verified JWT. No user or household id is ever
//     read from the body.
//  2. The target account must belong to THAT user's household; an account id
//     from another household is refused, not silently ignored.
//  3. Statements are `settled`, the top of the confidence ladder, so they
//     upgrade and correct what the phone and the email already recorded.
//  4. Nothing is imported until a person has seen the preview.
//  5. Nothing sensitive is logged: no file content, no merchant, no amount.

import { db, q } from "../_shared/rest.ts";
import {
  classifyStatementKind, parseStatement, statementEventId,
  type ColumnMapping, type StatementTransaction,
} from "../_shared/statement-core.ts";
import {
  isContextFailure, resolveImportContext, safeError, type NormalizedTransaction,
} from "../_shared/import-core.ts";
import { reconcileEnabled, reconcileTransaction } from "../_shared/reconcile-import.ts";
import { reconcile, type StoredEvent } from "../_shared/reconciliation.ts";
import { loadPool, buildCandidate } from "../_shared/reconcile-import.ts";
import { categorizeTransaction } from "../_shared/merchant-categorization.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, apikey",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", ...CORS },
  });

/** The shape the preview returns and the commit takes back. */
type WireTransaction = StatementTransaction & { eventId: string; kind: string };

type Outcome = "new" | "matched" | "duplicate" | "review" | "skipped";

function toNormalized(
  tx: StatementTransaction,
  kind: string,
): NormalizedTransaction {
  const magnitude = Math.abs(tx.amount);
  return {
    externalRef: tx.bankRef,
    // Booked at the start of the day: a statement gives a date, not a time,
    // and inventing a time would put a purchase in the wrong window.
    occurredAt: tx.bookedOn + "T00:00:00.000Z",
    direction: tx.amount < 0 ? "out" : "in",
    status: "completed",
    kind: kind as NormalizedTransaction["kind"],
    amount: { value: magnitude, currency: tx.currency.toUpperCase() },
    merchantAmount: tx.originalAmount != null && tx.originalCurrency
      ? { value: Math.abs(tx.originalAmount), currency: tx.originalCurrency }
      : undefined,
    merchant: tx.counterparty || tx.description || null,
    categoryInput: { description: tx.counterparty || tx.description || "" },
    sourceMetadata: {
      template: "statement",
      bank_ref: tx.bankRef,
      type_code: tx.typeCode,
      exchange_rate: tx.exchangeRate,
      value_date: tx.valueOn,
    },
  };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  // --- who ------------------------------------------------------------------
  const auth = req.headers.get("authorization") ?? "";
  const jwt = auth.replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return json(401, { error: "missing_token" });

  let userId: string;
  try {
    // The JWT is verified by the platform before this runs; the subject is
    // the only thing read from it.
    const payload = JSON.parse(atob(jwt.split(".")[1]));
    userId = String(payload.sub ?? "");
    if (!userId) throw new Error("no_sub");
  } catch {
    return json(401, { error: "invalid_token" });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "bad_json" });
  }

  const now = new Date();
  const ctx = await resolveImportContext(db, userId, now);
  if (isContextFailure(ctx)) return json(409, { error: ctx.error });

  // --- the account ----------------------------------------------------------
  const accountId = String(body.accountId ?? "");
  if (!accountId) return json(400, { error: "no_account" });
  const accounts = await db.select(
    `accounts?id=eq.${q(accountId)}&household_id=eq.${q(ctx.householdId)}` +
      `&select=id,currency,label&limit=1`,
  );
  if (!accounts.length) {
    // Refused, not ignored: importing a statement into no account at all
    // would attribute real settled money to nothing.
    return json(403, { error: "account_not_in_household" });
  }
  const accountCurrency = String(accounts[0].currency ?? "EUR").toUpperCase();

  const mode = String(body.mode ?? "preview");

  // =========================================================================
  //  PREVIEW — parse, dry-run, return what would happen
  // =========================================================================
  if (mode === "preview") {
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) return json(400, { error: "empty_file" });
    if (text.length > 8_000_000) return json(413, { error: "file_too_large" });

    const parsed = parseStatement(text, {
      mapping: body.mapping as ColumnMapping | undefined,
      currency: accountCurrency,
    });
    if (!parsed.ok) {
      return json(422, {
        error: parsed.reason, detail: parsed.detail, format: parsed.format,
      });
    }

    const rows: Array<WireTransaction & { outcome: Outcome; reason?: string }> = [];
    const counts: Record<Outcome, number> = {
      new: 0, matched: 0, duplicate: 0, review: 0, skipped: 0,
    };

    // The pool is loaded ONCE and extended as the dry run proceeds, so two
    // lines in the same file that would match each other are seen.
    const seenIds = new Set<string>();
    let pool: StoredEvent[] = [];
    let poolLoaded = false;

    for (const tx of parsed.transactions) {
      const kind = classifyStatementKind(tx);
      const eventId = await statementEventId(accountId, tx);
      const normalized = toNormalized(tx, kind);
      const candidate = buildCandidate(ctx, normalized, {
        source: "statement", sourceEventId: eventId, confidence: "settled",
        kind, accountId,
      }, normalized.occurredAt!);

      if (!poolLoaded) {
        pool = await loadPool(db, candidate);
        poolLoaded = true;
      }

      let outcome: Outcome;
      let reason: string | undefined;
      if (seenIds.has(eventId)) {
        // The same line twice inside ONE file.
        outcome = "duplicate";
        reason = "repeated_in_file";
      } else {
        const decision = reconcile(candidate, pool);
        outcome = decision.action === "duplicate"
          ? "duplicate"
          : decision.action === "link" || decision.action === "reverse"
          ? "matched"
          : decision.action === "review"
          ? "review"
          : "new";
        if (decision.action === "review") reason = decision.reason;
        if (decision.action === "duplicate") reason = decision.reason;
      }
      seenIds.add(eventId);
      counts[outcome]++;
      rows.push({ ...tx, eventId, kind, outcome, reason });
    }

    return json(200, {
      ok: true,
      format: parsed.format,
      account: parsed.account,
      // The span this file covers, and whether the FILE said so or we worked
      // it out from the rows. The commit records it, which is what later
      // lets "imported and empty" be told apart from "never imported".
      period: parsed.period,
      counts,
      // Everything the commit needs, so the raw file never travels again.
      transactions: rows,
      engineEnabled: reconcileEnabled(),
    });
  }

  // =========================================================================
  //  COMMIT — write what the person approved
  // =========================================================================
  if (mode === "commit") {
    if (!reconcileEnabled()) {
      return json(503, {
        error: "reconcile_disabled",
        hint: "Statement import needs the reconciliation engine. Switch " +
          "RECONCILE_ENABLED on first.",
      });
    }
    const list = Array.isArray(body.transactions) ? body.transactions : [];
    if (!list.length) return json(400, { error: "nothing_to_commit" });
    if (list.length > 5000) return json(413, { error: "too_many_rows" });

    const results: Record<string, number> = {
      imported: 0, linked: 0, held: 0, duplicate: 0, failed: 0,
    };
    const failures: string[] = [];

    for (const raw of list as WireTransaction[]) {
      try {
        const kind = String(raw.kind || "purchase");
        const normalized = toNormalized(raw, kind);
        const categorization = await categorizeTransaction(db, {
          householdId: ctx.householdId,
          merchant: normalized.merchant,
          subject: null,
          categoryInput: normalized.categoryInput,
          allowed: ctx.allowed,
          aiClassifier: null,
        });
        const outcome = await reconcileTransaction(db, ctx, normalized, {
          source: "statement",
          sourceEventId: String(raw.eventId),
          confidence: "settled",
          kind: kind as never,
          accountId,
          externalRef: raw.bankRef ?? null,
          // Each line has its own id and the importer is single-threaded
          // here, so a crashed run is this run's own work to finish.
          holdsLock: true,
        }, {
          category: categorization.category,
          source: categorization.provenance,
          matched: categorization.matched,
        });
        results[outcome.status === "imported" ? "imported"
          : outcome.status === "linked" ? "linked"
          : outcome.status === "held" ? "held"
          : outcome.status === "duplicate" ? "duplicate" : "failed"]++;
        if (outcome.status === "failed") failures.push(outcome.reason);
      } catch (e) {
        // One bad line must never take down the rest of the statement.
        results.failed++;
        failures.push(safeError(e));
      }
    }

    // --- record that this period was imported -------------------------------
    //
    // Written AFTER the lines, and deliberately not inside a transaction with
    // them. The two failure modes are not equal: a coverage row with no
    // transactions behind it would claim a period had been checked when it
    // had not, which is the lie this table exists to prevent. Transactions
    // with no coverage row only means the dashboard understates coverage,
    // which another upload fixes.
    //
    // A failure here therefore does NOT fail the import: the money is
    // already correctly in the ledger, and refusing to report success would
    // invite a re-upload of a statement that has already been applied.
    let coverageRecorded = false;
    const period = body.period as { start?: string; end?: string; source?: string } | undefined;
    if (period && period.start && period.end && period.end >= period.start) {
      try {
        await db.insert("statement_imports", [{
          household_id: ctx.householdId,
          account_id: accountId,
          format: String(body.format ?? "unknown").slice(0, 40),
          period_start: period.start,
          period_end: period.end,
          period_source: period.source === "stated" ? "stated" : "inferred",
          line_count: list.length,
          new_count: results.imported,
          matched_count: results.linked,
          duplicate_count: results.duplicate,
          review_count: results.held,
          skipped_count: results.failed,
          imported_by: userId,
        }]);
        coverageRecorded = true;
      } catch {
        // Nothing sensitive to log, and nothing for the caller to retry.
        coverageRecorded = false;
      }
    }

    return json(200, {
      ok: true,
      results,
      // Said plainly rather than implied. If coverage was not recorded the
      // dashboard will keep showing the period as uncovered, and the person
      // should know that is a reporting gap and not a missing import.
      coverageRecorded,
      // Short, non-sensitive labels only.
      failures: failures.slice(0, 5),
    });
  }

  return json(400, { error: "unknown_mode" });
});
