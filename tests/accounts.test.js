// Accounts, cards and registry-driven currency.
//
//   node tests/accounts.test.js
//
// Drives accounts.js -- the pure module the Settings -> Accounts screen uses.
// No React, no DOM, no network.
//
// The rule that carries the most weight here:
//
//   an unknown currency must produce NULL, never 1. app.js's old perEur()
//   returned copPerEur for anything that was not EUR or USD, so a code it
//   had never heard of was silently converted at the peso rate. A registry
//   that quietly treats an unknown currency as par -- or as pesos -- would
//   misstate a household total rather than reveal that a rate is missing.

const A = require("../accounts.js");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

// The registry as the database seeds it, plus one to prove extensibility.
const REG = [
  { code: "EUR", name: "Euro",           decimals: 2, round_up_to: 0.01, symbol: "€",   sort_order: 10, active: true },
  { code: "USD", name: "US dollar",      decimals: 2, round_up_to: 0.01, symbol: "$",   sort_order: 20, active: true },
  { code: "COP", name: "Colombian peso", decimals: 0, round_up_to: 1,    symbol: "COP", sort_order: 30, active: true },
];
const RATES = { EUR: 1, USD: 1.08, COP: 4542.3 };

console.log("\n-- currency comes from the registry, not from a hard-coded list --");
{
  check("the picker lists the registry in its own order",
    A.currencyOptions(REG).join(",") === "EUR,USD,COP");
  check("an inactive currency is not offered",
    A.currencyOptions(REG.concat([{ code: "KES", active: false, sort_order: 40 }]))
      .indexOf("KES") < 0);
  check("adding one row adds it to the picker, in order",
    A.currencyOptions(REG.concat([
      { code: "KES", name: "Kenyan shilling", decimals: 2, round_up_to: 0.01,
        symbol: "KSh", sort_order: 40, active: true }])).join(",")
      === "EUR,USD,COP,KES");

  check("the symbol is read from the registry",
    A.formatMoney(12.5, "EUR", REG, "en-GB") === "€ 12.50");
  check("a zero-decimal currency formats with no decimals",
    A.formatMoney(159956, "COP", REG, "en-GB") === "COP 159,956");
  check("a currency the registry has never seen still formats, using its code",
    A.formatMoney(500, "KES", REG, "en-GB") === "KES 500.00");
}

console.log("\n-- rounding follows the currency's own precision --");
{
  check("EUR rounds up to the cent", A.ceilCur(1.001, "EUR", REG) === 1.01);
  check("an exact cent is left alone", A.ceilCur(1.23, "EUR", REG) === 1.23);
  check("COP rounds up to the whole peso", A.ceilCur(159955.2, "COP", REG) === 159956);
  check("an exact peso is left alone", A.ceilCur(4000, "COP", REG) === 4000);
  // The case binary floating point gets wrong if you divide naively: 1.005
  // is really 1.00499999..., so a plain Math.ceil(v*100)/100 gives 1.00.
  check("1.005 EUR rounds UP to 1.01, not down", A.ceilCur(1.005, "EUR", REG) === 1.01);
  check("an unknown currency falls back to cents, not to whole units",
    A.ceilCur(1.001, "KES", REG) === 1.01);
}

console.log("\n-- an unknown rate is null, never a silent 1 --");
{
  check("a known rate is returned", A.perEur("COP", RATES) === 4542.3);
  check("EUR is 1 because the registry says so, not because it is special-cased",
    A.perEur("EUR", RATES) === 1);
  check("an unknown currency has NO rate", A.perEur("KES", RATES) === null);
  check("converting with an unknown rate returns null",
    A.toEUR(500, "KES", RATES) === null && A.fromEUR(5, "KES", RATES) === null);
  check("a zero or negative stored rate is treated as missing",
    A.perEur("XXX", { XXX: 0 }) === null && A.perEur("YYY", { YYY: -3 }) === null);
  check("COP converts to EUR correctly",
    Math.abs(A.toEUR(45423, "COP", RATES) - 10) < 1e-9);
}

console.log("\n-- who holds the account --");
{
  const members = [
    { id: "u-wj", display_name: "Willem" },
    { id: "u-st", display_name: "Steffie" },
  ];
  check("no owner means the household shares it",
    A.ownerLabel(null, members, "Shared") === "Shared");
  check("an owner is named", A.ownerLabel("u-st", members, "Shared") === "Steffie");
  // Deliberately not "Shared": an account owned by someone who has left is a
  // state worth seeing, not one to paper over.
  check("an owner who is no longer a member is shown as unknown, not as shared",
    A.ownerLabel("u-gone", members, "Shared") === "?");
}

console.log("\n-- settlement targets --");
{
  const accts = [
    { id: "a1", label: "ABN Current", active: true },
    { id: "a2", label: "ICS Mastercard", active: true },
    { id: "a3", label: "Old Account", active: false },
  ];
  const opts = A.settlementOptions(accts, "a2").map((a) => a.id);
  check("an account cannot settle to itself", opts.indexOf("a2") < 0);
  check("an archived account is not offered", opts.indexOf("a3") < 0,
    "a live card must not depend on a row the user thinks is gone");
  check("a live account is offered", opts.join(",") === "a1");
}

console.log("\n-- account validation mirrors the database constraints --");
{
  const base = { label: "ABN Current", kind: "payment", currency: "EUR", institution: "abnamro" };
  const opts = { currencies: REG, existingLabels: ["Wise"], settlementIds: ["a1"] };

  check("a well-formed account passes", A.validateAccount(base, opts).ok);
  check("a one-character label is refused",
    A.validateAccount({ ...base, label: "A" }, opts).errors.label === "length");
  check("a duplicate label is refused, case-insensitively",
    A.validateAccount({ ...base, label: "wise" }, opts).errors.label === "duplicate");
  check("an unknown kind is refused",
    A.validateAccount({ ...base, kind: "crypto" }, opts).errors.kind === "invalid");
  check("a currency outside the registry is refused",
    A.validateAccount({ ...base, currency: "KES" }, opts).errors.currency === "unknown");
  check("...and accepted once the registry has it",
    A.validateAccount({ ...base, currency: "KES" },
      { ...opts, currencies: REG.concat([{ code: "KES", active: true }]) }).ok);
  check("an account cannot settle to itself",
    A.validateAccount({ ...base, id: "a9", settles_to_account_id: "a9" }, opts)
      .errors.settles_to_account_id === "self");
  check("a settlement target outside the offered set is refused",
    A.validateAccount({ ...base, settles_to_account_id: "zzz" }, opts)
      .errors.settles_to_account_id === "unknown");
  check("no settlement target at all is fine",
    A.validateAccount(base, opts).ok);
}

console.log("\n-- card validation --");
{
  const base = { label: "Willem debit", kind: "debit" };
  const opts = { existingLabels: ["Steffie debit"], takenWalletNames: ["Wise Card"] };

  check("a well-formed card passes", A.validateCard(base, opts).ok);
  check("a duplicate label on the same account is refused",
    A.validateCard({ ...base, label: "steffie debit" }, opts).errors.label === "duplicate");
  check("a non-numeric last4 is refused",
    A.validateCard({ ...base, last4: "12a4" }, opts).errors.last4 === "format");
  check("a three-digit last4 is refused",
    A.validateCard({ ...base, last4: "123" }, opts).errors.last4 === "format");
  check("four digits are fine", A.validateCard({ ...base, last4: "0042" }, opts).ok);
  check("no last4 at all is fine", A.validateCard(base, opts).ok);
  // Phase 4 maps an Apple Pay event by Wallet name alone, so two cards
  // claiming one name would make that mapping ambiguous.
  check("a Wallet name already used by another card is refused",
    A.validateCard({ ...base, wallet_card_name: "  wise card " }, opts)
      .errors.wallet_card_name === "duplicate");
  check("an unused Wallet name is fine",
    A.validateCard({ ...base, wallet_card_name: "ABN Debit" }, opts).ok);
  check("Wallet names normalise to lowercase and trimmed",
    A.normalizeWalletName("  Apple Card  ") === "apple card");
}

console.log("\n-- archiving never deletes --");
{
  check("archive only flips active", JSON.stringify(A.archivePatch()) === '{"active":false}');
  check("restore only flips it back", JSON.stringify(A.restorePatch()) === '{"active":true}');
  // The guarantee the requirement asks for, stated as a test: the patch an
  // archive writes contains no delete and touches no expense.
  const patch = A.archivePatch();
  check("archiving writes nothing that could reach an expense",
    Object.keys(patch).length === 1 && Object.keys(patch)[0] === "active");
}

console.log("\n-- grouping for the screen --");
{
  const g = A.groupAccounts([
    { id: "1", label: "Wise", active: true },
    { id: "2", label: "Old Card", active: false },
    { id: "3", label: "ABN Current", active: true },
  ]);
  check("active accounts come first, alphabetically",
    g.active.map((a) => a.label).join(",") === "ABN Current,Wise");
  check("archived are kept, not dropped",
    g.archived.map((a) => a.label).join(",") === "Old Card");
  check("an empty list does not throw",
    A.groupAccounts([]).active.length === 0 && A.groupAccounts(null).archived.length === 0);
}

console.log("\n-- the rows the screen writes --");
{
  const HH = "hh-1";
  const r = A.accountRow({
    label: "  ABN AMRO joint  ",
    institution: " ABN AMRO ",
    kind: "payment",
    currency: "eur",
    owner_user_id: "",
    settles_to_account_id: "acc-9",
    active: true,
  }, HH);
  check("household is stamped from the caller, never from the form", r.household_id === HH);
  check("label and institution are trimmed",
    r.label === "ABN AMRO joint" && r.institution === "ABN AMRO");
  check("currency is upper-cased", r.currency === "EUR");
  check("an empty owner becomes null, i.e. shared", r.owner_user_id === null);
  check("a non-card carries no settlement, even if the form still held one",
    r.settles_to_account_id === null,
    "switching the kind must not leave Phase 2 a stale relationship");
  check("a credit card keeps its settlement",
    A.accountRow({ kind: "credit_card", settles_to_account_id: "acc-9" }, HH)
      .settles_to_account_id === "acc-9");
  check("active defaults to true and false survives",
    A.accountRow({ kind: "cash" }, HH).active === true &&
    A.accountRow({ kind: "cash", active: false }, HH).active === false);
  check("the row has exactly the columns accounts takes",
    JSON.stringify(Object.keys(r).sort()) === JSON.stringify([
      "active", "currency", "household_id", "institution", "kind", "label",
      "owner_user_id", "settles_to_account_id",
    ]),
    Object.keys(r).join(","));
  check("it never writes id, created_at or updated_at",
    !("id" in r) && !("created_at" in r) && !("updated_at" in r),
    "those are the database's to set");

  const c = A.cardRow({
    account_id: "acc-1",
    label: " Willem's debit card ",
    kind: "debit",
    last4: " 1234 ",
    wallet_card_name: "  ABN AMRO Debit ·· 1234 ",
    owner_user_id: null,
  });
  check("card label is trimmed", c.label === "Willem's debit card");
  check("last4 is trimmed", c.last4 === "1234");
  check("an empty last4 becomes null, not an empty string",
    A.cardRow({ last4: "   " }).last4 === null,
    "the CHECK accepts null but not ''");
  check("the Wallet name is lowercased and trimmed on write",
    c.wallet_card_name === "abn amro debit ·· 1234",
    "Phase 4 matches on lower(wallet_card_name)");
  check("an empty Wallet name becomes null, so the unique index ignores it",
    A.cardRow({ wallet_card_name: "   " }).wallet_card_name === null);
  check("a card may be shared even on a personal account", c.owner_user_id === null);
  check("the row has exactly the columns account_cards takes",
    JSON.stringify(Object.keys(c).sort()) === JSON.stringify([
      "account_id", "active", "kind", "label", "last4", "owner_user_id",
      "wallet_card_name",
    ]),
    Object.keys(c).join(","));
  check("a card row carries no household_id",
    !("household_id" in c),
    "account_cards has none: its RLS policy follows the account");

  // What the two together guarantee: validating the ROW, not the form, means
  // the rules see exactly the bytes the database will.
  const bad = A.validateCard(A.cardRow({ label: "x", kind: "debit", last4: "12" }), {});
  check("validation runs against the built row", bad.ok === false && bad.errors.last4 === "format");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
