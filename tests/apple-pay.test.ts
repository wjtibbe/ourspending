// Apple Pay via iPhone Shortcuts.
//
//   node --experimental-strip-types tests/apple-pay.test.ts
//
// Everything a real device cannot be asked about yet. The Shortcuts
// "Transaction" trigger has no documented field contract — Apple publishes
// none — so this module is written to accept the shapes a Shortcut can
// plausibly produce and to REFUSE anything it cannot read, rather than to
// assume one shape and fail on the first real tap.
//
// The rule with the most weight here is the currency one. A Shortcut may
// hand over "$45.000" with no currency code. Read as USD that is forty-five
// thousand dollars; read as COP it is about ten euros. The gap between those
// two readings is the whole reason this refuses rather than guesses, and
// several assertions below exist only to stop someone "improving" it into a
// locale lookup later.

import {
  parseApplePayPayload, parseAmount, resolveCurrency, derivePayloadId,
  sha256Hex, timingSafeEqualHex, tokenFromRequest, normalizeWalletName,
} from "../supabase/functions/_shared/apple-pay-core.ts";
import { classifyForEngine } from "../supabase/functions/_shared/import-core.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const NOW = new Date("2026-12-09T15:30:00.000Z");
const parse = (p: Record<string, unknown>) => parseApplePayPayload(p, "fallback-id", NOW);

// ---------------------------------------------------------------------------

console.log("-- the currency is never assumed --");
{
  const dollars = parse({ amount: "$45.000", card: "Wise Card" });
  check("a bare $ is REFUSED, not guessed",
    !dollars.ok && dollars.reason === "ambiguous_currency",
    "read as USD that is 45,000 dollars; read as COP it is about ten euros");
  check("and the refusal says which symbol caused it",
    !dollars.ok && dollars.detail === "symbol_dollar");

  const withCode = parse({ amount: "$45.000", currency: "COP", card: "Wise Card" });
  check("an explicit code resolves it",
    withCode.ok && withCode.transaction.amount.currency === "COP" &&
    withCode.transaction.amount.value === 45000,
    JSON.stringify(withCode));

  const euro = parse({ amount: "€12,50", card: "Wise Card" });
  check("a € is unambiguous and is accepted",
    euro.ok && euro.transaction.amount.currency === "EUR" &&
    euro.transaction.amount.value === 12.5);

  const inline = parse({ amount: "1950 KES", card: "Wise Card" });
  check("a code inside the amount text is read",
    inline.ok && inline.transaction.amount.currency === "KES");

  const nothing = parse({ amount: "12.50", card: "Wise Card" });
  check("a bare number with no currency at all is refused",
    !nothing.ok && nothing.reason === "unknown_currency",
    "the phone's region says where its owner lives, not what they paid in");

  check("resolveCurrency prefers an explicit code over any symbol",
    (() => {
      const r = resolveCurrency("$45", "COP");
      return r.ok && r.code === "COP";
    })());
  check("kr is ambiguous too (SEK, NOK, DKK, ISK)",
    (() => {
      const r = resolveCurrency("kr 450", null);
      return !r.ok && r.reason === "ambiguous_currency";
    })());
}

console.log("\n-- amounts, and the separator that costs a factor of 1000 --");
{
  check("45.000 is forty-five thousand", parseAmount("45.000") === 45000);
  check("12.34 is twelve and a bit", parseAmount("12.34") === 12.34);
  check("1.234,56 reads the comma as the decimal", parseAmount("1.234,56") === 1234.56);
  check("1,234.56 reads the dot as the decimal", parseAmount("1,234.56") === 1234.56);
  check("a plain integer survives", parseAmount("1950") === 1950);
  check("symbols and spaces are ignored", parseAmount("€ 12,50") === 12.5);
  check("nothing numeric returns null", parseAmount("lots") === null);
  check("null in, null out", parseAmount(null) === null);
  check("a negative is preserved for the caller to interpret",
    parseAmount("-12.34") === -12.34);
  check("the stored amount is always positive",
    (() => {
      const r = parse({ amount: "-12.34", currency: "EUR", card: "Wise Card" });
      return r.ok && r.transaction.amount.value === 12.34 &&
        r.transaction.direction === "out";
    })(),
    "a refund arrives through the bank, not the device");
}

console.log("\n-- the card is what maps a tap to an account --");
{
  const noCard = parse({ amount: "12.50", currency: "EUR" });
  check("a payload with no card is refused",
    !noCard.ok && noCard.reason === "missing_card",
    "an observed event nobody can attribute is of no use");
  check("the card name is returned for the caller to map",
    (() => {
      const r = parse({ amount: "12.50", currency: "EUR", card: "ABN AMRO Debit ·· 1234" });
      return r.ok && r.cardName === "ABN AMRO Debit ·· 1234";
    })());
  check("several field names are accepted for it",
    ["card", "cardName", "paymentMethod", "wallet", "walletCard"].every((k) => {
      const r = parse({ amount: "1", currency: "EUR", [k]: "X" });
      return r.ok && r.cardName === "X";
    }),
    "Apple documents no field contract, so the parser does not insist on one");
  check("wallet names normalise the same way the database stores them",
    normalizeWalletName("  ABN AMRO Debit ·· 1234 ") === "abn amro debit ·· 1234");
}

console.log("\n-- timestamps --");
{
  const given = parse({
    amount: "12.50", currency: "EUR", card: "C", date: "2026-12-08T10:11:12Z",
  });
  check("a supplied time is used",
    given.ok && given.transaction.occurredAt === "2026-12-08T10:11:12.000Z");
  const none = parse({ amount: "12.50", currency: "EUR", card: "C" });
  check("no time means now, because the device fired as it happened",
    none.ok && none.transaction.occurredAt === NOW.toISOString());
  const bad = parse({ amount: "12.50", currency: "EUR", card: "C", date: "whenever" });
  check("an unreadable time is refused rather than silently replaced",
    !bad.ok && bad.reason === "bad_timestamp",
    "silently using now() would file a purchase on the wrong day");
}

console.log("\n-- what the transaction becomes --");
{
  const r = parse({
    amount: "19,76", currency: "EUR", card: "Wise Card",
    merchant: "Corner Shop", date: "2026-12-08T10:00:00Z",
  });
  check("it parses", r.ok, JSON.stringify(r));
  if (r.ok) {
    check("it is an outgoing completed purchase",
      r.transaction.direction === "out" && r.transaction.status === "completed" &&
      r.transaction.kind === "purchase");
    check("the merchant is carried", r.transaction.merchant === "Corner Shop");
    check("the card is recorded in the metadata",
      r.transaction.sourceMetadata?.card === "Wise Card");
    check("what the device literally sent is kept for diagnosis",
      r.transaction.sourceMetadata?.raw_amount === "19,76");
    check("the engine accepts it", classifyForEngine(r.transaction).action === "import");
    check("it carries no external reference",
      r.transaction.externalRef === null,
      "a device knows nothing the bank would also know");
  }
  const noMerchant = parse({ amount: "5", currency: "EUR", card: "Wise Card" });
  check("a missing merchant is fine — the card still identifies it",
    noMerchant.ok && noMerchant.transaction.merchant === null,
    "Shortcuts may expose only the card, which is still worth recording");
}

console.log("\n-- idempotency: a retried POST must not become a second expense --");
{
  const payload = {
    amount: "12.50", currency: "EUR", card: "Wise Card", merchant: "Shop",
    date: "2026-12-08T10:00:00Z",
  };
  const a = await derivePayloadId(payload, "user-1", NOW);
  const b = await derivePayloadId(payload, "user-1", NOW);
  check("the same payload gives the same id", a === b && a.length === 32);
  check("a different person gives a different id",
    a !== await derivePayloadId(payload, "user-2", NOW),
    "two phones paying the same amount at the same shop are two purchases");
  check("a different amount gives a different id",
    a !== await derivePayloadId({ ...payload, amount: "12.51" }, "user-1", NOW));
  check("a different second gives a different id",
    a !== await derivePayloadId(
      { ...payload, date: "2026-12-08T10:00:01Z" }, "user-1", NOW),
    "two identical taps a minute apart are a real scenario");
  check("the id does NOT change with the clock when the device sent a time",
    a === await derivePayloadId(payload, "user-1", new Date("2027-01-01T00:00:00Z")),
    "a retry an hour later must reproduce the first id");

  const withOwnId = parse({ ...payload, eventId: "device-abc" });
  check("a device-supplied id always wins",
    withOwnId.ok && withOwnId.eventId === "device-abc");
  const without = parse(payload);
  check("and the derived one is used when there is none",
    without.ok && without.eventId === "fallback-id");
}

console.log("\n-- the token --");
{
  const token = "a".repeat(64);
  check("a digest is 64 hex characters",
    (await sha256Hex(token)).length === 64);
  check("the same token gives the same digest",
    await sha256Hex(token) === await sha256Hex(token));
  check("a different token gives a different digest",
    await sha256Hex(token) !== await sha256Hex("b".repeat(64)));

  const d = await sha256Hex(token);
  check("comparison accepts an identical digest", timingSafeEqualHex(d, d));
  check("and rejects a different one",
    !timingSafeEqualHex(d, await sha256Hex("other")));
  check("a length mismatch is rejected without comparing",
    !timingSafeEqualHex(d, d.slice(0, 10)));
  check("a prefix match is still a rejection",
    !timingSafeEqualHex(d, d.slice(0, 63) + (d[63] === "a" ? "b" : "a")),
    "`===` on a secret leaks its prefix through timing");
}

console.log("\n-- how the token may be presented --");
{
  const url = new URL("https://example.test/apple-pay-webhook");
  check("Authorization: Bearer",
    tokenFromRequest(new Headers({ authorization: "Bearer abc123" }), url) === "abc123");
  check("bearer is case-insensitive",
    tokenFromRequest(new Headers({ authorization: "bearer abc123" }), url) === "abc123");
  check("a dedicated header",
    tokenFromRequest(new Headers({ "x-ourspending-token": "abc123" }), url) === "abc123");
  check("a query parameter, because Shortcuts makes that easiest",
    tokenFromRequest(new Headers(),
      new URL("https://example.test/w?token=abc123")) === "abc123",
    "a setup step people get wrong is a setup step that does not happen");
  check("nothing at all is null",
    tokenFromRequest(new Headers(), url) === null);
  check("a malformed Authorization header is not accepted as a token",
    tokenFromRequest(new Headers({ authorization: "Basic abc123" }), url) === null);
}

console.log("\n-- refusals carry a reason the device can show --");
{
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ card: "C" }, "missing_amount"],
    [{ amount: "lots", card: "C" }, "missing_amount"],
    [{ amount: "0", currency: "EUR", card: "C" }, "missing_amount"],
    [{ amount: "$5", card: "C" }, "ambiguous_currency"],
    [{ amount: "5", card: "C" }, "unknown_currency"],
    [{ amount: "5", currency: "EUR" }, "missing_card"],
    [{ amount: "5", currency: "EUR", card: "C", date: "soon" }, "bad_timestamp"],
  ];
  for (const [payload, expected] of cases) {
    const r = parse(payload);
    check(`${JSON.stringify(payload)} -> ${expected}`,
      !r.ok && r.reason === expected, r.ok ? "accepted" : r.reason);
  }
  check("every refusal names a detail as well as a reason",
    cases.every(([p]) => {
      const r = parse(p);
      return !r.ok && typeof r.detail === "string" && r.detail.length > 0;
    }));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
