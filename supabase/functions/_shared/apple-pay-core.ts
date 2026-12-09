// Apple Pay via iPhone Shortcuts — the pure half.
//
// An iPhone automation fires when a payment is made with Apple Pay and POSTs
// what the device knows to a webhook. This module turns that payload into the
// same NormalizedTransaction every other source produces, and owns the rules
// that must not be got wrong:
//
//   * the token identifies the person, and nothing in the body ever does;
//   * a currency is never assumed — an ambiguous one is reported, not
//     guessed, because converting at the wrong currency's rate is a silent
//     100x error on a Colombian purchase;
//   * the device's own event id is the idempotency key, so a Shortcut that
//     retries (and they do, on a flaky connection) cannot double-count;
//   * confidence is `observed`, the bottom of the ladder: a tap is not a
//     settlement, and a later Wise email or statement line upgrades the same
//     expense rather than creating a second one.
//
// ---------------------------------------------------------------------------
// WHAT APPLE SHORTCUTS ACTUALLY PROVIDES — verified vs assumed
// ---------------------------------------------------------------------------
// This distinction is load-bearing: a parser built on an assumed field looks
// finished and fails on the first real tap.
//
// VERIFIED (documented Shortcuts behaviour, independent of this project):
//   * A personal automation can be triggered by "Transaction" on iOS 17+,
//     with a chosen card, and can run without asking.
//   * Shortcuts can POST a JSON body to a URL with headers
//     ("Get Contents of URL"), which is all the transport this needs.
//   * Shortcuts has Current Date, and Dictionary/Text actions to build a body.
//
// ASSUMED, AND MUST BE CONFIRMED ON A REAL DEVICE (see APPLE_PAY_SETUP.md):
//   * Exactly which fields the Transaction trigger exposes to the automation,
//     and under what names. Reports vary by iOS version, and Apple documents
//     none of it as a stable contract.
//   * Whether the merchant name is available at all, or only the card.
//   * Whether the amount arrives as a formatted string ("€12,50", "COP
//     45.000") or a number, and whether a currency ever accompanies it.
//
// Everything below is therefore written to accept the SHAPES a Shortcut can
// plausibly produce and to refuse anything it cannot read, rather than to
// assume one. `parseApplePayPayload` returns a reason for every refusal so
// the device can show it during setup instead of failing silently.

import type { Money, NormalizedTransaction } from "./import-core.ts";

export type ApplePayRejection =
  | "missing_amount"
  | "ambiguous_currency"
  | "unknown_currency"
  | "missing_card"
  | "bad_timestamp";

export type ApplePayParse =
  | { ok: true; transaction: NormalizedTransaction; eventId: string; cardName: string }
  | { ok: false; reason: ApplePayRejection; detail: string };

/** What a Shortcut may send. Every field is optional: the device decides. */
export type ApplePayPayload = Record<string, unknown>;

const str = (v: unknown): string | null => {
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
};

/** First present key, so the Shortcut's exact field names need not be fixed. */
function pick(payload: ApplePayPayload, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = str(payload[k]);
    if (v !== null) return v;
  }
  return null;
}

// Symbols that mean exactly one currency. `$` is deliberately absent: it is
// USD, COP, CAD, AUD, MXN and more, and a Colombian purchase read as USD is
// wrong by a factor of about four thousand.
const UNAMBIGUOUS_SYMBOLS: Record<string, string> = {
  "€": "EUR",
  "£": "GBP",
  "₹": "INR",
  "₽": "RUB",
  "₺": "TRY",
  "₴": "UAH",
  "₩": "KRW",
  "₪": "ILS",
  "¥": "JPY",   // also CNY in principle; see AMBIGUOUS_SYMBOLS note below
};

// Symbols that genuinely name more than one currency. Seeing one of these
// WITHOUT an accompanying code is a refusal, never a guess.
const AMBIGUOUS_SYMBOLS = new Set(["$", "kr", "£?", "¢"]);

/**
 * The currency, or a refusal.
 *
 * An explicit three-letter code always wins — it is unambiguous by
 * construction. A symbol is accepted only when it names exactly one
 * currency. Nothing is inferred from the device's locale: the phone's region
 * says where its owner lives, not what they just paid in, and a holiday is
 * precisely when that gap appears.
 */
export function resolveCurrency(
  raw: string | null,
  explicit: string | null,
): { ok: true; code: string } | { ok: false; reason: ApplePayRejection; detail: string } {
  const code = (explicit ?? "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(code)) return { ok: true, code };

  const text = raw ?? "";
  const inline = text.toUpperCase().match(/\b([A-Z]{3})\b/);
  if (inline) return { ok: true, code: inline[1] };

  for (const sym of AMBIGUOUS_SYMBOLS) {
    if (text.includes(sym)) {
      return {
        ok: false,
        reason: "ambiguous_currency",
        detail: `symbol_${sym === "$" ? "dollar" : "ambiguous"}`,
      };
    }
  }
  for (const [sym, iso] of Object.entries(UNAMBIGUOUS_SYMBOLS)) {
    if (text.includes(sym)) return { ok: true, code: iso };
  }
  return { ok: false, reason: "unknown_currency", detail: "no_code_or_symbol" };
}

/**
 * The numeric amount from whatever the device sent.
 *
 * Reuses the same separator reasoning as the email parser, because the
 * hazard is identical: "45.000" is forty-five thousand pesos, not forty-five,
 * and reading it wrong is a 1000x error on a real purchase.
 */
export function parseAmount(raw: string | null): number | null {
  if (raw == null) return null;
  const cleaned = String(raw).replace(/[\s  ]/g, "");
  const m = cleaned.match(/-?\d[\d.,]*/);
  if (!m) return null;
  let sNum = m[0];
  const negative = sNum.startsWith("-");
  if (negative) sNum = sNum.slice(1);

  const lastDot = sNum.lastIndexOf(".");
  const lastComma = sNum.lastIndexOf(",");
  let normalised: string;
  if (lastDot >= 0 && lastComma >= 0) {
    // Both present: the LAST one is the decimal separator.
    const decimalAt = Math.max(lastDot, lastComma);
    normalised = sNum.slice(0, decimalAt).replace(/[.,]/g, "") + "." +
      sNum.slice(decimalAt + 1).replace(/[.,]/g, "");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const at = Math.max(lastDot, lastComma);
    const after = sNum.length - at - 1;
    normalised = after === 3
      // Exactly three digits after a single separator: a thousands group.
      ? sNum.replace(/[.,]/g, "")
      : sNum.slice(0, at).replace(/[.,]/g, "") + "." + sNum.slice(at + 1);
  } else {
    normalised = sNum;
  }
  const value = Number(normalised);
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

const AMOUNT_KEYS = ["amount", "value", "total", "price", "amountText"] as const;
const CURRENCY_KEYS = ["currency", "currencyCode", "iso", "currency_code"] as const;
const MERCHANT_KEYS = ["merchant", "merchantName", "payee", "name", "where"] as const;
const CARD_KEYS = ["card", "cardName", "paymentMethod", "wallet", "walletCard"] as const;
const TIME_KEYS = ["occurredAt", "date", "timestamp", "time"] as const;
const ID_KEYS = ["eventId", "id", "transactionId", "uuid"] as const;

/**
 * Turns a Shortcut's POST body into a transaction, or says why it cannot.
 *
 * `fallbackId` is used when the device sends no id of its own. It must be
 * stable for a given payload — the caller derives it from the body — because
 * it is the only thing stopping a retried POST becoming a second expense.
 */
export function parseApplePayPayload(
  payload: ApplePayPayload,
  fallbackId: string,
  now: Date,
): ApplePayParse {
  const amountRaw = pick(payload, AMOUNT_KEYS);
  const value = parseAmount(amountRaw);
  if (value === null || value === 0) {
    return { ok: false, reason: "missing_amount", detail: "no_numeric_amount" };
  }

  const currency = resolveCurrency(amountRaw, pick(payload, CURRENCY_KEYS));
  if (!currency.ok) return currency;

  // The card is what maps this payment to an account. Without it the event
  // cannot be attributed, and an unattributed `observed` event is of no use
  // to anyone.
  const cardName = pick(payload, CARD_KEYS);
  if (!cardName) {
    return { ok: false, reason: "missing_card", detail: "no_card_name" };
  }

  const whenRaw = pick(payload, TIME_KEYS);
  let occurredAt: string;
  if (whenRaw) {
    const d = new Date(whenRaw);
    if (isNaN(d.getTime())) {
      return { ok: false, reason: "bad_timestamp", detail: "unparseable_date" };
    }
    occurredAt = d.toISOString();
  } else {
    // The device fired as the payment happened, so the moment it arrived is
    // a good approximation -- and unlike a parsed field it always exists.
    occurredAt = now.toISOString();
  }

  const merchant = pick(payload, MERCHANT_KEYS);
  const amount: Money = { value: Math.abs(value), currency: currency.code };

  return {
    ok: true,
    eventId: pick(payload, ID_KEYS) ?? fallbackId,
    cardName,
    transaction: {
      externalRef: null,
      occurredAt,
      direction: "out",
      status: "completed",
      kind: "purchase",
      amount,
      merchant,
      categoryInput: { description: merchant ?? cardName },
      sourceMetadata: {
        template: "apple_pay_shortcut",
        card: cardName,
        // What the device literally sent, for diagnosing a Shortcut that is
        // sending the wrong field. Never used for a decision.
        raw_amount: amountRaw,
      },
    },
  };
}

/**
 * A stable id for a payload that carries none.
 *
 * Deliberately NOT random: a Shortcut retrying the same POST must produce
 * the same id, or the retry becomes a second expense. Deliberately NOT just
 * the amount either — two identical taps a minute apart are a real scenario
 * — so the second resolution of the timestamp is included, and a device
 * that sends no timestamp at all gets the arrival second.
 */
export async function derivePayloadId(
  payload: ApplePayPayload,
  userId: string,
  now: Date,
): Promise<string> {
  const when = pick(payload, TIME_KEYS) ?? now.toISOString();
  const canonical = [
    userId,
    (pick(payload, CARD_KEYS) ?? "").toLowerCase(),
    (pick(payload, MERCHANT_KEYS) ?? "").toLowerCase(),
    pick(payload, AMOUNT_KEYS) ?? "",
    new Date(when).toISOString().slice(0, 19),
  ].join("|");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

/** SHA-256 hex, for comparing a presented token against the stored digest. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Constant-time comparison of two hex digests.
 *
 * `===` on a secret leaks its prefix through timing. The digests are the
 * same length by construction, so this is a straightforward XOR fold.
 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The bearer token from the request, or null.
 *
 * Two forms are accepted because a Shortcut's "Get Contents of URL" makes
 * one of them much easier to set up than the other, and a setup step people
 * get wrong is a setup step that does not happen.
 */
export function tokenFromRequest(headers: Headers, url: URL): string | null {
  const auth = headers.get("authorization") ?? "";
  const bearer = auth.match(/^Bearer\s+([A-Za-z0-9._-]+)$/i);
  if (bearer) return bearer[1];
  const header = headers.get("x-ourspending-token");
  if (header && header.trim()) return header.trim();
  const query = url.searchParams.get("token");
  return query && query.trim() ? query.trim() : null;
}

/** Normalises a Wallet card name for matching. Mirrors account_cards. */
export function normalizeWalletName(name: string | null | undefined): string {
  return String(name ?? "").trim().toLowerCase();
}
