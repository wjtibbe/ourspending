// The security properties the whole app rests on, asserted rather than
// assumed.
//
//   node tests/security-audit.test.js
//
// Every other schema test proves one feature's guarantees. This one proves
// the properties that must hold across EVERY table and EVERY function, now
// and after whatever is added next — which is the only way a rule like "no
// view may bypass RLS" survives the twentieth migration.
//
// It is written as a sweep over the live schema rather than a list of known
// names, so a table or function added later is covered the day it appears.
// That is the whole point: a hand-kept list is a list that gets forgotten.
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
const DB = "osaudit_test";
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
const run = (sql) => psql(["-q", "-c", sql]);

function reachable() { try { admin("select 1"); return true; } catch { return false; } }
if (!reachable()) {
  const msg = "no PostgreSQL reachable (set DATABASE_URL, or start a local cluster)";
  if (process.env.REQUIRE_DB === "1") {
    console.log("\n  FAIL  security audit could not run: " + msg);
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  console.log("\n  SKIP  security audit: " + msg);
  console.log("\n0 passed, 0 failed (skipped)");
  process.exit(0);
}

admin(`drop database if exists ${DB}`);
admin(`create database ${DB}`);
psql(["-q", "-f", SHIM]);
for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
  psql(["-q", "-f", path.join(MIGRATIONS, f)]);
}

// =====================================================================
console.log("-- every table has row level security --");
// =====================================================================
{
  // Not "the tables we remembered". Every table in `public`, so one added
  // next month without RLS fails this the day it is committed.
  const without = scalar(`
    select coalesce(string_agg(c.relname, ', ' order by c.relname), '')
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
  eq("no table in public is without RLS", without, "");

  const count = Number(scalar(`
    select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'`));
  check("and there are tables to check, so this is not vacuously true",
    count >= 20, String(count));
}

// =====================================================================
console.log("\n-- every view runs as the caller --");
// =====================================================================
{
  // A view without security_invoker runs with its OWNER's rights and
  // silently bypasses the RLS underneath it. Every reporting view in this
  // app reads financial data, so one of these is a cross-household leak.
  const bad = scalar(`
    select coalesce(string_agg(c.relname, ', ' order by c.relname), '')
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'v'
       and coalesce(array_to_string(c.reloptions, ','), '') !~ 'security_invoker=(true|on)'`);
  eq("no view bypasses RLS", bad, "");

  const views = Number(scalar(`
    select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'v'`));
  check("and there are views to check", views >= 5, String(views));
}

// =====================================================================
console.log("\n-- every SECURITY DEFINER function pins search_path --");
// =====================================================================
{
  // A SECURITY DEFINER function runs as its owner. Without a pinned
  // search_path, a caller who can create a schema can make it resolve
  // `now()` or a table name to something of their own choosing.
  const unpinned = scalar(`
    select coalesce(string_agg(p.proname, ', ' order by p.proname), '')
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef
       and (p.proconfig is null
            or not exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))`);
  eq("no SECURITY DEFINER function has a mutable search_path", unpinned, "");

  // And the same for the rest, which is where the audit found the last four.
  const unpinnedAny = scalar(`
    select coalesce(string_agg(p.proname, ', ' order by p.proname), '')
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f'
       and (p.proconfig is null
            or not exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))`);
  eq("nor does any other function in the schema", unpinnedAny, "");
}

// =====================================================================
console.log("\n-- trigger functions are not an API --");
// =====================================================================
{
  // A function that returns `trigger` exists to be fired by the database.
  // Reachable as /rest/v1/rpc/<name> it is an entry point nobody designed,
  // and three of these read across RLS by design.
  const callable = scalar(`
    select coalesce(string_agg(p.proname || ':' || r.rolname, ', ' order by p.proname), '')
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      cross join (select unnest(array['anon','authenticated']) as rolname) r
     where n.nspname = 'public'
       and p.prorettype = 'trigger'::regtype
       and has_function_privilege(r.rolname, p.oid, 'EXECUTE')`);
  eq("no trigger function is executable by anon or authenticated", callable, "");

  const triggers = Number(scalar(`
    select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prorettype = 'trigger'::regtype`));
  check("and there are trigger functions to check", triggers >= 4, String(triggers));
}

// =====================================================================
console.log("\n-- the credential tables deny everyone --");
// =====================================================================
{
  // RLS on with NO policies is the strongest setting there is: every client
  // role is denied every row, and only service_role (which bypasses RLS)
  // can read them. These five hold refresh tokens, PKCE verifiers and OAuth
  // state, so a policy here would WIDEN access. Asserted so that a
  // well-meaning "every table should have a policy" change fails loudly.
  const SECRETS = ["email_import_credentials", "email_import_oauth_states",
    "provider_credentials", "calendar_oauth_tokens"];
  SECRETS.forEach((t) => {
    const exists = scalar(`select count(*) from pg_tables
                            where schemaname='public' and tablename='${t}'`);
    if (exists === "0") { check(`${t} is not in this schema (skipped)`, true); return; }
    const policies = scalar(`select count(*) from pg_policies
                              where schemaname='public' and tablename='${t}'`);
    const rls = scalar(`select c.relrowsecurity from pg_class c
                         join pg_namespace n on n.oid=c.relnamespace
                        where n.nspname='public' and c.relname='${t}'`);
    check(`${t}: RLS on and deny-all`, rls === "t" && policies === "0",
      `rls=${rls} policies=${policies}`);
  });
}

// =====================================================================
console.log("\n-- anon cannot read a single financial row --");
// =====================================================================
{
  // The end-to-end version of all of the above. Not "is the grant right" but
  // "does an unauthenticated client get anything", which is the only
  // question that matters.
  const U1 = "11111111-1111-1111-1111-111111111111";
  run(`
    insert into auth.users (id, email) values ('${U1}', 'a@example.test');
    insert into public.profiles (id, display_name) values ('${U1}', 'Willem');
    set request.jwt.claim.sub = '${U1}';
    select public.create_household('Audit Test');
  `);
  const HH = scalar(`select household_id::text from public.profiles where id='${U1}'`);
  run(`insert into public.expenses
         (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
          category, note, spent_on, created_by)
       values ('${HH}', 99.99, 'EUR', 99.99, 1, 'shared', 0, 'other',
               'AUDIT ROW', current_date, '${U1}')`);
  run(`reset request.jwt.claim.sub`);

  const TABLES = ["expenses", "households", "profiles", "budgets", "accounts",
    "account_cards", "groceries", "calendar_events", "household_categories",
    "household_rates", "merchant_category_rules", "transaction_events",
    "recurring_rules", "statement_imports", "apple_pay_connections"];
  let leaked = [];
  TABLES.forEach((t) => {
    const exists = scalar(`select count(*) from pg_tables
                            where schemaname='public' and tablename='${t}'`);
    if (exists === "0") return;
    let n;
    try {
      n = psql(["-tAc", `set role anon; select count(*) from public.${t}; reset role;`])
        .split("\n").map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).pop();
    } catch {
      n = "DENIED";          // no privilege at all — stronger than zero rows
    }
    if (n !== "DENIED" && n !== "0") leaked.push(`${t}=${n}`);
  });
  eq("anon reads nothing from any of them", leaked.join(", "), "");
  check("and the row really is there for an authorised reader",
    scalar(`select count(*) from public.expenses where note = 'AUDIT ROW'`) === "1",
    "otherwise the test above passed because the table was empty");
}

// =====================================================================
console.log("\n-- the ledger's own invariants --");
// =====================================================================
{
  // The three that would cost real money if they lapsed.
  const sourceIdx = scalar(`
    select count(*) from pg_indexes where schemaname='public'
      and tablename='transaction_events' and indexdef like 'CREATE UNIQUE%'
      and indexdef like '%source%source_event_id%'`);
  eq("source-level idempotency is a unique index, not a hopeful check", sourceIdx, "1");

  const fingerprintIdx = scalar(`
    select count(*) from pg_indexes where schemaname='public'
      and tablename='transaction_events' and indexdef like 'CREATE UNIQUE%'
      and indexdef like '%fingerprint%'`);
  eq("so is the per-source fingerprint", fingerprintIdx, "1");

  const recurringIdx = scalar(`
    select count(*) from pg_indexes where schemaname='public'
      and tablename='recurring_rules' and indexdef like 'CREATE UNIQUE%'
      and indexdef like '%COALESCE%'`);
  eq("and one recurring rule per charge, NULL account included", recurringIdx, "1");

  // Nothing anywhere in the schema creates an expense from a recurring rule.
  const writers = scalar(`
    select coalesce(string_agg(p.proname, ', ' order by p.proname), '')
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and (p.proname like '%recurring%' or p.proname like '%recurrence%'
            or p.proname like '%statement%')
       and (p.prosrc ~* 'insert into[[:space:]]+public\\.expenses')`);
  eq("no recurrence or statement function inserts an expense", writers, "");
}

admin(`drop database if exists ${DB}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
