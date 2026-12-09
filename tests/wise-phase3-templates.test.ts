// Wise templates added in Phase 3: ATM withdrawal, refund, cancellation,
// cashback, and telling marketing from a parser failure.
//
//   node --experimental-strip-types tests/wise-phase3-templates.test.ts
//
// PROVENANCE. Every wording asserted here was read from the live mailbox on
// 2026-12-09 — the parser's own header forbids inventing a template, and that
// rule is the reason this file exists rather than a set of guesses. The
// STRUCTURE is real; the merchants, amounts and places are not. Nothing in
// this repository should carry a record of what someone actually bought.
//
// The templates, as Wise writes them:
//
//   withdrawal   "You withdrew <merchant amount> at <place>."
//                "And you used <account amount> from your account."
//   refund       "<merchant> refunded you <amount>."
//                "It's back in your account and ready to use."
//   cancelled    "<merchant> cancelled your payment of <merchant amount>."
//                "The money is back in your account and ready to use."
//   cashback     "You've received cashback for <month>."
//                "Here's what we've paid you:"  * <amount>
//                "Your annualised cashback rates are:"  * EUR: 1.2%
//
// The cancellation is the one with teeth: its amount is in the MERCHANT's
// currency and the mail never says what came back to the account, so it must
// not be converted — it is emitted as a reversal for the engine to match.

import {
  wiseEmailParser, cashbackAmounts, isMarketingSender, parseCurrency, messageText,
  feeDisposition, transferFeeTransaction,
} from "../supabase/functions/_shared/parse-wise-email.ts";
import { classifyNormalized } from "../supabase/functions/_shared/import-core.ts";
import type { InboundMessage } from "../supabase/functions/_shared/inbound-types.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const msg = (body: string, over: Partial<InboundMessage> = {}): InboundMessage => ({
  from: "Wise <noreply@wise.com>",
  to: "someone@example.test",
  subject: "A Wise notification",
  text: body,
  html: null,
  rfcMessageId: "<test@wise.com>",
  receivedAt: "2026-12-08T10:00:00.000Z",
  ...over,
} as InboundMessage);

// Wise wraps its emails in table pipes; messageText() sees exactly this.
const wrapped = (lines: string[]) =>
  " Wise. Your account for the world's money\n\n| |\n\n| Hello Someone, |\n\n" +
  lines.map((l) => `| ${l} |`).join("\n") +
  "\n\n| Thanks, |\n| The Wise team |\n";

// ---------------------------------------------------------------------------

console.log("-- ATM withdrawal --");
{
  const out = wiseEmailParser.parse(msg(wrapped([
    "# You withdrew 1,000,000 COP at Calle Falsa 123 Medell.",
    "And you used 240.00 EUR from your account.",
    "Want to see all your transactions in one place? Just log back into your account.",
  ])));
  check("it parses", out.ok === true, JSON.stringify(out));
  if (out.ok) {
    const t = out.transaction;
    check("the amount stored is what left the ACCOUNT",
      t.amount.value === 240 && t.amount.currency === "EUR",
      "not the 1,000,000 COP the machine dispensed");
    check("the machine's own amount is kept as metadata",
      t.merchantAmount?.value === 1000000 && t.merchantAmount?.currency === "COP");
    check("the place becomes the merchant", t.merchant === "Calle Falsa 123 Medell");
    check("it is an ATM withdrawal", t.kind === "atm_withdrawal");
    check("direction is out", t.direction === "out" && t.status === "completed");
  }
  check("the legacy path refuses it rather than booking cash as spend",
    out.ok === true &&
      classifyNormalized(out.transaction).reason === "kind_needs_engine_atm_withdrawal",
    "an expense row has no transfer flag, so importing it there would be wrong");
}

console.log("\n-- refund --");
{
  const out = wiseEmailParser.parse(msg(wrapped([
    "# Tram Company refunded you 27.30 EUR.",
    "It's back in your account and ready to use.",
  ])));
  check("it parses", out.ok === true, JSON.stringify(out));
  if (out.ok) {
    const t = out.transaction;
    check("the merchant is read", t.merchant === "Tram Company");
    check("the amount is the one that came back", t.amount.value === 27.3);
    check("it is a refund, incoming", t.kind === "refund" && t.direction === "in");
    check("no reversal lookup is needed",
      t.reversalOf === undefined,
      "the mail says it is back in the account, so the amount is already the account's");
  }
  check("the legacy path skips it as incoming, exactly as before",
    out.ok === true && classifyNormalized(out.transaction).reason === "incoming");
}

console.log("\n-- cancelled payment --");
{
  const out = wiseEmailParser.parse(msg(wrapped([
    "Taxi App cancelled your payment of 1,565 KES.",
    "The money is back in your account and ready to use. But there's a chance the merchant may still claim this payment.",
  ])));
  check("it parses", out.ok === true, JSON.stringify(out));
  if (out.ok) {
    const t = out.transaction;
    check("the merchant is read", t.merchant === "Taxi App");
    check("the amount is read in the merchant's currency",
      t.amount.value === 1565 && t.amount.currency === "KES");
    check("it is flagged as a reversal",
      !!t.reversalOf && t.reversalOf.amount.currency === "KES" &&
      t.reversalOf.amount.value === 1565,
      "the mail never says what came back to the account, so it must be matched");
    check("it is a refund, incoming", t.kind === "refund" && t.direction === "in");
  }
}

console.log("\n-- cashback --");
{
  const body = wrapped([
    "# You’ve received cashback for November.",
    "Here's what we've paid you:",
  ]) + "\n| * 0.82 EUR |\n| Your annualised cashback rates are: |\n| * EUR: 1.2% |\n";
  const out = wiseEmailParser.parse(msg(body));
  check("it parses", out.ok === true, JSON.stringify(out));
  if (out.ok) {
    const t = out.transaction;
    check("the paid amount is read", t.amount.value === 0.82 && t.amount.currency === "EUR");
    check("it is cashback, incoming", t.kind === "cashback" && t.direction === "in");
  }
  check("the RATE line is not read as an amount",
    !out.ok || out.transaction.amount.value !== 1.2,
    "'* EUR: 1.2%' sits right below and looks almost identical");

  check("the section boundary is what keeps them apart",
    cashbackAmounts(
      "Here's what we've paid you:\n* 0.82 EUR\nYour annualised cashback rates are:\n* EUR: 1.2%",
    ).length === 1);
  check("a curly apostrophe works as well as a straight one",
    cashbackAmounts(
      "Here’s what we’ve paid you:\n* 3.40 USD\nYour annualised cashback rates are:\n* USD: 2%",
    ).length === 1);

  const multi = wiseEmailParser.parse(msg(wrapped([
    "# You've received cashback for November.",
    "Here's what we've paid you:",
  ]) + "\n| * 0.82 EUR |\n| * 1.40 USD |\n| Your annualised cashback rates are: |\n| * EUR: 1.2% |\n| * USD: 2.0% |\n"));
  check("several currencies become several transactions",
    multi.ok === true && (multi.additional ?? []).length === 1,
    JSON.stringify(multi));
  if (multi.ok) {
    check("each keeps its OWN amount and currency",
      multi.transaction.amount.value === 0.82 &&
      multi.transaction.amount.currency === "EUR" &&
      multi.additional![0].amount.value === 1.4 &&
      multi.additional![0].amount.currency === "USD",
      "summing across currencies is nonsense and converting restates them");
    check("both are cashback",
      multi.transaction.kind === "cashback" && multi.additional![0].kind === "cashback");
    check("each records which currency it was paid in",
      multi.transaction.sourceMetadata?.currency_paid === "EUR" &&
      multi.additional![0].sourceMetadata?.currency_paid === "USD",
      "so the pair is legible rather than looking like one payment twice");
    check("the rate lines below are still not read as amounts",
      (multi.additional ?? []).length === 1,
      "'* EUR: 1.2%' and '* USD: 2.0%' sit right underneath");
  }
  check("a single currency carries no extras",
    (() => {
      const one = wiseEmailParser.parse(msg(body));
      return one.ok === true && (one.additional ?? []).length === 0;
    })());
}

console.log("\n-- the original card payment still parses --");
{
  const out = wiseEmailParser.parse(msg(wrapped([
    "# You spent 71,362 COP at Corner Shop.",
    "This used 19.76 EUR from your Wise account.",
  ])));
  check("unchanged by the new templates", out.ok === true);
  if (out.ok) {
    check("still a purchase with the account amount",
      out.transaction.amount.value === 19.76 &&
      out.transaction.merchantAmount?.value === 71362);
    check("kind is purchase or unset, so the legacy path still imports it",
      (out.transaction.kind ?? "purchase") === "purchase" &&
      classifyNormalized(out.transaction).action === "import",
      "this is the regression that would break the working importer");
  }
}

console.log("\n-- outbound transfer --");
{
  const out = wiseEmailParser.parse(msg(wrapped([
    "# 880 GBP is now in Alex Example\u2019s account.",
    "Your money got there in just 3 seconds.",
    "## Transfer details",
    "Amount: 1,059.36 EUR Rate: 1 EUR = 0.8351 GBP Wise fee: 5.59 EUR Transfer Number: #2526528882",
  ])));
  check("it parses", out.ok === true, JSON.stringify(out));
  if (out.ok) {
    const t = out.transaction;
    check("the amount is what left the account",
      t.amount.value === 1059.36 && t.amount.currency === "EUR");
    check("what arrived is kept as metadata",
      t.merchantAmount?.value === 880 && t.merchantAmount?.currency === "GBP");
    check("the recipient is read, apostrophe and all", t.merchant === "Alex Example");
    check("it is a transfer, not consumption", t.kind === "transfer");
    check("the transfer number becomes an external reference",
      t.externalRef === "2526528882",
      "the one Wise template that can be matched with no window and no tolerance");
    check("the fee is recorded but not invented as a second transaction",
      t.sourceMetadata?.wise_fee === "5.59 EUR",
      "a row nobody can trace back to a sentence is worse than a note");
    check("the legacy path refuses it rather than booking it as spend",
      classifyNormalized(t).reason === "kind_needs_engine_transfer");
  }
}

console.log("\n-- the transfer fee: counted once, or not at all --");
{
  // ARITHMETIC, not a guess. A fee counted twice is money the household
  // never spent; a fee never counted is money it did.
  //
  //   debited == received/rate + fee  -> the fee is INSIDE the debit
  //   debited == received/rate        -> it was charged on top
  //
  // Verified against a real Wise transfer on 2026-12-09: 880 GBP at 0.8351
  // is 1053.77 EUR, plus a 5.59 EUR fee, and the stated Amount was 1059.36.
  check("Wise's own numbers say the fee is INSIDE the amount",
    feeDisposition(1059.36, 880, 0.8351, 5.59) === "included",
    "880/0.8351 = 1053.77, +5.59 = 1059.36 exactly");
  check("a fee charged on top is recognised as additional",
    feeDisposition(1053.77, 880, 0.8351, 5.59) === "additional");
  check("numbers that fit neither reading are 'unknown'",
    feeDisposition(2000, 880, 0.8351, 5.59) === "unknown",
    "an unknown must never produce a fee row");
  check("a missing figure is 'unknown', not a guess",
    feeDisposition(null, 880, 0.8351, 5.59) === "unknown" &&
    feeDisposition(1059.36, 880, null, 5.59) === "unknown" &&
    feeDisposition(1059.36, 880, 0.8351, null) === "unknown");
  check("a zero or negative rate is 'unknown' rather than a division blow-up",
    feeDisposition(1059.36, 880, 0, 5.59) === "unknown" &&
    feeDisposition(1059.36, 880, -1, 5.59) === "unknown");
  check("rounding of a cent does not flip the reading",
    feeDisposition(1059.37, 880, 0.8351, 5.59) === "included" &&
    feeDisposition(1059.35, 880, 0.8351, 5.59) === "included",
    "the mail rounds every figure it prints");

  const real = wiseEmailParser.parse(msg(wrapped([
    "# 880 GBP is now in Alex Example\u2019s account.",
    "## Transfer details",
    "Amount: 1,059.36 EUR Rate: 1 EUR = 0.8351 GBP Wise fee: 5.59 EUR Transfer Number: #2526528882",
  ])));
  check("so a real Wise transfer produces NO separate fee row",
    real.ok === true && (real.additional ?? []).length === 0,
    "the 5.59 is already in the 1,059.36; a second row would double it");
  if (real.ok) {
    check("but the reading is recorded, so a surprising ledger is traceable",
      real.transaction.sourceMetadata?.wise_fee_disposition === "included" &&
      real.transaction.sourceMetadata?.wise_fee === "5.59 EUR");
  }

  // A provider whose fee IS additional must produce one. Constructed, and
  // labelled as constructed: no such Wise mail has been seen.
  const additional = wiseEmailParser.parse(msg(wrapped([
    "# 880 GBP is now in Alex Example\u2019s account.",
    "## Transfer details",
    "Amount: 1,053.77 EUR Rate: 1 EUR = 0.8351 GBP Wise fee: 5.59 EUR Transfer Number: #9991234",
  ])));
  check("a fee on TOP of the amount becomes its own transaction",
    additional.ok === true && (additional.additional ?? []).length === 1,
    JSON.stringify(additional));
  if (additional.ok && additional.additional?.length) {
    const fee = additional.additional[0];
    check("it is a fee, outgoing, for the stated amount",
      fee.kind === "fee" && fee.direction === "out" && fee.amount.value === 5.59 &&
      fee.amount.currency === "EUR");
    check("it shares the transfer's time",
      fee.occurredAt === additional.transaction.occurredAt);
    check("its reference is DISTINCT from the transfer's",
      fee.externalRef === "9991234-fee" && additional.transaction.externalRef === "9991234",
      "sharing one reference would make the engine treat them as one movement");
    check("it names the transfer it belongs to",
      fee.sourceMetadata?.for_transfer === "9991234");
  }

  check("an 'included' transfer yields no fee transaction directly either",
    (() => {
      const r = wiseEmailParser.parse(msg(wrapped([
        "# 880 GBP is now in Alex Example\u2019s account.",
        "Amount: 1,059.36 EUR Rate: 1 EUR = 0.8351 GBP Wise fee: 5.59 EUR Transfer Number: #1",
      ])));
      return r.ok === true && transferFeeTransaction(r.transaction) === null;
    })());
  check("a transfer with no fee line at all yields none",
    (() => {
      const r = wiseEmailParser.parse(msg(wrapped([
        "# 500 EUR is now in Savings\u2019s account.",
        "Amount: 500.00 EUR Transfer Number: #2",
      ])));
      return r.ok === true && (r.additional ?? []).length === 0;
    })());
}

console.log("\n-- marketing is not a parser failure --");
{
  const out = wiseEmailParser.parse(msg(
    "Turn on Interest to boost your money while sending and spending it",
    { from: "Wise <noreply@info.wise.com>", subject: "Ready to earn a return?" },
  ));
  check("it is recognised as Wise", wiseEmailParser.recognises(msg("x", {
    from: "Wise <noreply@info.wise.com>",
  })) === true);
  check("but reported as not a transaction",
    out.ok === false && out.reason === "not_a_transaction" && out.detail === "wise_marketing",
    "an error list full of newsletters is one nobody reads");
  check("the marketing subdomains are recognised",
    isMarketingSender("noreply@info.wise.com") &&
    isMarketingSender("x@news.bank.example") &&
    !isMarketingSender("noreply@wise.com"),
    "transaction mail comes from the bare domain");

  const unknown = wiseEmailParser.parse(msg(
    "Something entirely new happened to your account.",
    { from: "Wise <noreply@wise.com>" },
  ));
  check("an unknown TRANSACTIONAL wording is still an unparsed message",
    unknown.ok === false && unknown.reason === "unparsed" &&
    unknown.detail === "parser_awaiting_samples",
    "that is the list worth looking at");
}

console.log("\n-- currencies the hardcoded list had never met --");
{
  check("KES is read", parseCurrency("1,950 KES") === "KES");
  check("a code beside the amount is read even if unlisted",
    parseCurrency("500 XOF") === "XOF");
  check("a capitalised word in prose is NOT read as a currency",
    parseCurrency("THE money is back in your account") === null,
    "only a code adjacent to a number counts");
  check("an explicit known code still wins over a symbol",
    parseCurrency("COP$ 45.000 COP") === "COP");
  check("a bare symbol is still ambiguous and still refused",
    parseCurrency("$45.00") === null,
    "$ is USD or COP and guessing it mis-currencies a whole expense");
}

console.log("\n-- the wrapped-table shape Wise actually sends --");
{
  check("pipes and markdown headings do not reach the merchant",
    (() => {
      const out = wiseEmailParser.parse(msg(wrapped([
        "# Corner Shop refunded you 5.00 EUR.",
      ])));
      return out.ok === true && out.transaction.merchant === "Corner Shop";
    })());
  check("an HTML-only message is reduced and parsed",
    (() => {
      const out = wiseEmailParser.parse(msg("", {
        text: null,
        html: "<h1>You withdrew 100.000 COP at Banco Centro.</h1>" +
              "<p>And you used 24.00 EUR from your account.</p>",
      }));
      return out.ok === true && out.transaction.amount.value === 24 &&
        out.transaction.kind === "atm_withdrawal";
    })());
  check("messageText prefers the plain part when both exist",
    messageText(msg("plain wins", { html: "<p>html loses</p>" })) === "plain wins");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
