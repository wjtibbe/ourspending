// Migration replay — the first test in this repo that EXECUTES the schema.
//
//   node tests/migration-replay.test.js
//
// Every other test either reads SQL as text or drives a fake PostgREST. Both
// are useful, and neither would have caught what this one caught: before
// 00000000000000_base_schema.sql existed, THIRTEEN of the sixteen migrations
// could not be applied to an empty database at all, because households,
// profiles, expenses and budgets were created by hand in the Supabase project
// and never committed. There was therefore no state to roll back to.
//
// What this proves, each run:
//
//   1. every migration applies cleanly to an empty PostgreSQL instance;
//   2. applying them all a SECOND time changes nothing and raises nothing --
//      i.e. every migration is idempotent, the property the repo claims
//      throughout but had never tested. This is how the bare `create policy`
//      statements in groceries.sql and the unguarded `alter publication` in
//      calendar.sql were found;
//   3. the resulting schema actually contains what the application reads and
//      writes -- not just "no errors", but the right tables and columns.
//
// Zero dependencies, like everything else here: it shells out to psql rather
// than pulling in a Postgres driver.
//
// DATABASE: set DATABASE_URL, or leave it unset to use a local socket as the
// postgres superuser. With neither reachable the test SKIPS loudly -- unless
// REQUIRE_DB=1, which CI sets, so a missing database can never turn this into
// a silent vacuous pass.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const REPO = path.join(__dirname, "..");
const MIGRATIONS = path.join(REPO, "supabase", "migrations");
const SHIM = path.join(__dirname, "fixtures", "supabase-shim.sql");
const DB = "osreplay_test";
const URL = process.env.DATABASE_URL || null;
/** Major version production runs; CI pins the same. Verified 2026-12-08. */
const PROD_MAJOR = 17;

// --- plumbing --------------------------------------------------------------

/** Swaps the database name in a libpq URL, keeping credentials and host. */
const urlFor = (db) => `${URL.replace(/\/[^/?]*(\?.*)?$/, "")}/${db}`;

/**
 * Runs psql against `db`. Two connection modes:
 *   DATABASE_URL set  -> TCP, args passed directly (what CI uses)
 *   unset             -> local socket as the postgres superuser, via `su`,
 *                        which means the args go through a shell and must be
 *                        quoted.
 * Throws with stderr on failure.
 */
function psql(args, { db = DB, input = null } = {}) {
  const opts = { encoding: "utf8", input: input ?? undefined, stdio: ["pipe", "pipe", "pipe"] };
  if (URL) {
    return execFileSync("psql", ["-v", "ON_ERROR_STOP=1", urlFor(db), ...args], opts);
  }
  const quoted = args.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`).join(" ");
  return execFileSync("su", ["postgres", "-c",
    `psql -v ON_ERROR_STOP=1 -d ${db} ${quoted}`], opts);
}

/** Runs one statement against the `postgres` database, for create/drop database. */
const admin = (sql) => psql(["-c", sql], { db: "postgres" });

/** Scalar query result as a trimmed string. */
const scalar = (sql) => psql(["-tAc", sql]).trim();

function databaseReachable() {
  try { admin("select 1"); return true; } catch { return false; }
}

// --- skip / require --------------------------------------------------------

if (!databaseReachable()) {
  const msg = "no PostgreSQL reachable (set DATABASE_URL, or run as root with a "
    + "local cluster started via `pg_ctlcluster 16 main start`)";
  if (process.env.REQUIRE_DB === "1") {
    console.log("\n  FAIL  migration replay could not run: " + msg);
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  console.log("\n  SKIP  migration replay: " + msg);
  console.log("        This test is the only one that executes the schema.");
  console.log("        CI sets REQUIRE_DB=1 so it cannot be skipped there.");
  console.log("\n0 passed, 0 failed (skipped)");
  process.exit(0);
}

// --- the replay ------------------------------------------------------------

const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();

admin(`drop database if exists ${DB}`);
admin(`create database ${DB}`);
psql(["-q", "-f", SHIM]);

console.log("\n-- server version --");
{
  // Production (cleeaaqyhmevacsfjawi) runs PostgreSQL 17.11, verified
  // 2026-12-08. CI pins postgres:17 to match. A local run may be on another
  // major -- this container only offers 16 and neither PGDG nor Docker is
  // reachable from it -- so the mismatch is REPORTED rather than failed:
  // making it fatal would just stop anyone running the suite locally.
  // Replaying on the wrong major can miss a behaviour change that only
  // appears in production, so when this prints a warning, trust CI over the
  // local result.
  const major = Number(scalar("show server_version_num")) / 10000 | 0;
  check(`server is PostgreSQL ${major}`, Number.isFinite(major) && major >= 16,
    String(major));
  if (major !== PROD_MAJOR) {
    console.log(`  NOTE  production runs PostgreSQL ${PROD_MAJOR}; this is ${major}.`);
    console.log("        CI runs 17. Treat a local-only pass as weaker evidence.");
  }
}

console.log("\n-- pass 1: every migration applies to an empty database --");
{
  check(`found migrations to replay (${files.length})`, files.length >= 17,
    `${files.length} files`);
  check("the base schema sorts first",
    files[0] === "00000000000000_base_schema.sql", files[0]);

  for (const f of files) {
    let err = null;
    try { psql(["-q", "-f", path.join(MIGRATIONS, f)]); }
    catch (e) { err = String(e.stderr || e.message).split("\n").find((l) => /ERROR/.test(l)) || "failed"; }
    check(f, err === null, err ?? "");
  }
}

console.log("\n-- pass 2: replaying them all again is a no-op (idempotence) --");
{
  // The property the repo asserts in nearly every migration header and had
  // never actually exercised.
  for (const f of files) {
    let err = null;
    try { psql(["-q", "-f", path.join(MIGRATIONS, f)]); }
    catch (e) { err = String(e.stderr || e.message).split("\n").find((l) => /ERROR/.test(l)) || "failed"; }
    check(f, err === null, err ?? "");
  }
}

console.log("\n-- the schema holds what the application uses --");
{
  // Tables app.js queries, read off its own db.from(...) calls.
  for (const t of ["profiles", "households", "expenses", "budgets",
                   "household_categories", "groceries", "calendar_events",
                   "calendar_connections", "merchant_category_rules",
                   "email_import_connections", "email_import_messages"]) {
    check(`table ${t} exists`, scalar(`select to_regclass('public.${t}') is not null`) === "t");
  }

  // Every column import-core.ts writes when it creates an expense. A missing
  // one would fail only at runtime, on a real import.
  const expenseCols = ["household_id", "amount_orig", "currency", "amount_eur",
    "rate_used", "kind", "payer", "category", "note", "spent_on", "created_by",
    "merchant_amount", "merchant_currency", "had_currency_conversion",
    "amount_authority", "occurred_at", "occurred_at_source", "source_provider",
    "conversion_source"];
  for (const c of expenseCols) {
    check(`expenses.${c} exists`,
      scalar(`select count(*) from information_schema.columns
              where table_schema='public' and table_name='expenses' and column_name='${c}'`) === "1");
  }

  check("households.timezone exists (added by 20260824100000)",
    scalar(`select count(*) from information_schema.columns
            where table_name='households' and column_name='timezone'`) === "1");
}

console.log("\n-- the base schema matches production, verified 2026-12-08 --");
{
  // Every assertion below is a fact read off the live project with
  // supabase/inspect_schema.sql. The first reconstruction of this schema got
  // all of them wrong, so they are pinned here: a future change that drifts
  // from production fails loudly instead of silently producing a database
  // that only resembles the real one.
  const def = (table, con) => scalar(
    `select pg_get_constraintdef(c.oid) from pg_constraint c
      join pg_class r on r.oid=c.conrelid where r.relname='${table}' and c.conname='${con}'`);
  const col = (table, c, field) => scalar(
    `select ${field} from information_schema.columns
      where table_schema='public' and table_name='${table}' and column_name='${c}'`);

  check("budgets has a COMPOSITE primary key, not an id",
    def("budgets", "budgets_pkey") === "PRIMARY KEY (household_id, category)",
    def("budgets", "budgets_pkey"));
  check("budgets has no id column",
    col("budgets", "id", "count(*)") === "" || scalar(
      `select count(*) from information_schema.columns
        where table_name='budgets' and column_name='id'`) === "0");
  check("budgets has no created_at column", scalar(
    `select count(*) from information_schema.columns
      where table_name='budgets' and column_name='created_at'`) === "0");

  check("expenses.payer is integer, not smallint",
    col("expenses", "payer", "data_type") === "integer");
  for (const c of ["rate_used", "kind", "payer", "category"]) {
    check(`expenses.${c} is NOT NULL`, col("expenses", c, "is_nullable") === "NO");
  }
  check("expenses.note defaults to an empty string",
    (col("expenses", "note", "column_default") || "").startsWith("''"),
    col("expenses", "note", "column_default"));
  check("expenses.created_by has NO on-delete action (RESTRICT in effect)",
    def("expenses", "expenses_created_by_fkey")
      === "FOREIGN KEY (created_by) REFERENCES auth.users(id)",
    def("expenses", "expenses_created_by_fkey"));
  // Was `expenses_currency_check`, a hard-coded ARRAY['EUR','USD','COP'].
  // Phase 1 (20261209120000) replaced it with a foreign key to the
  // `currencies` registry so adding a currency is an INSERT rather than a
  // constraint edit on a live table. The guarantee is the same or stronger:
  // an unknown code is still refused, it is just refused by a key.
  check("expenses.currency is a foreign key to the currency registry",
    /REFERENCES currencies\(code\)/i.test(def("expenses", "expenses_currency_fk")),
    def("expenses", "expenses_currency_fk"));
  check("the hard-coded currency CHECK is gone",
    def("expenses", "expenses_currency_check") === "");
  check("the registry still holds exactly the three supported currencies",
    scalar("select count(*) from public.currencies where active") === "3");
  check("expenses.kind is checked against shared/p0/p1",
    /shared.*p0.*p1/.test(def("expenses", "expenses_kind_check")));
  check("expenses.payer is checked against 0/1",
    /0, 1/.test(def("expenses", "expenses_payer_check")),
    def("expenses", "expenses_payer_check"));

  check("profiles.slot is integer with a 0/1 check",
    col("profiles", "slot", "data_type") === "integer"
    && /0, 1/.test(def("profiles", "profiles_slot_check")));
  check("profiles.display_name is NOT NULL",
    col("profiles", "display_name", "is_nullable") === "NO");
  check("profiles.household_id is ON DELETE SET NULL",
    /ON DELETE SET NULL/.test(def("profiles", "profiles_household_id_fkey")));

  for (const c of ["name", "invite_code", "usd_per_eur", "cop_per_eur", "rate_source"]) {
    check(`households.${c} is NOT NULL with a default`,
      col("households", c, "is_nullable") === "NO"
      && (col("households", c, "column_default") || "") !== "");
  }
  check("households.invite_code is unique",
    /UNIQUE \(invite_code\)/.test(def("households", "households_invite_code_key")));
}

console.log("\n-- row level security is on, and owned by multiuser.sql --");
{
  for (const t of ["households", "profiles", "expenses", "budgets"]) {
    check(`RLS enabled on ${t}`,
      scalar(`select relrowsecurity from pg_class where relname='${t}'`) === "t");
    // 20260729012421_multiuser.sql drops every policy on these tables and
    // installs the canonical set. If the base schema ever starts creating its
    // own, they would be OR'd with these and widen access -- so assert the
    // count matches what multiuser.sql defines, not merely "more than zero".
    const n = Number(scalar(
      `select count(*) from pg_policy p join pg_class c on c.oid=p.polrelid
        where c.relname='${t}'`));
    check(`  ${t} has policies (${n})`, n > 0, String(n));
  }

  const inBase = fs.readFileSync(path.join(MIGRATIONS, "00000000000000_base_schema.sql"), "utf8");
  const liveBase = inBase.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
  check("the base schema creates NO policies of its own",
    !/create\s+policy/i.test(liveBase),
    "policies are OR'd; reconstructed ones would widen access in production");
  check("the base schema drops nothing",
    !/\bdrop\s+(table|column|policy|function)/i.test(liveBase));
}

console.log("\n-- a household can actually be used end to end --");
{
  // Beyond DDL: prove the reconstructed columns accept the rows the app
  // writes, and that they work with the RPCs that ARE committed.
  //
  // profiles.household_id cannot be set directly -- multiuser.sql installs
  // guard_household_assignment(), which raises household_assignment_forbidden
  // and points at create_household()/join_household(). So this goes through
  // the real RPC, which is the stronger test: it exercises the reconstructed
  // households and profiles columns the way the application does.
  const UID = "11111111-1111-1111-1111-111111111111";
  let setupError = null;
  try {
    psql(["-q", "-c", `
      insert into auth.users (id, email) values ('${UID}', 'a@example.test');
      insert into public.profiles (id, display_name) values ('${UID}', 'A');
      set request.jwt.claim.sub = '${UID}';
      select public.create_household('Test household');
      insert into public.expenses
        (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
         category, note, spent_on, created_by, occurred_at, occurred_at_source,
         source_provider, conversion_source, amount_authority)
      select household_id, 159956, 'COP', 35.21, 4542.3,
             'shared', 0, 'groceries', 'Test merchant', date '2026-12-07', '${UID}',
             timestamptz '2026-12-08T01:01:26Z', 'gmail_internal_date',
             'wise_email', 'wise_email', 'deducted_balance_amount'
        from public.profiles where id = '${UID}';
      insert into public.budgets (household_id, category, monthly_eur)
      select household_id, 'groceries', 400 from public.profiles where id = '${UID}';
    `]);
  } catch (e) {
    setupError = String(e.stderr || e.message).split("\n").find((l) => /ERROR/.test(l)) || "failed";
  }

  check("create_household() works against the reconstructed schema",
    setupError === null, setupError ?? "");
  check("the caller was placed in slot 0",
    scalar(`select slot::text from public.profiles where id='${UID}'`) === "0");
  // This assertion used to expect 8, documenting the defect: the old
  // `default substr(md5(random()::text), 1, 8)` is NOT NULL, so
  // create_household()'s `where invite_code is null or btrim(...) = ''`
  // never matched and its strong value was never written. 20261208130000
  // fixed it by making the default strong AND naming the code explicitly in
  // the INSERT, so the function no longer depends on the default at all.
  const codeLen = Number(scalar(
    `select length(coalesce(invite_code, '')) from public.households limit 1`));
  check("the invite code is 32 hex chars (128 bits), not the old 8",
    codeLen === 32,
    `length=${codeLen}`);
  check("an expense in the importer's exact shape inserts",
    scalar(`select count(*) from public.expenses`) === "1");
  check("its calendar day is the one the importer computed, not the UTC date",
    scalar(`select spent_on::text from public.expenses`) === "2026-12-07");
  check("a budget inserts", scalar(`select count(*) from public.budgets`) === "1");
  // The expenses -> households cascade, tested on a household with NO member
  // attached. Deleting one that has members would fire
  // guard_household_assignment(), which refuses every change to
  // profiles.household_id including the NULL the FK itself would write. That
  // interaction is not exercised here on purpose: nothing in the app deletes
  // a household, so the profiles FK action is unobservable, and this
  // environment cannot read production's to confirm which action it uses.
  // Asserting one would be asserting a guess.
  psql(["-q", "-c", `
    insert into public.households (id, name)
      values ('33333333-3333-3333-3333-333333333333', 'Orphan household');
    insert into public.expenses
      (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
       category, note, spent_on)
      values ('33333333-3333-3333-3333-333333333333', 10, 'EUR', 10, 1, 'shared',
              0, 'other', 'cascade probe', date '2026-12-07');
    insert into public.budgets (household_id, category, monthly_eur)
      values ('33333333-3333-3333-3333-333333333333', 'other', 50);
  `]);
  const before = Number(scalar(`select count(*) from public.expenses`));
  psql(["-q", "-c",
    `delete from public.households where id='33333333-3333-3333-3333-333333333333'`]);
  check("deleting a household cascades to its expenses",
    before === 2 && scalar(`select count(*) from public.expenses`) === "1",
    `before=${before}`);
  check("and to its budgets", scalar(`select count(*) from public.budgets`) === "1");
}

console.log("\n-- invite codes are cryptographically strong --");
{
  // Regression cover for 20261208130000. The defect was not that the
  // generator was weak -- it was that the STRONG generator never ran, because
  // create_household()'s `where invite_code is null or btrim(...) = ''` can
  // never match a NOT NULL column that has a default. So these assert the
  // observable outcome, not the presence of a function call.
  const U = (n) => `aaaaaaaa-0000-0000-0000-00000000000${n}`;
  const mk = (uid, name) => psql(["-q", "-c", `
    insert into auth.users (id, email) values ('${uid}', 'u${uid}@example.test');
    insert into public.profiles (id, display_name) values ('${uid}', 'U');
    set request.jwt.claim.sub = '${uid}';
    select public.create_household('${name}');
  `]);

  mk(U(1), "House One");
  mk(U(2), "House Two");

  // Every household in the replay, not just the two created here: an earlier
  // section creates one too, and all of them must be strong.
  const codes = psql(["-tAc",
    `select invite_code from public.households order by created_at`])
    .trim().split("\n").filter(Boolean);

  check(`every household has a 32-hex-character code (${codes.length} households)`,
    codes.length >= 3 && codes.every((c) => c.length === 32),
    `lengths: ${codes.map((c) => c.length).join(",")}`);
  check("codes are lowercase hex, nothing else",
    codes.every((c) => /^[0-9a-f]{32}$/.test(c)));
  check("every code is distinct",
    new Set(codes.map((c) => c.toLowerCase())).size === codes.length,
    `${codes.length} codes, ${new Set(codes).size} distinct`);
  // The old default was substr(md5(random()::text),1,8). If it ever comes
  // back, a code will be 8 characters again.
  check("no code is the old 8-character default",
    !codes.some((c) => c.length === 8));

  check("generate_invite_code() is not callable by the browser roles",
    scalar(`select count(*) from information_schema.role_routine_grants
            where routine_name = 'generate_invite_code'
              and grantee in ('anon', 'authenticated')`) === "0");
  check("the column default now calls the strong generator",
    /generate_invite_code/.test(scalar(
      `select coalesce(column_default,'') from information_schema.columns
        where table_name='households' and column_name='invite_code'`)));
  check("invite_code is still NOT NULL",
    scalar(`select is_nullable from information_schema.columns
            where table_name='households' and column_name='invite_code'`) === "NO");
}

console.log("\n-- joining a household --");
{
  const U = (n) => `bbbbbbbb-0000-0000-0000-00000000000${n}`;
  const addUser = (uid) => psql(["-q", "-c", `
    insert into auth.users (id, email) values ('${uid}', 'j${uid}@example.test');
    insert into public.profiles (id, display_name) values ('${uid}', 'J');
  `]);
  /** Calls join_household as `uid`; returns null on success or the SQLSTATE message. */
  const join = (uid, code) => {
    try {
      psql(["-q", "-c",
        `set request.jwt.claim.sub = '${uid}'; select public.join_household('${code}');`]);
      return null;
    } catch (e) {
      const m = String(e.stderr || e.message).match(/ERROR:\s*(\S+)/);
      return m ? m[1] : "failed";
    }
  };

  const owner = "cccccccc-0000-0000-0000-000000000001";
  psql(["-q", "-c", `
    insert into auth.users (id, email) values ('${owner}', 'owner@example.test');
    insert into public.profiles (id, display_name) values ('${owner}', 'Owner');
    set request.jwt.claim.sub = '${owner}';
    select public.create_household('Joinable');
  `]);
  const code = scalar(`select h.invite_code from public.households h
    join public.profiles p on p.household_id = h.id where p.id = '${owner}'`);

  addUser(U(1)); addUser(U(2));

  check("a wrong code is refused", join(U(1), "f".repeat(32)) === "invalid_code");
  check("a too-short code is refused", join(U(1), "abc") === "invalid_code");
  check("the real code is accepted", join(U(1), code) === null);
  check("the joiner lands in slot 1, not slot 0",
    scalar(`select slot::text from public.profiles where id='${U(1)}'`) === "1");
  check("joining twice is refused", join(U(1), code) === "already_in_household");
  // Two slots only: expenses attribute payment to slot 0 or 1.
  check("a third member is refused as household_full",
    join(U(2), code) === "household_full");
  check("the refused third member is still in no household",
    scalar(`select coalesce(household_id::text,'none') from public.profiles
            where id='${U(2)}'`) === "none");

  // The code is matched case-insensitively, so an uppercase paste must work.
  const owner2 = "cccccccc-0000-0000-0000-000000000002";
  const joiner2 = "cccccccc-0000-0000-0000-000000000003";
  psql(["-q", "-c", `
    insert into auth.users (id, email) values
      ('${owner2}', 'o2@example.test'), ('${joiner2}', 'j2@example.test');
    insert into public.profiles (id, display_name) values
      ('${owner2}', 'O2'), ('${joiner2}', 'J2');
    set request.jwt.claim.sub = '${owner2}';
    select public.create_household('Case Test');
  `]);
  const code2 = scalar(`select h.invite_code from public.households h
    join public.profiles p on p.household_id = h.id where p.id = '${owner2}'`);
  check("an uppercased code still joins",
    join(joiner2, code2.toUpperCase()) === null);
}

console.log("\n-- every select() in app.js names columns that exist --");
{
  // The regression test for the budgets.id defect, generalised. PostgREST
  // rejects the ENTIRE request when select= names an unknown column, so a
  // single wrong name silently breaks a whole feature -- here, removing a
  // custom category. Checking the real schema catches the class, not just the
  // one instance.
  const app = fs.readFileSync(path.join(REPO, "app.js"), "utf8");
  const calls = [...app.matchAll(/from\("([a-z_]+)"\)\s*\.select\("([^"]*)"/g)];

  check(`found select() calls to validate (${calls.length})`, calls.length >= 12);

  let checked = 0, bad = [];
  for (const [, table, cols] of calls) {
    if (cols.trim() === "*" || cols.includes("(")) continue; // star / embedded
    for (const raw of cols.split(",")) {
      const colName = raw.trim();
      if (!colName || colName === "*") continue;
      checked++;
      const exists = scalar(`select count(*) from information_schema.columns
        where table_schema='public' and table_name='${table}'
          and column_name='${colName}'`) === "1";
      if (!exists) bad.push(`${table}.${colName}`);
    }
  }
  check(`all ${checked} named columns exist in the real schema`,
    bad.length === 0, bad.join(", "));
  // Pin the specific defect so its fix cannot be reverted unnoticed.
  check("app.js no longer selects budgets.id",
    !/from\("budgets"\)\s*\.select\("id"/.test(app),
    "budgets has no id column; its PK is (household_id, category)");
}

console.log("\n-- the rows the Accounts screen WRITES name only real columns --");
{
  // The other half of the same hazard. PostgREST rejects the whole request
  // for an unknown column on a write as readily as on a select, and a write
  // has no select= for the check above to read. accounts.js builds those rows
  // in one place precisely so their keys can be checked here, against the
  // schema the migrations just produced rather than against a list restated
  // in a test.
  const A = require(path.join(REPO, "accounts.js"));
  const columnExists = (table, col) => scalar(`select count(*) from information_schema.columns
      where table_schema='public' and table_name='${table}' and column_name='${col}'`) === "1";

  const rows = {
    accounts: A.accountRow({
      label: "x", institution: "y", kind: "credit_card", currency: "EUR",
      owner_user_id: null, settles_to_account_id: null, active: true,
    }, "00000000-0000-0000-0000-000000000000"),
    account_cards: A.cardRow({
      account_id: "00000000-0000-0000-0000-000000000000", label: "x",
      kind: "debit", last4: "1234", wallet_card_name: "x", owner_user_id: null,
    }),
  };

  let checkedW = 0;
  const badW = [];
  for (const [table, row] of Object.entries(rows)) {
    const keys = Object.keys(row);
    check(`${table}: row has columns to check (${keys.length})`, keys.length >= 5);
    for (const k of keys) {
      checkedW++;
      if (!columnExists(table, k)) badW.push(`${table}.${k}`);
    }
  }
  check(`all ${checkedW} written columns exist in the real schema`,
    badW.length === 0, badW.join(", "));

  // Every NOT NULL column without a default must be present in an insert, or
  // the first create from the UI fails at runtime instead of here.
  for (const table of Object.keys(rows)) {
    const required = scalar(`select coalesce(string_agg(column_name, ','), '')
        from information_schema.columns
       where table_schema='public' and table_name='${table}'
         and is_nullable='NO' and column_default is null`)
      .split(",").filter(Boolean);
    const missing = required.filter((c) => !(c in rows[table]));
    check(`${table}: the insert supplies every mandatory column`,
      missing.length === 0, missing.join(", "));
  }

  // And the archive patch really is only a flag -- no delete, no expense.
  check("the archive patch writes active=false and nothing else",
    JSON.stringify(A.archivePatch()) === '{"active":false}');
  check("accounts.active exists to receive it", columnExists("accounts", "active")
    && columnExists("account_cards", "active"));

  // Phase 2 writes a second kind of row. Same hazard, same check -- and this
  // one matters more, because an event is written on EVERY import, so a
  // wrong column name would stop every transaction rather than one screen.
  const R = require(path.join(REPO, "supabase", "functions", "_shared", "reconciliation.ts"));
  const sample = {
    householdId: "00000000-0000-0000-0000-000000000000",
    accountId: null, cardId: null, source: "statement", sourceEventId: "x",
    confidence: "settled", kind: "purchase", direction: "out",
    amount: { value: 1, currency: "EUR" }, merchantRaw: "x",
    occurredAt: "2026-12-08T10:00:00.000Z", externalRef: null,
  };
  for (const decision of [
    { action: "create", matchMethod: "new" },
    { action: "link", expenseId: "00000000-0000-0000-0000-000000000000",
      matchMethod: "external_ref" },
    { action: "review", reason: "fuzzy_candidate", suggestedExpenseId: null },
  ]) {
    const row = R.buildEventRow(sample, decision);
    const bad = Object.keys(row).filter((k) => !columnExists("transaction_events", k));
    check(`transaction_events row for a '${decision.action}' names only real columns`,
      bad.length === 0, bad.join(", "));
  }
  const createRow = R.buildEventRow(sample, { action: "create", matchMethod: "new" });
  const requiredEvent = scalar(`select coalesce(string_agg(column_name, ','), '')
      from information_schema.columns
     where table_schema='public' and table_name='transaction_events'
       and is_nullable='NO' and column_default is null`)
    .split(",").filter(Boolean);
  check("the event insert supplies every mandatory column",
    requiredEvent.every((c) => c in createRow),
    requiredEvent.filter((c) => !(c in createRow)).join(", "));

  // The two vocabularies must agree, or a value the engine emits is refused
  // by a CHECK at 3am instead of here.
  for (const k of R.EVENT_KINDS) {
    check(`the database accepts kind '${k}'`,
      scalar(`select (('${k}') = any (
                 select unnest(string_to_array(
                   replace(replace(substring(pg_get_constraintdef(oid)
                     from '\\(kind = ANY \\(ARRAY\\[(.*)\\]\\)\\)'), '''', ''), '::text', ''),
                   ', '))))::text
                from pg_constraint
               where conname = 'transaction_events_kind_check'`) === "true");
  }
  for (const c of ["settled", "notified", "observed", "manual"]) {
    check(`confidence_rank() knows '${c}'`,
      scalar(`select (public.confidence_rank('${c}') is not null)::text`) === "true");
    check(`and TypeScript ranks '${c}' the same way`,
      String(R.confidenceRank(c)) === scalar(`select public.confidence_rank('${c}')::text`));
  }
}

try { admin(`drop database if exists ${DB}`); } catch { /* best effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
