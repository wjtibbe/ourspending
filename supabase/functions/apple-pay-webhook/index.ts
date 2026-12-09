// Supabase Edge Function: Apple Pay payments from an iPhone Shortcut.
//
// Deploy with "Verify JWT" OFF — a Shortcut cannot present a user JWT.
// Authenticity comes from a per-person bearer token instead.
//
//   supabase functions deploy apple-pay-webhook --no-verify-jwt
//
// ---------------------------------------------------------------------------
// TRUST RULES
// ---------------------------------------------------------------------------
//  1. The token identifies the person. NOTHING in the body does — no user id,
//     no household id, no account id. A payload that could name its own
//     household would let anyone with one token write into any other.
//  2. The token is matched against a stored SHA-256 digest in constant time,
//     and a disabled connection is refused before the body is read.
//  3. The household and payer slot are re-derived from that user's CURRENT
//     profile by import-core, never taken from the request.
//  4. The currency is never assumed. A payload that does not state one
//     unambiguously is refused with a reason the Shortcut can display.
//  5. Nothing sensitive is logged: no token, no merchant, no amount.
//  6. The device's event id (or a deterministic digest of the payload) is the
//     idempotency key, so a Shortcut that retries cannot double-count.
//  7. 200 once the event is durably recorded, so the device stops retrying
//     something already accounted for; 4xx only for something retrying will
//     never fix.

import { db, q } from "../_shared/rest.ts";
import {
  derivePayloadId, parseApplePayPayload, sha256Hex, timingSafeEqualHex,
  tokenFromRequest, normalizeWalletName,
  type ApplePayPayload,
} from "../_shared/apple-pay-core.ts";
import {
  classifyForEngine, isContextFailure, resolveImportContext, safeError,
  type Row,
} from "../_shared/import-core.ts";
import { reconcileEnabled, reconcileTransaction } from "../_shared/reconcile-import.ts";
import { categorizeTransaction } from "../_shared/merchant-categorization.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, x-ourspending-token",
  "access-control-allow-methods": "POST, OPTIONS",
};

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...CORS },
  });

/** Records the outcome on the connection, for the health indicator. */
async function mark(connectionId: string, patch: Row): Promise<void> {
  await db.patch(`apple_pay_connections?id=eq.${q(connectionId)}`, patch, "return=minimal")
    .catch(() => {});
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const url = new URL(req.url);

  // --- 1. who is this -------------------------------------------------------
  const token = tokenFromRequest(req.headers, url);
  if (!token) return json(401, { error: "missing_token" });

  let connection: Row | undefined;
  try {
    const digest = await sha256Hex(token);
    const rows = await db.select(
      `apple_pay_connections?token_sha256=eq.${q(digest)}` +
        `&select=id,user_id,enabled,token_sha256&limit=1`,
    );
    // Constant-time even though the lookup was by equality: the comparison
    // below is what the code promises, and a future change to a prefix
    // lookup must not silently become timing-dependent.
    connection = rows.find((r) =>
      timingSafeEqualHex(String(r.token_sha256), digest)
    );
  } catch (e) {
    console.error("apple_pay lookup failed:", safeError(e));
    return json(503, { error: "unavailable" });
  }
  if (!connection) return json(401, { error: "invalid_token" });
  if (connection.enabled === false) return json(403, { error: "disabled" });

  const connectionId = String(connection.id);
  const userId = String(connection.user_id);

  // --- 2. the payload -------------------------------------------------------
  let payload: ApplePayPayload;
  let rawText = "";
  try {
    rawText = await req.text();
    payload = rawText ? JSON.parse(rawText) : {};
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new Error("not_an_object");
    }
  } catch {
    await mark(connectionId, { last_error: "bad_json" });
    return json(400, { error: "bad_json", hint: "Send a JSON object body." });
  }

  // A connection test: proves the token and the URL work without writing
  // anything. Setting a Shortcut up is fiddly, and a way to check it before
  // standing in a shop is worth one branch.
  if (payload.test === true || url.searchParams.get("test") === "1") {
    await mark(connectionId, { last_error: null });
    return json(200, { ok: true, test: true, message: "Token accepted." });
  }

  const now = new Date();
  const fallbackId = await derivePayloadId(payload, userId, now);
  const parsed = parseApplePayPayload(payload, fallbackId, now);
  if (!parsed.ok) {
    // 400, not 500: retrying an unreadable payload will never help, and a
    // Shortcut that keeps retrying is one that keeps failing silently.
    await mark(connectionId, { last_error: parsed.reason, failure_count: 1 });
    return json(400, {
      error: parsed.reason,
      detail: parsed.detail,
      hint: HINTS[parsed.reason],
    });
  }

  // --- 3. context, account and card ----------------------------------------
  const ctx = await resolveImportContext(db, userId, now);
  if (isContextFailure(ctx)) {
    await mark(connectionId, { last_error: ctx.error });
    return json(409, { error: ctx.error });
  }

  const classification = classifyForEngine(parsed.transaction);
  if (classification.action === "skip") {
    await mark(connectionId, { last_error: classification.reason });
    return json(400, { error: classification.reason });
  }

  // The Wallet card name is the whole mapping from a tap to an account. It
  // is matched against account_cards.wallet_card_name, which is unique
  // project-wide precisely so this lookup is never ambiguous.
  let accountId: string | null = null;
  let cardId: string | null = null;
  try {
    const wanted = normalizeWalletName(parsed.cardName);
    const cards = await db.select(
      `account_cards?wallet_card_name=eq.${q(wanted)}` +
        `&active=is.true&select=id,account_id&limit=2`,
    );
    if (cards.length === 1) {
      cardId = String(cards[0].id);
      const accounts = await db.select(
        `accounts?id=eq.${q(String(cards[0].account_id))}` +
          `&household_id=eq.${q(ctx.householdId)}&select=id&limit=1`,
      );
      accountId = accounts[0]?.id ? String(accounts[0].id) : null;
    }
  } catch {
    // An unmapped card is not a failure: the event is still recorded, and
    // the engine holds it for review rather than losing it.
  }

  // --- 4. into the engine ---------------------------------------------------
  if (!reconcileEnabled()) {
    // The engine is the ONLY path for Apple Pay. The legacy importer has no
    // confidence ladder, so an `observed` tap would become a settled-looking
    // expense that a later Wise email would duplicate. Refusing is better
    // than writing something that has to be cleaned up by hand.
    await mark(connectionId, { last_error: "reconcile_disabled" });
    return json(503, {
      error: "reconcile_disabled",
      hint: "Apple Pay needs the reconciliation engine. Ask the household " +
        "owner to switch it on in the app's settings.",
    });
  }

  const categorization = await categorizeTransaction(db, {
    householdId: ctx.householdId,
    merchant: parsed.transaction.merchant,
    subject: null,
    categoryInput: parsed.transaction.categoryInput,
    allowed: ctx.allowed,
    aiClassifier: null,
  });

  const outcome = await reconcileTransaction(db, ctx, parsed.transaction, {
    source: "apple_pay",
    sourceEventId: parsed.eventId,
    // A tap, not a settlement. The bottom of the ladder, so a later Wise
    // email or statement line upgrades this same expense.
    confidence: "observed",
    kind: "purchase",
    accountId,
    cardId,
    payload: { card: parsed.cardName },
  }, {
    category: categorization.category,
    source: categorization.provenance,
    matched: categorization.matched,
  });

  if (outcome.status === "failed") {
    await mark(connectionId, { last_error: outcome.reason, failure_count: 1 });
    // 503 so the Shortcut retries: the event id is deterministic, so a retry
    // completes the import rather than repeating it.
    return json(503, { error: "import_failed" });
  }

  await mark(connectionId, {
    last_event_at: now.toISOString(),
    last_error: null,
    failure_count: 0,
  });

  return json(200, {
    ok: true,
    status: outcome.status,
    // Enough for the Shortcut to show a useful notification, and nothing
    // that would be sensitive in a notification someone else can see.
    needsReview: outcome.status === "held",
    cardMapped: accountId !== null,
  });
});

const HINTS: Record<string, string> = {
  missing_amount: "The Shortcut sent no readable amount. Check the Amount field.",
  ambiguous_currency:
    "The amount used a symbol that means more than one currency (like $). " +
    "Add a 'currency' field with a three-letter code, e.g. COP.",
  unknown_currency:
    "No currency could be determined. Add a 'currency' field with a " +
    "three-letter code, e.g. EUR.",
  missing_card: "The Shortcut sent no card name. Add a 'card' field.",
  bad_timestamp: "The date could not be read. Send an ISO 8601 date, or omit it.",
};
