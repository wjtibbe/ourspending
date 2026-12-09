// Phase 6 — the recurring-rules table, and the promise it has to keep.
//
//   node tests/recurrence-schema.test.js
//
// recurrence.test.js proves the detection and the forecast. This proves the
// three things only PostgreSQL can say:
//
//   * NOTHING IN PHASE 6 WRITES AN EXPENSE. "Advisory only" is a claim, and
//     a claim in a comment is worth nothing. The test looks for a trigger or
//     a function that could create a ledger row from a rule, and fails if
//     one appears — including one somebody adds later.
//   * One rule per merchant+currency+account, even when the account is NULL.
//     A plain unique index treats NULLs as distinct, so without the
//     coalesce a household gets two rules for one charge and two alarms.
//   * A month-based cadence cannot exist without a billing day, because a
//     forecast with nothing to anchor to is a guess.
//
// Same plumbing as the other schema tests: DATABASE_URL, or a local socket
// as the postgres superuser. Skips loudly without one unless REQUIRE_DB=1.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};
const eq = (name, got, want) =>
  check(name, String(got) === String(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const REPO = path.join(__dirname, "..");
const MIGRATIONS = path.join(REPO, "supabase", "migrations");
const SHIM = path.join(__dirname, "fixtures", "supabase-shim.sql");
const DB = "osrecur_test";
const URL = process.env.DATABASE_URL || null;

const urlFor = (db) => `${URL.replace(/\/[^/?]*(\?.*)?$/, "")}/${db}`;
function psql(args, { db = DB } = {}) {
  const opts = { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] };
  if (URL) return execFileSync("psql", ["-v", "ON_ERROR_STOP=1", urlFor(db), ...args], opts);
  const quoted = args.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`).join(" ");
  return execFileSync("su", ["postgres", "-c",
    `psql -v ON_ERROR_STOP=1 -d ${db} ${quoted}`], opts);
}
const admin = (sql) => psql(["-c", sql], { db: "postgres" });
const scalar = (sql) => psql(["-tAc", sql]).trim();
const scalarScript = (sql) =>
  psql(["-tAc", sql]).split("\n").map((l) => l.trim())
    .filter((l) => l && !/^(SET|RESET|BEGIN|COMMIT|INSERT|UPDATE|DELETE)\b/.test(l))
    .pop() || "";
const asUser = (uid, sql) =>
  scalarScript(`set request.jwt.claim.sub = '${uid}'; set role authenticated; ${sql}; reset role;`);
const run = (sql) => psql(["-q", "-c", sql]);
const expectFail = (sql) => {
  try { run(sql); return null; }
  catch (e) {
    const m = String(e.stderr || e.message).match(/ERROR:\s*([^\n]+)/);
    return m ? m[1].trim() : "failed";
  }
};

function reachable() { try { admin("select 1"); return true; } catch { return false; } }
if (!reachable()) {
  const msg = "no PostgreSQL reachable (set DATABASE_URL, or start a local cluster)";
  if (process.env.REQUIRE_DB === "1") {
    console.log("\n  FAIL  recurrence schema could not run: " + msg);
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  console.log("\n  SKIP  recurrence schema: " + msg);
  console.log("\n0 passed, 0 failed (skipped)");
  process.exit(0);
}

admin(`drop database if exists ${DB}`);
admin(`create database ${DB}`);
psql(["-q", "-f", SHIM]);
for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
  psql(["-q", "-f", path.join(MIGRATIONS, f)]);
}

const U1 = "11111111-1111-1111-1111-111111111111";
const U2 = "22222222-2222-2222-2222-222222222222";
run(`
  insert into auth.users (id, email) values
    ('${U1}', 'a@example.test'), ('${U2}', 'b@example.test');
  insert into public.profiles (id, display_name) values
    ('${U1}', 'Willem'), ('${U2}', 'Other');
  set request.jwt.claim.sub = '${U1}';
  select public.create_household('Recurring Test');
`);
run(`set request.jwt.claim.sub = '${U2}'; select public.create_household('Other House');`);
const HH1 = scalar(`select household_id::text from public.profiles where id = '${U1}'`);
const HH2 = scalar(`select household_id::text from public.profiles where id = '${U2}'`);

run(`
  insert into public.accounts (household_id, institution, kind, label, currency) values
    ('${HH1}', 'ABN AMRO', 'payment', 'ABN Current', 'EUR'),
    ('${HH1}', 'Amex', 'credit_card', 'Amex Green', 'EUR'),
    ('${HH2}', 'Bancolombia', 'payment', 'Bancolombia', 'COP');
`);
const ABN = scalar(`select id::text from public.accounts where label='ABN Current'`);
const AMEX = scalar(`select id::text from public.accounts where label='Amex Green'`);
const OTHER = scalar(`select id::text from public.accounts where label='Bancolombia'`);
run(`insert into public.account_cards (account_id, label, kind)
     values ('${ABN}', 'Willem debit', 'debit'), ('${AMEX}', 'Amex card', 'credit')`);
const CARD_ABN = scalar(`select id::text from public.account_cards where label='Willem debit'`);
const CARD_AMEX = scalar(`select id::text from public.account_cards where label='Amex card'`);

const addRule = (extra) => `insert into public.recurring_rules
  (household_id, merchant_norm, label, currency, cadence, anchor_day,
   expected_amount, confirmed_by${extra.cols ? ", " + extra.cols : ""})
  values ('${extra.hh || HH1}', '${extra.merchant || "netflix com"}',
          '${extra.label || "NETFLIX.COM"}', '${extra.currency || "EUR"}',
          '${extra.cadence || "monthly"}', ${extra.anchor === undefined ? 4 : extra.anchor},
          ${extra.amount === undefined ? 13.99 : extra.amount}, '${U1}'${extra.vals ? ", " + extra.vals : ""})`;

// =====================================================================
console.log("-- nothing in Phase 6 writes an expense --");
// =====================================================================
{
  // The claim is "advisory only — no expense is created automatically from a
  // rule". These two checks are what turn that from a comment into a fact,
  // and they keep holding if someone adds a convenience trigger later.
  const triggers = scalar(`
    select coalesce(string_agg(t.tgname, ',' order by t.tgname), '')
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relname = 'recurring_rules'
       and not t.tgisinternal`);
  eq("the table has exactly the two triggers it is supposed to have",
    triggers, "recurring_rules_scope_check,recurring_rules_touch");

  // Neither of them, nor anything else named for recurrence, may contain a
  // write to expenses.
  const writers = scalar(`
    select coalesce(string_agg(p.proname, ',' order by p.proname), '')
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and (p.proname like '%recurring%' or p.proname like '%recurrence%')
       and (p.prosrc ~* 'insert into[[:space:]]+public\\.expenses'
            or p.prosrc ~* 'update[[:space:]]+public\\.expenses')`);
  eq("no recurrence function inserts or updates an expense", writers, "");

  // And there is no table of expected payments at all: the forecast is
  // derived, so there is nothing stored that could be counted twice.
  const tables = scalar(`
    select coalesce(string_agg(tablename, ',' order by tablename), '')
      from pg_tables where schemaname = 'public'
        and (tablename like '%expected%' or tablename like '%forecast%'
             or tablename like '%upcoming%' or tablename like '%subscription%')`);
  eq("there is no stored table of expected payments", tables, "");
}

// =====================================================================
console.log("-- one rule per charge, NULL account included --");
// =====================================================================
{
  run(addRule({}));
  eq("a rule is created", scalar(`select count(*) from public.recurring_rules`), "1");

  const dup = expectFail(addRule({}));
  check("the same merchant, currency and (absent) account cannot be added twice",
    dup !== null && /recurring_rules_group_unique|duplicate key/.test(dup), String(dup));

  // The case a plain unique index gets wrong.
  run(addRule({ merchant: "spotify", label: "SPOTIFY", amount: 10.99, anchor: 9,
    cols: "account_id", vals: `'${ABN}'` }));
  const dup2 = expectFail(addRule({ merchant: "spotify", label: "SPOTIFY", amount: 10.99,
    anchor: 9, cols: "account_id", vals: `'${ABN}'` }));
  check("nor the same merchant on the same account", dup2 !== null, String(dup2));

  // Different accounts ARE different subscriptions.
  run(addRule({ merchant: "spotify", label: "SPOTIFY", amount: 10.99, anchor: 9,
    cols: "account_id", vals: `'${AMEX}'` }));
  eq("the same service on another account is a separate rule",
    scalar(`select count(*) from public.recurring_rules where merchant_norm = 'spotify'`), "2");
}

// =====================================================================
console.log("\n-- a forecast cannot exist without something to anchor it --");
// =====================================================================
{
  const noAnchor = expectFail(addRule({ merchant: "gym", label: "GYM", anchor: "null" }));
  check("a monthly rule with no billing day is rejected",
    noAnchor !== null && /anchor_required/.test(noAnchor), String(noAnchor));

  // Weekly has no billing day to give, so it is allowed to have none.
  run(addRule({ merchant: "veg box", label: "VEG BOX", cadence: "weekly",
    anchor: "null", amount: 22.50 }));
  eq("a weekly rule may have none",
    scalar(`select count(*) from public.recurring_rules where merchant_norm = 'veg box'`), "1");

  const badDay = expectFail(addRule({ merchant: "x", label: "X", anchor: 32 }));
  check("a 32nd of the month is rejected",
    badDay !== null && /anchor_day_check/.test(badDay), String(badDay));

  const badCadence = expectFail(addRule({ merchant: "y", label: "Y", cadence: "daily" }));
  check("a cadence the forecaster cannot compute is rejected",
    badCadence !== null && /cadence_check/.test(badCadence), String(badCadence));

  const badAmount = expectFail(addRule({ merchant: "z", label: "Z", amount: 0 }));
  check("a zero expected amount is rejected",
    badAmount !== null && /amount_positive/.test(badAmount), String(badAmount));

  const badStatus = expectFail(addRule({ merchant: "w", label: "W",
    cols: "status", vals: "'maybe'" }));
  check("a status outside the three is rejected",
    badStatus !== null && /status_check/.test(badStatus), String(badStatus));

  const blank = expectFail(addRule({ merchant: "   ", label: "V" }));
  check("a blank merchant is rejected -- it would match everything",
    blank !== null && /merchant_not_blank/.test(blank), String(blank));
}

// =====================================================================
console.log("\n-- scope --");
// =====================================================================
{
  const crossed = expectFail(addRule({ merchant: "crossed", label: "CROSSED",
    cols: "account_id", vals: `'${OTHER}'` }));
  check("a rule may not name an account outside its own household",
    crossed !== null && /outside household/.test(crossed), String(crossed));

  const wrongCard = expectFail(addRule({ merchant: "wrongcard", label: "WRONG",
    cols: "account_id, card_id", vals: `'${ABN}', '${CARD_AMEX}'` }));
  check("nor a card belonging to a different account",
    wrongCard !== null && /not on account/.test(wrongCard), String(wrongCard));

  const cardNoAccount = expectFail(addRule({ merchant: "nocard", label: "NOCARD",
    cols: "card_id", vals: `'${CARD_ABN}'` }));
  check("nor a card with no account at all",
    cardNoAccount !== null && /no account/.test(cardNoAccount), String(cardNoAccount));
}

// =====================================================================
console.log("\n-- household isolation --");
// =====================================================================
{
  eq("a member sees their household's rules",
    Number(asUser(U1, `select count(*) from public.recurring_rules`)) > 0, true);
  eq("the other household sees none of them",
    asUser(U2, `select count(*) from public.recurring_rules`), "0");

  const stolen = expectFail(
    `set request.jwt.claim.sub = '${U2}'; set role authenticated;
     insert into public.recurring_rules
       (household_id, merchant_norm, label, currency, cadence, anchor_day, expected_amount)
     values ('${HH1}', 'sneaky', 'SNEAKY', 'EUR', 'monthly', 1, 5)`);
  check("and cannot create one in it", stolen !== null, String(stolen));
  run(`reset role; reset request.jwt.claim.sub;`);

  const edited = expectFail(
    `set request.jwt.claim.sub = '${U2}'; set role authenticated;
     update public.recurring_rules set expected_amount = 1 where merchant_norm = 'netflix com'`);
  // RLS makes this update match no rows rather than raise, so check the row.
  run(`reset role; reset request.jwt.claim.sub;`);
  eq("nor change one",
    scalar(`select expected_amount from public.recurring_rules where merchant_norm = 'netflix com'`),
    "13.99");

  const anon = scalar(`select count(*) from information_schema.role_table_grants
                        where table_schema='public' and table_name='recurring_rules'
                          and grantee='anon'`);
  eq("anon has no privilege on the table at all", anon, "0");
}

// =====================================================================
console.log("\n-- dismissing is remembered, not deleted --");
// =====================================================================
{
  // A dismissed suggestion has to persist, or the screen asks the same
  // question every month and stops being read.
  run(`update public.recurring_rules set status = 'dismissed'
        where merchant_norm = 'veg box'`);
  eq("a dismissed rule is still there",
    scalar(`select status from public.recurring_rules where merchant_norm = 'veg box'`),
    "dismissed");
  eq("and updated_at moved, so the change is visible",
    scalar(`select updated_at > created_at from public.recurring_rules
             where merchant_norm = 'veg box'`), "t");
}

// =====================================================================
console.log("\n-- the price before the rise is kept --");
// =====================================================================
{
  run(`update public.recurring_rules
          set previous_amount = 9.99, expected_amount = 13.99
        where merchant_norm = 'netflix com'`);
  eq("a rule can carry the old price so a rise can be named, not just flagged",
    scalar(`select previous_amount || ' -> ' || expected_amount
              from public.recurring_rules where merchant_norm = 'netflix com'`),
    "9.99 -> 13.99");

  const negative = expectFail(`update public.recurring_rules set previous_amount = -1
                                where merchant_norm = 'netflix com'`);
  check("but not a negative one",
    negative !== null && /previous_positive/.test(negative), String(negative));
}

// =====================================================================
console.log("\n-- the ledger is untouched --");
// =====================================================================
{
  // The headline. Everything above created, updated and dismissed rules; not
  // one expense may have appeared as a result.
  eq("no expense exists after all of that",
    scalar(`select count(*) from public.expenses`), "0");
  eq("and no transaction event either",
    scalar(`select count(*) from public.transaction_events`), "0");
}

// =====================================================================
console.log("\n-- the merchant key means the same thing in SQL and in JS --");
// =====================================================================
{
  // Three runtimes need this rule, so there are three copies of it. Three
  // IDENTICAL copies are fine; two NEARLY identical ones would be a disaster,
  // because the app would hold two different ideas of "the same merchant"
  // and a subscription could match an event the engine thought was a
  // different shop. tests/recurring-match.test.ts holds the JavaScript to
  // the engine's TypeScript; this holds it to the SQL.
  const R = require("../recurrence.js");
  const CORPUS = [
    "NETFLIX.COM",
    "NETFLIX 4471",
    "netflix com",
    "  Spotify   AB  ",
    "ÉXITO EXPRESS",
    "Éxito Express 1234",
    "ALBERT HEIJN 1234 AMSTERDAM",
    "BEA, Betaalpas HEMA 55",
    "Café Düsseldorf",
    "O’Brien's Bar",
    "AMZN Mktp DE*2F4XY",
    "Straße 9",
    "SNCF 7",
    "A1",
    "123456",
    "   ",
    "",
    "Ümlaut Ärger Øre",
    "Zażółć gęślą jaźń",
    "Tesco-Extra/Store#9",
  ];
  let agree = 0;
  const differences = [];
  CORPUS.forEach((raw) => {
    const sql = scalar(`select public.normalize_merchant(${raw === null ? "null" :
      "'" + raw.replace(/'/g, "''") + "'"})`);
    const js = R.normalizeMerchant(raw);
    if (sql === js) agree++;
    else differences.push(`${JSON.stringify(raw)}: sql=${JSON.stringify(sql)} js=${JSON.stringify(js)}`);
  });
  eq("every string in the corpus normalises identically", agree, CORPUS.length);
  check("with no differences at all", differences.length === 0, differences.join(" | "));

  eq("null is the empty string in SQL too",
    scalar(`select '[' || public.normalize_merchant(null) || ']'`), "[]");
  eq("and in JavaScript", "[" + R.normalizeMerchant(null) + "]", "[]");
}

// =====================================================================
console.log("\n-- and so does the next charge date --");
// =====================================================================
{
  const R = require("../recurrence.js");
  // The grid that matters: month ends, leap years, every cadence, and
  // interval counts above one. Postgres clamps 31 January + 1 month to
  // 28 February; what it cannot know on its own is that the subscription
  // belongs back on the 31st in March, which next_recurrence() restores and
  // advance() restores — and this is where two implementations would part
  // company first.
  const CASES = [
    ["2026-01-15", "monthly", 1, 15],
    ["2026-01-31", "monthly", 1, 31],
    ["2026-02-28", "monthly", 1, 31],
    ["2028-01-31", "monthly", 1, 31],
    ["2028-02-29", "monthly", 1, 31],
    ["2026-11-30", "monthly", 1, 30],
    ["2026-12-10", "monthly", 1, 10],
    ["2026-12-10", "monthly", 2, 10],
    ["2026-01-31", "monthly", 3, 31],
    ["2026-01-15", "quarterly", 1, 15],
    ["2026-10-31", "quarterly", 1, 31],
    ["2028-02-29", "yearly", 1, 29],
    ["2026-01-15", "yearly", 2, 15],
    ["2026-01-01", "weekly", 1, null],
    ["2026-01-01", "weekly", 6, null],
    ["2026-12-30", "weekly", 1, null],
    ["2026-01-01", "fortnightly", 1, null],
    ["2026-12-20", "fortnightly", 2, null],
  ];
  let agree = 0;
  const differences = [];
  CASES.forEach(([from, cadence, n, anchor]) => {
    const sql = scalar(`select public.next_recurrence(date '${from}', '${cadence}', ${n},
                          ${anchor === null ? "null" : anchor})::text`);
    const js = R.advance(from, cadence, anchor, n);
    if (sql === js) agree++;
    else differences.push(`${from} ${cadence} x${n} @${anchor}: sql=${sql} js=${js}`);
  });
  eq("every case agrees", agree, CASES.length);
  check("with no differences at all", differences.length === 0, differences.join(" | "));

  eq("an unknown cadence is null in SQL, not a guess",
    scalar(`select coalesce(public.next_recurrence(date '2026-01-01', 'daily', 1, null)::text, 'NULL')`),
    "NULL");
  eq("and null in JavaScript", String(R.advance("2026-01-01", "daily", null, 1)), "null");
}

// =====================================================================
console.log("\n-- the expectation view --");
// =====================================================================
{
  // A rule with a real charge behind it.
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, account_id)
       values ('${HH1}', 13.99, 'EUR', 13.99, 1, 'shared', 0, 'other',
               'NETFLIX.COM', date '2026-12-04', '${U1}', 'notified', '${ABN}')`);
  run(`insert into public.recurring_rules
         (household_id, account_id, merchant_norm, label, currency, cadence,
          anchor_day, expected_amount, confirmed_by)
       values ('${HH1}', '${ABN}', 'netflix com', 'NETFLIX.COM', 'EUR', 'monthly',
               4, 13.99, '${U1}')`);
  eq("the last real charge is found",
    scalar(`select last_seen_on::text from public.recurring_expectations
             where merchant_norm = 'netflix com'`), "2026-12-04");
  eq("and the next one is a month on",
    scalar(`select next_expected_on::text from public.recurring_expectations
             where merchant_norm = 'netflix com'`), "2027-01-04");

  // A transfer of the same amount and name must NOT count as the charge:
  // a card bill is not a subscription payment.
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, account_id, is_transfer)
       values ('${HH1}', 13.99, 'EUR', 13.99, 1, 'shared', 0, 'other',
               'NETFLIX.COM', date '2027-02-04', '${U1}', 'settled', '${ABN}', true)`);
  eq("a transfer is not read as the subscription's charge",
    scalar(`select last_seen_on::text from public.recurring_expectations
             where merchant_norm = 'netflix com'`), "2026-12-04");

  // A rule created before its first charge expects its start date.
  run(`insert into public.recurring_rules
         (household_id, account_id, merchant_norm, label, currency, cadence,
          anchor_day, expected_amount, starts_on, confirmed_by, source)
       values ('${HH1}', '${ABN}', 'new gym', 'NEW GYM', 'EUR', 'monthly',
               5, 35, date '2027-03-05', '${U1}', 'manual')`);
  eq("a rule with no history expects its start date",
    scalar(`select next_expected_on::text from public.recurring_expectations
             where merchant_norm = 'new gym'`), "2027-03-05");

  // With neither, it says nothing rather than picking a date.
  run(`insert into public.recurring_rules
         (household_id, account_id, merchant_norm, label, currency, cadence,
          anchor_day, expected_amount, confirmed_by, source)
       values ('${HH1}', '${ABN}', 'unknown thing', 'UNKNOWN', 'EUR', 'monthly',
               9, 7, '${U1}', 'manual')`);
  eq("with neither history nor a start date, there is no expected date",
    scalar(`select coalesce(next_expected_on::text, 'NULL')
              from public.recurring_expectations where merchant_norm = 'unknown thing'`),
    "NULL");

  // Dismissed and archived rules are not in the view at all: the engine
  // reads it to decide what to ask about, and a dismissed rule must never
  // produce a question.
  run(`update public.recurring_rules set status = 'dismissed'
        where merchant_norm = 'unknown thing'`);
  eq("a dismissed rule leaves the view",
    scalar(`select count(*) from public.recurring_expectations
             where merchant_norm = 'unknown thing'`), "0");

  eq("the other household sees none of these expectations",
    asUser(U2, `select count(*) from public.recurring_expectations`), "0");
  run(`reset role; reset request.jwt.claim.sub;`);
}

// =====================================================================
console.log("\n-- the ledger is still untouched --");
// =====================================================================
{
  // Two expenses were inserted ABOVE by this section's own fixtures, and
  // not one of them came from a rule.
  eq("exactly the fixtures this file inserted, and nothing a rule created",
    scalar(`select count(*) from public.expenses`), "2");
  eq("and still no transaction event",
    scalar(`select count(*) from public.transaction_events`), "0");
}

admin(`drop database if exists ${DB}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
