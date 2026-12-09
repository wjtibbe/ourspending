// Wise notification-email parser.
//
// ============================================================================
// STATUS: one template implemented -- the completed card-payment email.
// ============================================================================
// Only the exact wording below is recognised. Anything else (declined,
// reversed, refunds, converted-currency notices, marketing, security alerts)
// still falls through to `unparsed` / `parser_awaiting_samples` rather than
// being guessed at -- inventing a template would produce a parser that looks
// finished, passes tests written against the same invention, and silently
// imports wrong amounts against real mail.
//
// Completed card payment (the only template implemented so far):
//
//   "You spent 71,362 COP at Éxito Express."
//   "This used 19.76 EUR from your account."
//
// The first sentence carries the merchant and the merchant's own currency --
// stored as metadata only. The second sentence carries what actually left the
// account, which is what becomes the expense amount. Neither line implies a
// date or a reference, so `occurredAt` and `externalRef` stay null rather
// than being backfilled from the time the mail was received.
//
// Also implemented here, and independent of any template:
//
//   * sender recognition (Wise's own sending domains -- a fact, not a guess)
//   * locale-aware money parsing, including the Colombian `45.000` form
//   * HTML -> text reduction
//   * deterministic fingerprinting for the last-resort dedupe key

import type {
  InboundMessage,
  ParseOutcome,
  TransactionEmailParser,
} from "./inbound-types.ts";
import type { Money, NormalizedTransaction } from "./import-core.ts";

// Wise sends from these domains. Verifying the sender is what stops a stranger
// who guessed an alias from injecting expenses.
export const WISE_SENDER_DOMAINS = ["wise.com", "transferwise.com"];

export function isWiseSender(address: string | null): boolean {
  if (!address) return false;
  const at = address.lastIndexOf("@");
  if (at < 0) return false;
  const domain = address.slice(at + 1).toLowerCase();
  return WISE_SENDER_DOMAINS.some((d) => domain === d || domain.endsWith("." + d));
}

// ---------------------------------------------------------------------------
// Money parsing
// ---------------------------------------------------------------------------

/**
 * Parses a human-formatted amount without knowing the locale in advance.
 *
 * The hard case is Colombian formatting: `45.000` means forty-five thousand,
 * not forty-five. Guessing wrong here is a 1000x error on a real expense, so
 * the rules are explicit:
 *
 *   both separators present  -> the LAST one is the decimal separator
 *                               ("1.234,56" -> 1234.56, "1,234.56" -> 1234.56)
 *   one separator, exactly 3 digits after it, and no decimals implied
 *                            -> thousands separator ("45.000" -> 45000)
 *   one separator, any other digit count
 *                            -> decimal separator ("12.34" -> 12.34)
 *
 * Returns null rather than a wrong number when the input is not a clean
 * amount.
 */
export function parseMoneyValue(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\s  ]/g, "");
  const m = cleaned.match(/-?\d[\d.,]*/);
  if (!m) return null;

  let s = m[0];
  const negative = s.startsWith("-");
  if (negative) s = s.slice(1);

  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");

  let normalised: string;
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalAt = Math.max(lastDot, lastComma);
    const intPart = s.slice(0, decimalAt).replace(/[.,]/g, "");
    const fracPart = s.slice(decimalAt + 1).replace(/[.,]/g, "");
    normalised = `${intPart}.${fracPart}`;
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sepAt = Math.max(lastDot, lastComma);
    const sep = s[sepAt];
    const after = s.slice(sepAt + 1);
    const before = s.slice(0, sepAt);
    const occurrences = s.split(sep).length - 1;

    if (after.length === 3 && (occurrences > 1 || before.length <= 3)) {
      // Grouped thousands: 45.000 / 1.234.567 / 1,234
      normalised = s.replace(/[.,]/g, "");
    } else if (after.length === 3 && before.length > 3) {
      // Ambiguous (e.g. 12345.000). Treat as thousands: a 3-digit tail after a
      // long integer part is far more often grouping than milli-units.
      normalised = s.replace(/[.,]/g, "");
    } else {
      normalised = `${before.replace(/[.,]/g, "")}.${after}`;
    }
  } else {
    normalised = s;
  }

  const value = Number(normalised);
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  "€": "EUR",
  "£": "GBP",
  "US$": "USD",
  "COP$": "COP",
};

/**
 * Extracts an ISO currency code from a fragment. Prefers an explicit 3-letter
 * code over a symbol, because `$` is ambiguous (USD vs COP) and guessing it
 * would silently mis-currency a Colombian expense.
 */
export function parseCurrency(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const upper = raw.toUpperCase();
  const code = upper.match(/\b(EUR|USD|COP|GBP|CHF|AUD|CAD|BRL|MXN|PEN|ARS|KES|UGX|TZS|ZAR|INR|JPY|SEK|NOK|DKK|PLN|CZK|HUF|RON|TRY|NZD|SGD|HKD|THB|IDR|PHP|VND|MYR|AED|ILS|CLP|UYU|BOB|CRC|GTQ|DOP|NGN|GHS|MAD|EGP)\b/);
  if (code) return code[1];
  // A code this list has not met yet, but only when it sits directly beside
  // the amount ("1,950 KES", "KES 1,950"). Restricting it to that position is
  // what stops an ordinary capitalised word in the sentence -- "VAT", "ATM",
  // "AND" -- being read as a currency. The registry still has the final say:
  // an unknown code is held for review, never converted at a guessed rate.
  const adjacent = upper.match(/\d[\d.,]*\s*([A-Z]{3})\b|\b([A-Z]{3})\s*\d/);
  if (adjacent) return adjacent[1] ?? adjacent[2];
  for (const [symbol, iso] of Object.entries(CURRENCY_SYMBOLS)) {
    if (raw.includes(symbol)) return iso;
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTML reduction
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">",
  "&quot;": '"', "&#39;": "'", "&apos;": "'", "&euro;": "€", "&pound;": "£",
};

/** Reduces an HTML body to readable text, so one extractor can serve both parts. */
export function htmlToText(html: string): string {
  if (typeof html !== "string") return "";
  let out = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  for (const [ent, ch] of Object.entries(ENTITIES)) out = out.split(ent).join(ch);
  out = out.replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
  return out.replace(/[ \t ]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

/** The best available plain-text view of a message. */
export function messageText(msg: InboundMessage): string {
  const text = (msg.text ?? "").trim();
  if (text) return text;
  return htmlToText(msg.html ?? "");
}

// ---------------------------------------------------------------------------
// Fingerprinting — the last-resort dedupe key
// ---------------------------------------------------------------------------

/**
 * A deterministic hash over the facts that identify a purchase, used only when
 * the message carries no id and no reference.
 *
 * The timestamp is bucketed to the minute on purpose: the same notification
 * re-delivered seconds later must collide (that is the point), while two
 * genuinely separate purchases are very unlikely to share merchant, amount,
 * currency AND minute.
 */
export async function fingerprint(parts: {
  userScope: string;
  merchant: string | null;
  amount: number | null;
  currency: string | null;
  occurredAt: string | null;
}): Promise<string> {
  const minute = parts.occurredAt
    ? new Date(parts.occurredAt).toISOString().slice(0, 16)
    : "";
  const canonical = [
    parts.userScope,
    (parts.merchant ?? "").toLowerCase().replace(/\s+/g, " ").trim(),
    parts.amount == null ? "" : parts.amount.toFixed(2),
    (parts.currency ?? "").toUpperCase(),
    minute,
  ].join("|");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// Completed card payment template
// ---------------------------------------------------------------------------
//
//   "You spent 71,362 COP at Éxito Express."
//   "This used 19.76 EUR from your account."
//
// Matched on stable wording, not on markup: both regexes run against
// `messageText()`, which already reduces HTML to text, so the HTML and
// plain-text parts of the same email are handled identically.

const SPENT_LINE = /You spent\s+([^\n]+?)\s+at\s+(.+?)\.(?=\s|\n|$)/i;

// The account phrasing varies between Wise's own template variants, seen in
// real mail on the same account within days of each other:
//
//   "This used 57.04 EUR from your account."        (older)
//   "This used 6.45 EUR from your Wise account."    (current)
//
// Requiring the literal "from your account" rejected every message using the
// newer wording -- the parser found the "You spent ..." sentence perfectly and
// then threw the whole message away on the second one. The qualifier is
// therefore optional and not tied to the word "Wise": up to two words may sit
// between "your" and "account", which covers "Wise" and a future
// "Wise Business" without matching unrelated prose.
//
// Nothing here keys off the subject. Wise sends both
// "Card payment: 13,552 COP spent at Uber" and "203,575 COP spent at Tiendas D1"
// for the same kind of transaction, so the subject is metadata only and the
// two body sentences are the sole source of truth.
const USED_LINE = /This used\s+([^\n]+?)\s+from your(?:\s+[A-Za-z]+){0,2}\s+account\.?/i;

function extractMoney(fragment: string): Money | null {
  const value = parseMoneyValue(fragment);
  const currency = parseCurrency(fragment);
  if (value == null || !currency) return null;
  return { value, currency };
}

/**
 * The completed-payment template only. Anything that does not match both
 * sentences exactly -- a declined payment, a refund, a converted-currency
 * notice, marketing, a security alert -- falls through to `null` so the
 * caller reports `unparsed` rather than a guess.
 */
function extractCompletedPayment(msg: InboundMessage): NormalizedTransaction | null {
  const text = messageText(msg);

  const spent = text.match(SPENT_LINE);
  const used = text.match(USED_LINE);
  if (!spent || !used) return null;

  const merchantAmount = extractMoney(spent[1]);
  const accountAmount = extractMoney(used[1]);
  const merchant = spent[2].trim();
  if (!merchantAmount || !accountAmount || !merchant) return null;

  return {
    // Neither sentence carries a reference or a transaction date -- both stay
    // null rather than being inferred from the time the mail arrived.
    externalRef: null,
    occurredAt: null,
    direction: "out",
    status: "completed",
    // What actually left the account -- the expense amount.
    amount: accountAmount,
    // The merchant's own currency, kept as metadata only.
    merchantAmount,
    merchant,
    categoryInput: { description: merchant },
    sourceMetadata: {
      template: "wise_completed_card_payment",
      subject: msg.subject,
      sender: msg.from,
    },
  };
}

// ---------------------------------------------------------------------------
// The parser
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 3 templates — written against real mail, not invented
// ---------------------------------------------------------------------------
//
// Every wording below was read from the live mailbox on 2026-12-09. The rule
// this file opened with still stands: a template nobody has seen is not
// written here, because a parser that looks finished and passes tests written
// against the same invention is worse than one that says it cannot read
// something.
//
// Wise writes apostrophes as U+2019 in some templates and U+0027 in others
// ("You've received cashback" vs "Here's what"), so every pattern matches
// both rather than depending on which one a given send used.
const APOS = "['’ʼ]";

/** ATM withdrawal:
 *
 *   "You withdrew 1,034,900 COP at Cra49 19A-40 4688 Medell."
 *   "And you used 277.33 EUR from your account."
 *
 * Same two-line shape as a card payment: the first sentence carries the
 * machine's own currency, the second what actually left the account. The
 * "location" is where the cash came out, and is kept as the merchant so the
 * row is recognisable in a list.
 */
const WITHDREW_LINE = /You withdrew\s+([^\n]+?)\s+at\s+(.+?)\.(?=\s|\n|$)/i;
const AND_USED_LINE =
  /And you used\s+([^\n]+?)\s+from your(?:\s+[A-Za-z]+){0,2}\s+account\.?/i;

function extractWithdrawal(msg: InboundMessage): NormalizedTransaction | null {
  const text = messageText(msg);
  const withdrew = text.match(WITHDREW_LINE);
  const used = text.match(AND_USED_LINE);
  if (!withdrew || !used) return null;

  const machineAmount = extractMoney(withdrew[1]);
  const accountAmount = extractMoney(used[1]);
  const location = withdrew[2].trim();
  if (!machineAmount || !accountAmount || !location) return null;

  return {
    externalRef: null,
    occurredAt: null,
    direction: "out",
    status: "completed",
    kind: "atm_withdrawal",
    amount: accountAmount,
    merchantAmount: machineAmount,
    merchant: location,
    categoryInput: { description: location },
    sourceMetadata: {
      template: "wise_atm_withdrawal",
      subject: msg.subject,
      sender: msg.from,
    },
  };
}

/** Refund:
 *
 *   "OVpay refunded you 27.30 EUR."
 *   "It's back in your account and ready to use."
 *
 * One amount, and it is the amount that landed back IN the account — the
 * second sentence says so. So unlike a cancellation, this needs no lookup.
 */
// `[^\n|]` rather than `[^\n.]` for the amount: a decimal point is part of
// "27.30 EUR", so excluding dots made this template match nothing at all.
const REFUNDED_LINE = /^[|\s#]*(.+?)\s+refunded you\s+([^\n|]+?)\.(?=\s|\n|\||$)/im;

function extractRefund(msg: InboundMessage): NormalizedTransaction | null {
  const text = messageText(msg);
  const m = text.match(REFUNDED_LINE);
  if (!m) return null;
  const merchant = m[1].replace(/^[|\s#]+/, "").trim();
  const amount = extractMoney(m[2]);
  if (!merchant || !amount || merchant.length > 80) return null;

  return {
    externalRef: null,
    occurredAt: null,
    direction: "in",
    status: "refund",
    kind: "refund",
    amount,
    merchant,
    categoryInput: { description: merchant },
    sourceMetadata: {
      template: "wise_refund",
      subject: msg.subject,
      sender: msg.from,
    },
  };
}

/** Cancelled payment:
 *
 *   "Uber cancelled your payment of 1,565 KES."
 *   "The money is back in your account and ready to use."
 *
 * The amount is in the MERCHANT's currency — it mirrors the original "1,565
 * KES spent at Uber" — and the mail never says what came back to the
 * account. So this cannot be converted on its own, and converting it at
 * today's rate would reverse a different number from the one that was taken.
 *
 * It is therefore emitted as a REVERSAL: the engine matches it to the
 * original purchase and mirrors that expense's own euro amount and rate, so
 * the pair nets to exactly zero and no historical rate is touched. With no
 * match, it goes to the review queue rather than being guessed at.
 */
const CANCELLED_LINE =
  /^[|\s#]*(.+?)\s+cancelled your payment of\s+([^\n|]+?)\.(?=\s|\n|\||$)/im;

function extractCancellation(msg: InboundMessage): NormalizedTransaction | null {
  const text = messageText(msg);
  const m = text.match(CANCELLED_LINE);
  if (!m) return null;
  const merchant = m[1].replace(/^[|\s#]+/, "").trim();
  const amount = extractMoney(m[2]);
  if (!merchant || !amount || merchant.length > 80) return null;

  return {
    externalRef: null,
    occurredAt: null,
    direction: "in",
    status: "refund",
    kind: "refund",
    // What the merchant's side was for; NOT what returned to the account.
    amount,
    merchantAmount: amount,
    merchant,
    categoryInput: { description: merchant },
    // The engine reads this and looks for the purchase being undone.
    reversalOf: { merchant, amount },
    sourceMetadata: {
      template: "wise_payment_cancelled",
      subject: msg.subject,
      sender: msg.from,
    },
  };
}

/** Cashback:
 *
 *   "You've received cashback for November."
 *   "Here's what we've paid you:"
 *   "* 0.82 EUR"
 *   "Your annualised cashback rates are:"
 *   "* EUR: 1.2%"
 *
 * The amounts sit between the two headings. The percentages BELOW the second
 * heading look almost identical to an amount, so the section boundary is the
 * whole safety of this template: reading past it would import "1.2 EUR".
 *
 * Wise pays cashback per currency held, so the list can hold several lines.
 * One line is imported; several is reported as unparsed with its own detail,
 * because summing amounts in different currencies would be nonsense and
 * picking one would be arbitrary.
 */
const CASHBACK_HEADING = new RegExp(`You${APOS}?ve received cashback`, "i");
const CASHBACK_PAID_HEADING = new RegExp(`Here${APOS}?s what we${APOS}?ve paid you`, "i");
const CASHBACK_RATES_HEADING = /annualised cashback rates/i;

export function cashbackAmounts(text: string): Money[] {
  const start = text.search(CASHBACK_PAID_HEADING);
  if (start < 0) return [];
  const rest = text.slice(start);
  const end = rest.search(CASHBACK_RATES_HEADING);
  const section = end < 0 ? rest : rest.slice(0, end);
  const out: Money[] = [];
  for (const line of section.split("\n")) {
    // A payment line is an amount; a rate line is "EUR: 1.2%". Rejecting any
    // line containing a percent sign or a colon keeps the two apart even if
    // the rates heading ever changes wording.
    if (/[%:]/.test(line)) continue;
    const bullet = line.match(/[*•|]\s*([^\n|]+)/);
    if (!bullet) continue;
    const money = extractMoney(bullet[1]);
    if (money && money.value > 0) out.push(money);
  }
  return out;
}

/**
 * One transaction per currency paid.
 *
 * Wise pays cashback on each currency a balance is held in, so a single mail
 * can carry "0.82 EUR" and "1.40 USD". Each is a real movement in its own
 * currency: summing them would be nonsense, converting them would restate
 * them at a rate that was not applied, and keeping only one would lose money.
 * So each becomes its own transaction with its own amount and currency, and
 * the caller gives each its own event id.
 */
function extractCashback(msg: InboundMessage): NormalizedTransaction[] {
  const text = messageText(msg);
  if (!CASHBACK_HEADING.test(text)) return [];
  return cashbackAmounts(text).map((amount) => ({
    externalRef: null,
    occurredAt: null,
    direction: "in" as const,
    status: "completed" as const,
    kind: "cashback" as const,
    amount,
    merchant: "Wise cashback",
    categoryInput: { description: "Wise cashback" },
    sourceMetadata: {
      template: "wise_cashback",
      subject: msg.subject,
      sender: msg.from,
      // Which of the mail's amounts this is, so the pair is legible in the
      // ledger rather than looking like the same payment twice.
      currency_paid: amount.currency,
    },
  }));
}

/** Outbound transfer:
 *
 *   "880 GBP is now in Manuel Maya Martínez's account."
 *   "Amount: 1,059.36 EUR Rate: 1 EUR = 0.8351 GBP Wise fee: 5.59 EUR
 *    Transfer Number: #2526528882"
 *
 * Money leaving the account to a named recipient. It is NOT consumption: it
 * is a movement, and whether it is a movement between the household's own
 * accounts or a payment to someone else cannot be told from the mail. The
 * engine decides — it matches the recipient against the household's own
 * account labels, and asks a person when it cannot.
 *
 * The transfer number is a genuine provider reference, which makes this the
 * one Wise template that can be matched across sources with no window and no
 * tolerance at all.
 */
const TRANSFER_RECIPIENT = /^[|\s#]*([\d.,]+\s*[A-Z]{3})\s+is now in\s+(.+?)(?:['’]s)?\s+account\.(?=\s|\n|\||$)/im;
const TRANSFER_AMOUNT = /Amount:\s*([\d.,]+\s*[A-Z]{3})/i;
const TRANSFER_NUMBER = /Transfer Number:\s*#?([0-9]{4,})/i;
const TRANSFER_FEE = /Wise fee:\s*([\d.,]+\s*[A-Z]{3})/i;
const TRANSFER_RATE = /Rate:\s*1\s*[A-Z]{3}\s*=\s*([\d.,]+)\s*[A-Z]{3}/i;

/**
 * Whether a stated fee is ALREADY inside the stated amount, or on top of it.
 *
 * This is arithmetic, not a guess, and it has to be: a fee counted twice is
 * money the household never spent, and a fee never counted is money it did.
 *
 * The mail states what arrived, the rate, the amount debited and the fee. So
 * the amount the transfer itself was worth is `received / rate`, and the two
 * readings are distinguishable:
 *
 *   debited == received/rate + fee   -> the fee is INSIDE the debit
 *   debited == received/rate         -> the fee was charged separately
 *
 * Verified against a real Wise transfer on 2026-12-09: 880 GBP at 0.8351
 * is 1053.77 EUR, plus a 5.59 EUR fee, and the stated Amount was 1059.36 —
 * the fee is inside. So Wise's own template produces NO separate fee row,
 * and this function exists so that a provider whose fee is additional does.
 *
 * "unknown" when the mail does not carry enough to tell. Nothing is invented
 * from an unknown: no fee row is written.
 */
export type FeeDisposition = "included" | "additional" | "unknown";

export function feeDisposition(
  debited: number | null,
  received: number | null,
  rate: number | null,
  fee: number | null,
): FeeDisposition {
  if (debited == null || received == null || rate == null || fee == null) return "unknown";
  if (!(rate > 0) || !(fee > 0) || !(debited > 0) || !(received > 0)) return "unknown";
  const implied = received / rate;
  // A cent of slack: the mail rounds every figure it prints.
  const tolerance = Math.max(0.02, debited * 0.0005);
  if (Math.abs(debited - implied - fee) <= tolerance) return "included";
  if (Math.abs(debited - implied) <= tolerance) return "additional";
  return "unknown";
}

function extractTransfer(msg: InboundMessage): NormalizedTransaction | null {
  const text = messageText(msg);
  const recipient = text.match(TRANSFER_RECIPIENT);
  const sent = text.match(TRANSFER_AMOUNT);
  if (!recipient || !sent) return null;

  const received = extractMoney(recipient[1]);
  const debited = extractMoney(sent[1]);
  const name = recipient[2].replace(/^[|\s#]+/, "").trim();
  if (!received || !debited || !name || name.length > 80) return null;

  const ref = text.match(TRANSFER_NUMBER);
  const feeMatch = text.match(TRANSFER_FEE);
  const rateMatch = text.match(TRANSFER_RATE);
  const fee = feeMatch ? extractMoney(feeMatch[1]) : null;
  const rate = rateMatch ? parseMoneyValue(rateMatch[1]) : null;
  const disposition = feeDisposition(
    debited.value, received.value, rate, fee ? fee.value : null,
  );

  return {
    // The one Wise template that carries a provider reference.
    externalRef: ref ? ref[1] : null,
    occurredAt: null,
    direction: "out",
    status: "completed",
    kind: "transfer",
    // What actually left the account.
    amount: debited,
    // What arrived at the other end, in its own currency. Metadata, exactly
    // like a card payment's merchant amount.
    merchantAmount: received,
    merchant: name,
    categoryInput: { description: name },
    sourceMetadata: {
      template: "wise_transfer_sent",
      subject: msg.subject,
      sender: msg.from,
      wise_fee: feeMatch ? feeMatch[1].trim() : null,
      // Which reading the arithmetic gave. Recorded so a surprising ledger
      // can be traced back to the sentence that produced it.
      wise_fee_disposition: disposition,
      transfer_number: ref ? ref[1] : null,
    },
  };
}

/**
 * The fee as its own transaction, when it was charged ON TOP of the amount.
 *
 * Returns null when the fee is already inside the debit (which is what Wise
 * itself does) or when the mail does not say enough to tell. A fee row
 * written in either of those cases is money the household never spent.
 */
export function transferFeeTransaction(
  transfer: NormalizedTransaction,
): NormalizedTransaction | null {
  const meta = transfer.sourceMetadata ?? {};
  if (meta.wise_fee_disposition !== "additional") return null;
  const fee = typeof meta.wise_fee === "string" ? extractMoney(meta.wise_fee) : null;
  if (!fee || !(fee.value > 0)) return null;

  return {
    // A distinct reference, so the fee and the transfer stay traceable to
    // each other WITHOUT the matching engine treating them as the same
    // movement -- which sharing one reference would make it do.
    externalRef: transfer.externalRef ? transfer.externalRef + "-fee" : null,
    occurredAt: transfer.occurredAt,
    direction: "out",
    status: "completed",
    kind: "fee",
    amount: fee,
    merchant: "Wise fee",
    categoryInput: { description: "Wise transfer fee" },
    sourceMetadata: {
      template: "wise_transfer_fee",
      for_transfer: meta.transfer_number ?? null,
    },
  };
}

/**
 * Wise's marketing goes out from a different sending domain than its
 * transaction notifications — `info.wise.com` rather than `wise.com` — which
 * `isWiseSender` accepts, because it is genuinely Wise. Recognising it here
 * is what turns "72 messages the parser could not read" into "72 messages,
 * of which most were newsletters": an error list nobody can act on is worth
 * no more than no error list at all.
 */
export function isMarketingSender(address: string | null): boolean {
  if (!address) return false;
  const at = address.lastIndexOf("@");
  const domain = (at < 0 ? address : address.slice(at + 1)).toLowerCase();
  return domain.startsWith("info.") || domain.startsWith("news.") ||
    domain.startsWith("email.") || domain.startsWith("marketing.");
}

function senderAddress(msg: InboundMessage): string {
  const from = msg.from ?? "";
  const m = from.match(/<([^>]+)>/);
  return (m ? m[1] : from).trim().toLowerCase();
}

export const wiseEmailParser: TransactionEmailParser = {
  provider: "wise_email",

  recognises(msg: InboundMessage): boolean {
    return isWiseSender(senderAddress(msg));
  },

  parse(msg: InboundMessage): ParseOutcome {
    // Order matters only in that each template is specific enough not to
    // match another's wording; they are tried most-common first so the hot
    // path does the least work.
    const payment = extractCompletedPayment(msg);
    if (payment) return { ok: true, transaction: payment };

    const withdrawal = extractWithdrawal(msg);
    if (withdrawal) return { ok: true, transaction: withdrawal };

    const cancelled = extractCancellation(msg);
    if (cancelled) return { ok: true, transaction: cancelled };

    const refund = extractRefund(msg);
    if (refund) return { ok: true, transaction: refund };

    const transfer = extractTransfer(msg);
    if (transfer) {
      const fee = transferFeeTransaction(transfer);
      return fee
        ? { ok: true, transaction: transfer, additional: [fee] }
        : { ok: true, transaction: transfer };
    }

    // One per currency paid. The first is the message's transaction; the
    // rest ride along and the caller gives each its own event id.
    const cashback = extractCashback(msg);
    if (cashback.length) {
      return { ok: true, transaction: cashback[0], additional: cashback.slice(1) };
    }

    // Not a transaction at all. Marketing is the bulk of it, and saying so
    // keeps it out of the list of things that need looking at.
    if (isMarketingSender(senderAddress(msg))) {
      return { ok: false, reason: "not_a_transaction", detail: "wise_marketing" };
    }

    // A transactional sender whose wording this parser has not met. Still
    // recorded, still a 200, nothing lost -- and now distinguishable from
    // a newsletter in the error list.
    return {
      ok: false,
      reason: "unparsed",
      detail: "parser_awaiting_samples",
    };
  },
};
