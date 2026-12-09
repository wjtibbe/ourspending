// Phase 7 — the control centre's half that lives in the database.
//
//   node tests/control-dashboard-schema.test.js
//
// control-dashboard.test.js proves the verdicts. It cannot prove the things
// only PostgreSQL can say, and those are where the real risk is:
//
//   * statement_imports is a LOG. There is no UPDATE policy, because a
//     period either was imported or was not, and editing the record later
//     would let coverage claim something that never happened.
//   * The coverage views must tell "imported and empty" apart from "never
//     imported". That difference is the entire reason the table exists, and
//     it is the one thing no transaction can express.
//   * An overlapping re-import -- which is normal, statements repeat days --
//     must produce NO gap. A spurious gap on every re-upload would train
//     someone to ignore the gap list, which is worse than not having one.
//   * `possible_duplicate_expenses` must stay silent on the 1230 historical
//     rows. A duplicate list that cries wolf on launch is never opened again.
//   * No view may leak a credential or another person's connection.
//
// Same plumbing as the other schema tests: DATABASE_URL, or a local socket as
// the postgres superuser. Skips loudly without one unless REQUIRE_DB=1.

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
const DB = "oscontrol_test";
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
/**
 * A scalar from a script that also issues SET/RESET. psql prints a command
 * tag per statement, so the answer is the last line that is not one -- taking
 * the whole output would compare "SET\nSET\n0\nRESET" against "0" and fail a
 * test that actually passed.
 */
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
    console.log("\n  FAIL  control dashboard schema could not run: " + msg);
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  console.log("\n  SKIP  control dashboard schema: " + msg);
  console.log("\n0 passed, 0 failed (skipped)");
  process.exit(0);
}

// --- build the schema ------------------------------------------------------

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
  select public.create_household('Control Test');
`);
run(`set request.jwt.claim.sub = '${U2}'; select public.create_household('Other House');`);

const HH1 = scalar(`select household_id::text from public.profiles where id = '${U1}'`);
const HH2 = scalar(`select household_id::text from public.profiles where id = '${U2}'`);

run(`
  insert into public.accounts (household_id, institution, kind, label, currency) values
    ('${HH1}', 'ABN AMRO', 'payment',     'ABN Current', 'EUR'),
    ('${HH1}', 'Amex',     'credit_card', 'Amex Green',  'EUR'),
    ('${HH1}', '-',        'cash',        'Cash',        'EUR'),
    ('${HH2}', 'Bancolombia', 'payment',  'Bancolombia', 'COP');
`);
const ABN = scalar(`select id::text from public.accounts where label='ABN Current'`);
const AMEX = scalar(`select id::text from public.accounts where label='Amex Green'`);
const OTHER_ACC = scalar(`select id::text from public.accounts where label='Bancolombia'`);

run(`
  insert into public.account_cards (account_id, label, owner_user_id, kind) values
    ('${ABN}', 'Willem debit', '${U1}', 'debit'),
    ('${AMEX}', 'Amex card',   '${U1}', 'credit');
`);
const CARD_ABN = scalar(`select id::text from public.account_cards where label='Willem debit'`);
const CARD_AMEX = scalar(`select id::text from public.account_cards where label='Amex card'`);

const addImport = (hh, acc, from, to, extra = "") =>
  run(`insert into public.statement_imports
         (household_id, account_id, format, period_start, period_end,
          line_count, new_count, matched_count, duplicate_count, imported_by${extra ? ", " + extra.col : ""})
       values ('${hh}', '${acc}', 'camt053', date '${from}', date '${to}',
               10, 7, 2, 1, '${U1}'${extra ? ", " + extra.val : ""})`);

// =====================================================================
console.log("-- statement_imports is a log, not a record to edit --");
// =====================================================================
{
  const policies = scalar(`select string_agg(distinct cmd, ',' order by cmd)
                             from pg_policies
                            where schemaname='public' and tablename='statement_imports'`);
  eq("there are SELECT, INSERT and DELETE policies", policies, "DELETE,INSERT,SELECT");
  check("and deliberately NO update policy -- a period either was imported\n" +
        "        or was not", !String(policies).includes("UPDATE"), policies);

  const grants = scalar(`select string_agg(distinct privilege_type, ',' order by privilege_type)
                           from information_schema.role_table_grants
                          where table_schema='public' and table_name='statement_imports'
                            and grantee='authenticated'`);
  eq("authenticated is granted exactly those three", grants, "DELETE,INSERT,SELECT");

  const anon = scalar(`select count(*) from information_schema.role_table_grants
                        where table_schema='public' and table_name='statement_imports'
                          and grantee='anon'`);
  eq("anon has no privilege on it at all", anon, "0");

  eq("period_end before period_start is rejected",
    /statement_imports_period_order/.test(expectFail(
      `insert into public.statement_imports
         (household_id, account_id, format, period_start, period_end, imported_by)
       values ('${HH1}', '${ABN}', 'mt940', date '2026-03-31', date '2026-03-01', '${U1}')`
    ) || ""), true);

  eq("a negative count is rejected",
    /counts_nonneg/.test(expectFail(
      `insert into public.statement_imports
         (household_id, account_id, format, period_start, period_end, line_count, imported_by)
       values ('${HH1}', '${ABN}', 'mt940', date '2026-03-01', date '2026-03-31', -1, '${U1}')`
    ) || ""), true);

  eq("a period_source outside {stated, inferred} is rejected",
    /period_source_check/.test(expectFail(
      `insert into public.statement_imports
         (household_id, account_id, format, period_start, period_end, period_source, imported_by)
       values ('${HH1}', '${ABN}', 'mt940', date '2026-03-01', date '2026-03-31', 'guessed', '${U1}')`
    ) || ""), true);

  // The defect a foreign key cannot express. Without the trigger, one
  // household's import could claim coverage of another household's account.
  const crossed = expectFail(
    `insert into public.statement_imports
       (household_id, account_id, format, period_start, period_end, imported_by)
     values ('${HH1}', '${OTHER_ACC}', 'mt940', date '2026-03-01', date '2026-03-31', '${U1}')`);
  check("an import may not name an account outside its own household",
    crossed !== null && /outside household/.test(crossed), String(crossed));

  // No filename column, by design: bank exports are named after the IBAN.
  const cols = scalar(`select string_agg(column_name, ',' order by column_name)
                         from information_schema.columns
                        where table_schema='public' and table_name='statement_imports'`);
  check("there is no filename column -- a bank export is named after the\n" +
        "        account, and storing one would write an IBAN into a row that\n" +
        "        exists only to hold a date range",
    !/file|name|path/.test(cols), cols);
  check("and no column that could hold file contents",
    !/payload|body|content|raw/.test(cols), cols);
}

// =====================================================================
console.log("\n-- household isolation --");
// =====================================================================
{
  addImport(HH1, ABN, "2026-09-01", "2026-09-30");

  const mine = asUser(U1, `select count(*) from public.statement_imports`);
  eq("a member sees their household's imports", mine, "1");

  const theirs = asUser(U2, `select count(*) from public.statement_imports`);
  eq("the other household sees none of them", theirs, "0");

  const stolen = expectFail(
    `set request.jwt.claim.sub = '${U2}'; set role authenticated;
     insert into public.statement_imports
       (household_id, account_id, format, period_start, period_end, imported_by)
     values ('${HH1}', '${ABN}', 'mt940', date '2026-01-01', date '2026-01-31', '${U2}')`);
  check("and cannot insert an import into it", stolen !== null, String(stolen));
  run(`reset role; reset request.jwt.claim.sub;`);
}

// =====================================================================
console.log("\n-- coverage: 'imported and empty' is not 'never imported' --");
// =====================================================================
{
  // An import that found NOTHING. This is the case no transaction can
  // express, and the whole reason the table exists.
  run(`insert into public.statement_imports
         (household_id, account_id, format, period_start, period_end,
          line_count, new_count, imported_by)
       values ('${HH1}', '${ABN}', 'camt053', date '2026-10-01', date '2026-10-31',
               0, 0, '${U1}')`);

  eq("an empty period still counts as covered",
    scalar(`select covered_to::text from public.statement_coverage
             where account_id = '${ABN}'`), "2026-10-31");
  eq("an account with no import at all is absent from the view, rather than\n" +
     "        present with zeros",
    scalar(`select count(*) from public.statement_coverage where account_id = '${AMEX}'`), "0");

  // Last imported PERIOD is the newest import's own period, which is not
  // max(period_end) the moment an older statement is uploaded afterwards.
  run(`insert into public.statement_imports
         (household_id, account_id, format, period_start, period_end, imported_by, created_at)
       values ('${HH1}', '${ABN}', 'mt940', date '2026-08-01', date '2026-08-31',
               '${U1}', now() + interval '1 minute')`);
  eq("the last imported period is the newest UPLOAD's period",
    scalar(`select last_period_end::text from public.statement_coverage
             where account_id = '${ABN}'`), "2026-08-31");
  eq("while the furthest date ever covered is still reported separately",
    scalar(`select covered_to::text from public.statement_coverage
             where account_id = '${ABN}'`), "2026-10-31");
  eq("and the format of that newest upload",
    scalar(`select last_format from public.statement_coverage where account_id = '${ABN}'`),
    "mt940");
  eq("three imports are counted",
    scalar(`select import_count from public.statement_coverage where account_id = '${ABN}'`), "3");
}

// =====================================================================
console.log("\n-- gaps: interior only, and a re-import makes none --");
// =====================================================================
{
  // August, September, October are contiguous -> no gap so far.
  eq("contiguous months leave no gap",
    scalar(`select count(*) from public.statement_coverage_gaps where account_id = '${ABN}'`), "0");

  // The normal case that must stay quiet: statements repeat the previous
  // few days, so an overlapping re-upload is routine.
  addImport(HH1, ABN, "2026-10-25", "2026-11-30");
  eq("an overlapping re-import still leaves no gap",
    scalar(`select count(*) from public.statement_coverage_gaps where account_id = '${ABN}'`), "0");

  // A genuinely skipped month.
  addImport(HH1, ABN, "2027-01-01", "2027-01-31");
  eq("a skipped month is one gap",
    scalar(`select count(*) from public.statement_coverage_gaps where account_id = '${ABN}'`), "1");
  eq("starting the day after coverage stopped",
    scalar(`select gap_start::text from public.statement_coverage_gaps
             where account_id = '${ABN}'`), "2026-12-01");
  eq("and ending the day before it resumed",
    scalar(`select gap_end::text from public.statement_coverage_gaps
             where account_id = '${ABN}'`), "2026-12-31");
  eq("31 days", scalar(`select gap_days from public.statement_coverage_gaps
                         where account_id = '${ABN}'`), "31");

  // The stretch BEFORE the first statement is not a gap. Reporting it would
  // put a permanent, unfixable warning on every account forever.
  check("the span before the first statement is not reported as a gap",
    scalar(`select count(*) from public.statement_coverage_gaps
             where account_id = '${ABN}' and gap_start < date '2026-08-01'`) === "0");

  addImport(HH1, AMEX, "2026-11-01", "2026-11-30");
  eq("an account with a single statement has no gaps",
    scalar(`select count(*) from public.statement_coverage_gaps where account_id = '${AMEX}'`), "0");
}

// =====================================================================
console.log("\n-- expenses.card_id --");
// =====================================================================
{
  const newExpense = (note, amount, extra = "") => {
    run(`insert into public.expenses
           (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
            category, note, spent_on, created_by, verification${extra ? ", " + extra.col : ""})
         values ('${HH1}', ${amount}, 'EUR', ${amount}, 1, 'shared', 0, 'groceries',
                 '${note}', date '2026-11-10', '${U1}', 'manual'${extra ? ", " + extra.val : ""})`);
    return scalar(`select id::text from public.expenses where note = '${note}'`);
  };

  const e1 = newExpense("CARD OK", 10,
    { col: "account_id, card_id", val: `'${ABN}', '${CARD_ABN}'` });
  eq("an expense can name a card on its own account", e1.length, 36);

  const wrong = expectFail(
    `insert into public.expenses
       (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
        category, note, spent_on, created_by, account_id, card_id)
     values ('${HH1}', 5, 'EUR', 5, 1, 'shared', 0, 'other', 'WRONG CARD',
             date '2026-11-10', '${U1}', '${ABN}', '${CARD_AMEX}')`);
  check("but not a card that belongs to a different account -- otherwise a\n" +
        "        Wallet name matching the wrong card would attribute spending to\n" +
        "        the wrong person's card and nobody would notice",
    wrong !== null && /not on account/.test(wrong), String(wrong));

  const noAccount = expectFail(
    `insert into public.expenses
       (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
        category, note, spent_on, created_by, card_id)
     values ('${HH1}', 5, 'EUR', 5, 1, 'shared', 0, 'other', 'CARD NO ACCOUNT',
             date '2026-11-10', '${U1}', '${CARD_ABN}')`);
  check("nor a card with no account at all",
    noAccount !== null && /no account/.test(noAccount), String(noAccount));

  // The mechanism behind "manual corrections are preserved", extended to the
  // new column.
  run(`set request.jwt.claim.sub = '${U1}'; set role authenticated;
       update public.expenses set card_id = null where id = '${e1}';
       reset role;`);
  eq("a person changing the card is recorded in manual_overrides",
    scalar(`select 'card_id' = any(manual_overrides) from public.expenses where id = '${e1}'`), "t");

  const e2 = newExpense("ENGINE CARD", 11, { col: "account_id", val: `'${ABN}'` });
  run(`set role service_role;
       update public.expenses set card_id = '${CARD_ABN}' where id = '${e2}';
       reset role;`);
  eq("the engine setting it is NOT recorded as a person's correction",
    scalar(`select coalesce(array_length(manual_overrides, 1), 0)
              from public.expenses where id = '${e2}'`), "0");
  run(`reset request.jwt.claim.sub;`);
}

// =====================================================================
console.log("\n-- recent imports include the rows that predate the engine --");
// =====================================================================
{
  // 232 of the 1230 production rows look exactly like this: imported from
  // Wise, verification 'notified', and no transaction_events whatsoever
  // because the engine did not exist yet. An inner join would report that
  // nothing had ever been imported.
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, source_provider, account_id)
       values ('${HH1}', 19.76, 'EUR', 19.76, 1, 'shared', 0, 'groceries',
               'PRE ENGINE WISE', date '2026-11-11', '${U1}', 'notified', 'wise', '${ABN}')`);
  eq("a pre-engine imported row appears",
    scalar(`select count(*) from public.recent_imported_transactions
             where note = 'PRE ENGINE WISE'`), "1");
  eq("with its recorded verification as the status",
    scalar(`select best_confidence from public.recent_imported_transactions
             where note = 'PRE ENGINE WISE'`), "notified");
  eq("its source_provider as the source",
    scalar(`select sources from public.recent_imported_transactions
             where note = 'PRE ENGINE WISE'`), "wise");
  eq("and it is flagged as pre-engine so the screen can say so",
    scalar(`select pre_engine from public.recent_imported_transactions
             where note = 'PRE ENGINE WISE'`), "t");
  eq("a purely manual row is not in the list at all",
    scalar(`select count(*) from public.recent_imported_transactions
             where note = 'CARD OK'`), "0");

  // An engine row: two sources, one expense. The headline of the whole
  // system, seen from the dashboard.
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, account_id)
       values ('${HH1}', 12.50, 'EUR', 12.50, 1, 'shared', 0, 'eating_out',
               'TWO SOURCES', date '2026-11-12', '${U1}', 'observed', '${ABN}')`);
  const twoSrc = scalar(`select id::text from public.expenses where note = 'TWO SOURCES'`);
  run(`insert into public.transaction_events
         (household_id, account_id, source, source_event_id, confidence, kind, direction,
          amount_value, amount_currency, occurred_at, expense_id, match_method)
       values ('${HH1}', '${ABN}', 'apple_pay', 'ap-1', 'observed', 'purchase', 'out',
               12.50, 'EUR', timestamptz '2026-11-12 10:00Z', '${twoSrc}', 'new'),
              ('${HH1}', '${ABN}', 'wise_email', 'we-1', 'notified', 'purchase', 'out',
               12.50, 'EUR', timestamptz '2026-11-12 10:05Z', '${twoSrc}', 'account_amount_window')`);

  eq("both sources are listed against the one expense",
    scalar(`select sources from public.recent_imported_transactions where expense_id = '${twoSrc}'`),
    "apple_pay,wise_email");
  eq("and the verification shown is the BEST rung reached, via\n" +
     "        confidence_rank() so it cannot drift from the engine",
    scalar(`select best_confidence from public.recent_imported_transactions
             where expense_id = '${twoSrc}'`), "notified");
  eq("two events, one row", scalar(`select event_count from public.recent_imported_transactions
                                     where expense_id = '${twoSrc}'`), "2");
  eq("and it is not flagged pre-engine",
    scalar(`select pre_engine from public.recent_imported_transactions
             where expense_id = '${twoSrc}'`), "f");
}

// =====================================================================
console.log("\n-- transactions a statement never confirmed --");
// =====================================================================
{
  // The expense above sits on 2026-11-12. The ABN account is covered
  // 2026-08-01 .. 2026-11-30, so 11-12 is well inside with room to spare.
  eq("a provisional pair inside a covered period, never settled, is listed",
    scalar(`select count(*) from public.unconfirmed_transactions
             where occurred_at::date = date '2026-11-12'`), "2");

  // A settled event on the same expense IS confirmation. This is the normal,
  // happy outcome and must empty the list.
  const exp = scalar(`select id::text from public.expenses where note = 'TWO SOURCES'`);
  run(`insert into public.transaction_events
         (household_id, account_id, source, source_event_id, confidence, kind, direction,
          amount_value, amount_currency, occurred_at, expense_id, match_method)
       values ('${HH1}', '${ABN}', 'statement', 'st-1', 'settled', 'purchase', 'out',
               12.50, 'EUR', timestamptz '2026-11-12 00:00Z', '${exp}', 'account_amount_window')`);
  eq("once a statement confirms it, nothing is listed",
    scalar(`select count(*) from public.unconfirmed_transactions
             where occurred_at::date = date '2026-11-12'`), "0");

  // Outside any covered period there is nothing to confirm against, so
  // listing it would mean every recent tap appeared here forever.
  run(`insert into public.transaction_events
         (household_id, account_id, source, source_event_id, confidence, kind, direction,
          amount_value, amount_currency, occurred_at, match_method)
       values ('${HH1}', '${ABN}', 'apple_pay', 'ap-future', 'observed', 'purchase', 'out',
               5.00, 'EUR', timestamptz '2027-06-01 10:00Z', 'new')`);
  eq("an observation outside every covered period is not listed",
    scalar(`select count(*) from public.unconfirmed_transactions
             where occurred_at::date = date '2027-06-01'`), "0");

  // The 3-day margin. Coverage runs to 2027-01-31, so the 30th is inside the
  // period but inside the margin too: banks book late.
  run(`insert into public.transaction_events
         (household_id, account_id, source, source_event_id, confidence, kind, direction,
          amount_value, amount_currency, occurred_at, match_method)
       values ('${HH1}', '${ABN}', 'apple_pay', 'ap-late', 'observed', 'purchase', 'out',
               6.00, 'EUR', timestamptz '2027-01-30 10:00Z', 'new'),
              ('${HH1}', '${ABN}', 'apple_pay', 'ap-early', 'observed', 'purchase', 'out',
               7.00, 'EUR', timestamptz '2027-01-10 10:00Z', 'new')`);
  eq("an observation in the last 3 days of a covered period is NOT listed --\n" +
     "        banks book late and a warning there would be noise",
    scalar(`select count(*) from public.unconfirmed_transactions
             where occurred_at::date = date '2027-01-30'`), "0");
  eq("one earlier in the same period IS listed",
    scalar(`select count(*) from public.unconfirmed_transactions
             where occurred_at::date = date '2027-01-10'`), "1");

  // Something already in the review queue is somewhere a person can see it.
  run(`update public.transaction_events
          set needs_review = true, review_reason = 'fuzzy_candidate'
        where source_event_id = 'ap-early'`);
  eq("an event already in the review queue is not listed twice",
    scalar(`select count(*) from public.unconfirmed_transactions
             where occurred_at::date = date '2027-01-10'`), "0");

  // A settled event is the bank's own word; it is never "unconfirmed".
  eq("a settled event is never in the list",
    scalar(`select count(*) from public.unconfirmed_transactions
             where confidence = 'settled'`), "0");
}

// =====================================================================
console.log("\n-- possible duplicates stay silent unless provenance differs --");
// =====================================================================
{
  const manualPair = (note, amount, day) =>
    run(`insert into public.expenses
           (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
            category, note, spent_on, created_by, verification, account_id)
         values ('${HH1}', ${amount}, 'EUR', ${amount}, 1, 'shared', 0, 'eating_out',
                 '${note}', date '${day}', '${U1}', 'manual', '${ABN}')`);

  // Two identical coffees. A real thing a household does, and ROADMAP §2.4
  // is explicit that these must never be merged -- so they must not even be
  // suggested.
  manualPair("COFFEE A", 3.5, "2026-11-20");
  manualPair("COFFEE B", 3.5, "2026-11-20");
  eq("two typed rows for the same amount are not flagged -- identical\n" +
     "        purchases are real",
    scalar(`select count(*) from public.possible_duplicate_expenses
             where amount_orig = 3.5`), "0");

  // One typed, one imported: the pair that usually IS a duplicate.
  manualPair("LUNCH TYPED", 14.2, "2026-11-21");
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, source_provider, account_id)
       values ('${HH1}', 14.2, 'EUR', 14.2, 1, 'shared', 0, 'eating_out',
               'LUNCH TYPED', date '2026-11-22', '${U1}', 'notified', 'wise', '${ABN}')`);
  eq("a typed row and an imported row for the same amount, a day apart, are",
    scalar(`select count(*) from public.possible_duplicate_expenses
             where amount_orig = 14.2`), "1");
  eq("and the identical note is reported so the screen can rank it first",
    scalar(`select same_merchant from public.possible_duplicate_expenses
             where amount_orig = 14.2`), "t");
  // Which of the two is "a" follows the row ids, which are random, so the
  // assertion is on the pair rather than on an order the view never promised.
  eq("with both provenances named",
    scalar(`select (select string_agg(p, ' + ' order by p) from (
                      select provenance_a as p union select provenance_b) s)
              from public.possible_duplicate_expenses where amount_orig = 14.2`),
    "manual + wise");

  // Four days apart is outside the window: a monthly subscription charged
  // twice is a different problem from one payment recorded twice.
  manualPair("FAR APART", 55.5, "2026-11-01");
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, source_provider, account_id)
       values ('${HH1}', 55.5, 'EUR', 55.5, 1, 'shared', 0, 'eating_out',
               'FAR APART', date '2026-11-06', '${U1}', 'notified', 'wise', '${ABN}')`);
  eq("five days apart is not flagged",
    scalar(`select count(*) from public.possible_duplicate_expenses
             where amount_orig = 55.5`), "0");

  // A transfer and a purchase of the same size are not a duplicate: one is
  // a card bill and the other is shopping.
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, source_provider,
          account_id, is_transfer)
       values ('${HH1}', 77.0, 'EUR', 77.0, 1, 'shared', 0, 'other',
               'BILL', date '2026-11-23', '${U1}', 'settled', 'statement', '${ABN}', true)`);
  manualPair("NOT THE BILL", 77.0, "2026-11-23");
  eq("a transfer is never half of a duplicate pair",
    scalar(`select count(*) from public.possible_duplicate_expenses
             where amount_orig = 77.0`), "0");

  // Different accounts, same amount, same day: two people paying for the
  // same-priced thing on different cards.
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by, verification, source_provider, account_id)
       values ('${HH1}', 31.0, 'EUR', 31.0, 1, 'shared', 0, 'other',
               'AMEX THING', date '2026-11-24', '${U1}', 'notified', 'wise', '${AMEX}')`);
  manualPair("ABN THING", 31.0, "2026-11-24");
  eq("different accounts are not a duplicate pair",
    scalar(`select count(*) from public.possible_duplicate_expenses
             where amount_orig = 31.0`), "0");

  // And the household boundary.
  eq("the other household sees none of this household's pairs",
    asUser(U2, `select count(*) from public.possible_duplicate_expenses`), "0");
  run(`reset role; reset request.jwt.claim.sub;`);
}

// =====================================================================
console.log("\n-- integration_facts leaks nothing --");
// =====================================================================
{
  const cols = scalar(`select string_agg(column_name, ',' order by column_name)
                         from information_schema.columns
                        where table_schema='public' and table_name='integration_facts'`);
  check("no token, digest, hint or alias column",
    !/token|sha|digest|hint|alias|secret|refresh/.test(cols), cols);

  const anon = scalar(`select count(*) from information_schema.role_table_grants
                        where table_schema='public' and table_name='integration_facts'
                          and grantee='anon'`);
  eq("anon cannot read it", anon, "0");

  // Apple Pay rows are scoped to the caller: a person sees their own
  // connection, never their partner's.
  run(`insert into public.apple_pay_connections (user_id, token_sha256, token_hint, device_label)
       values ('${U2}', repeat('a', 64), 'zzzz', 'Partner iPhone')`);
  const seen = asUser(U1, `select count(*) from public.integration_facts
                            where integration = 'apple_pay'`);
  eq("another person's Apple Pay connection is not visible", seen, "0");
  run(`reset role; reset request.jwt.claim.sub;`);

  // The statement rows are per account and say when, which is the only fact
  // a manual act has.
  const stmt = asUser(U1, `select count(*) from public.integration_facts
                            where integration = 'statement'`);
  check("statement activity is reported per account", Number(stmt) >= 2, stmt);
  run(`reset role; reset request.jwt.claim.sub;`);
}

// =====================================================================
console.log("\n-- every view is security_invoker, so RLS is not bypassed --");
// =====================================================================
{
  const views = ["statement_coverage", "statement_coverage_gaps", "unconfirmed_transactions",
    "possible_duplicate_expenses", "recent_imported_transactions", "integration_facts"];
  views.forEach((v) => {
    const opts = scalar(`select coalesce(array_to_string(reloptions, ','), '')
                           from pg_class where relname = '${v}'`);
    check(`${v} is security_invoker`, /security_invoker=(true|on)/.test(opts), opts);
  });
}

admin(`drop database if exists ${DB}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
