// Translation dictionaries vs. the code that reads them.
//
//   node tests/i18n.test.js
//
// Phase 1 added ~65 keys to each language block by hand. The failure mode is
// silent: window.I18N.t() falls back to English and then to the raw key, so a
// missing Spanish string shows an English sentence, and a typo'd key shows
// "acc_err_label_length" to the user. Neither throws, so nothing catches it
// but this.
//
// Three checks, in rising strength:
//
//   1. every language has exactly the same key set;
//   2. every literal t("...") in the app's scripts resolves;
//   3. every key the app BUILDS at runtime (t("kind_" + a.kind),
//      t("acc_err_" + field + "_" + code)) resolves for every value the
//      source can actually produce -- the kind lists and the error codes are
//      read out of accounts.js rather than restated here, so adding a code
//      without translating it fails this test.

const fs = require("fs");
const path = require("path");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const root = path.join(__dirname, "..");
const read = f => fs.readFileSync(path.join(root, f), "utf8");

// i18n.js is a classic script that assigns window.I18N. Give it a window.
const sandbox = { window: {}, localStorage: undefined };
sandbox.localStorage = {
  getItem: () => null,
  setItem: () => {},
};
new Function("window", "localStorage", read("i18n.js"))(sandbox.window, sandbox.localStorage);
const I18N = sandbox.window.I18N;

console.log("-- dictionaries load --");
check("window.I18N exists", !!I18N);
check("at least two languages", I18N.languages.length >= 2, String(I18N.languages));

// The dictionaries are not exported, so read each language's keys through
// t(): a key present in that language returns something other than the key
// itself. Build the key universe from the English block in the source.
const src = read("i18n.js");
const keysOf = langName => {
  // Slice the source to one language block: from `  <lang>: {` to the line
  // that closes it at the same indent.
  const start = src.indexOf("\n    " + langName + ": {");
  if (start < 0) return null;
  const end = src.indexOf("\n    },", start);
  const body = src.slice(start, end < 0 ? undefined : end);
  const out = new Set();
  const re = /^      ([a-z0-9_]+):/gm;
  let m;
  while ((m = re.exec(body))) out.add(m[1]);
  return out;
};

const perLang = {};
I18N.languages.forEach(l => { perLang[l] = keysOf(l); });

console.log("\n-- every language has the same keys --");
I18N.languages.forEach(l => {
  check(l + " block found in source", !!perLang[l] && perLang[l].size > 100,
    perLang[l] ? String(perLang[l].size) : "not found");
});
const base = I18N.languages[0];
I18N.languages.slice(1).forEach(l => {
  const missing = [...perLang[base]].filter(k => !perLang[l].has(k));
  const extra = [...perLang[l]].filter(k => !perLang[base].has(k));
  check(l + " is missing no key from " + base, missing.length === 0, missing.join(", "));
  check(l + " has no key " + base + " lacks", extra.length === 0, extra.join(", "));
});

const known = perLang[base];
const resolves = k => known.has(k);

console.log("\n-- every literal t(\"...\") in the scripts resolves --");
const SCRIPTS = ["app.js", "expense-display.js", "sync-health.js", "accounts.js", "theme.js"];
let literalCount = 0;
SCRIPTS.forEach(f => {
  const text = read(f);
  // Only genuine literals: `t("x")` and `t("x", vars)`. A match followed by
  // `+` is a prefix the app concatenates onto a value (t("cat_" + c.id)),
  // which the runtime-key section below covers instead.
  const re = /\bt\(\s*"([a-z0-9_]+)"\s*[,)]/g;
  const bad = [];
  let m;
  while ((m = re.exec(text))) {
    literalCount++;
    if (!resolves(m[1])) bad.push(m[1]);
  }
  check(f + ": no unknown literal key", bad.length === 0, [...new Set(bad)].join(", "));
});
check("found literal t() calls to validate (" + literalCount + ")", literalCount >= 100);

console.log("\n-- keys the app builds at runtime resolve for every value --");
const A = require("../accounts.js");
const accountsSrc = read("accounts.js");

// The kind lists come from the module, so a fifth account kind without a
// translation fails here rather than rendering "kind_crypto" on screen.
A.ACCOUNT_KINDS.forEach(k =>
  check('kind_' + k, resolves("kind_" + k)));
A.CARD_KINDS.forEach(k =>
  check('card_kind_' + k, resolves("card_kind_" + k)));

// The review queue builds a key per reason, twice: a short label and a help
// paragraph. A reason the engine can emit with no translation shows
// "reason_fuzzy_candidate" to the user, so both families are read out of
// reconciliation.ts's own CHECK list rather than restated here.
const reconSrc = read("supabase/functions/_shared/reconciliation.ts");
const reasonBlock = reconSrc.slice(
  reconSrc.indexOf("export type ReviewReason"),
  reconSrc.indexOf(";", reconSrc.indexOf("export type ReviewReason")),
);
const reasons = [...reasonBlock.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
check("review reasons were found in reconciliation.ts (" + reasons.length + ")",
  reasons.length >= 6, reasons.join(","));
reasons.forEach((r) => {
  check("reason_" + r, resolves("reason_" + r));
  check("reason_help_" + r, resolves("reason_help_" + r));
});

// Error codes, read out of validateAccount/validateCard themselves.
const splitAt = accountsSrc.indexOf("function validateCard");
check("validateCard found in accounts.js", splitAt > 0);
const codesIn = text => {
  const out = [];
  const re = /errors\.([A-Za-z0-9_]+)\s*=\s*"([a-z0-9_]+)"/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1] + "_" + m[2]);
  return [...new Set(out)];
};
const accountCodes = codesIn(accountsSrc.slice(accountsSrc.indexOf("function validateAccount"), splitAt));
const cardCodes = codesIn(accountsSrc.slice(splitAt));
check("validateAccount assigns error codes (" + accountCodes.length + ")", accountCodes.length >= 6);
check("validateCard assigns error codes (" + cardCodes.length + ")", cardCodes.length >= 4);
accountCodes.forEach(c => check("acc_err_" + c, resolves("acc_err_" + c)));
cardCodes.forEach(c => check("card_err_" + c, resolves("card_err_" + c)));

// And the interpolations actually substitute, rather than leaving {account}
// on screen.
console.log("\n-- interpolation --");
I18N.languages.forEach(l => {
  I18N.set(l);
  const s1 = I18N.t("settles_to_summary", { account: "Joint" });
  const s2 = I18N.t("archived_accounts", { count: 3 });
  const s3 = I18N.t("card_on_account", { account: "Joint" });
  check(l + ": settles_to_summary substitutes", s1.includes("Joint") && !s1.includes("{"), s1);
  check(l + ": archived_accounts substitutes", s2.includes("3") && !s2.includes("{"), s2);
  check(l + ": card_on_account substitutes", s3.includes("Joint") && !s3.includes("{"), s3);
});
I18N.set(base);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
