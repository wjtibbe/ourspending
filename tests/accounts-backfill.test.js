// Phase 1 — accounts, payment methods and the currency registry.
//
//   node tests/accounts-backfill.test.js
//
// The backfill in 20261209120000 runs ONCE, at migration time, against data
// that is already there. Replaying the migrations on an empty database
// therefore proves nothing about it: there is nothing to backfill. So this
// test applies every migration EXCEPT that one, seeds a household with a
// realistic mix of imported and hand-typed expenses, and only then applies
// it -- which is the order production saw.
//
// What it has to prove, from ROADMAP.md Phase 1:
//
//   * every pre-existing expense ends up attributed to an account;
//   * the totals the app shows are identical before and after -- this
//     migration must not move a cent or a date;
//   * a card can name the account that settles it, and cannot name one in
//     another household;
//   * adding a currency is one INSERT and no code change.
//
// Same database plumbing as migration-replay.test.js: DATABASE_URL, or a
// local socket as the postgres superuser; skips loudly without one unless
// REQUIRE_DB=1, which CI sets.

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
const DB = "osaccounts_test";
const URL = process.env.DATABASE_URL || null;
const PHASE1 = "20261209120000_accounts_and_currencies.sql";

const urlFor = (db) => `${URL.replace(/\/[^/?]*(\?.*)?$/, "")}/${db}`;

function psql(args, { db = DB, quiet = false } = {}) {
  const opts = { encoding: "utf8", stdio: ["pipe", "pipe", quiet ? "pipe" : "pipe"] };
  if (URL) return execFileSync("psql", ["-v", "ON_ERROR_STOP=1", urlFor(db), ...args], opts);
  const quoted = args.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`).join(" ");
  return execFileSync("su", ["postgres", "-c",
    `psql -v ON_ERROR_STOP=1 -d ${db} ${quoted}`], opts);
}
const admin = (sql) => psql(["-c", sql], { db: "postgres" });
const scalar = (sql) => psql(["-tAc", sql]).trim();
/** Runs SQL expected to fail; returns the SQLSTATE-ish message or null if it succeeded. */
const expectFail = (sql) => {
  try { psql(["-q", "-c", sql]); return null; }
  catch (e) {
    const m = String(e.stderr || e.message).match(/ERROR:\s*([^\n]+)/);
    return m ? m[1].trim() : "failed";
  }
};

function reachable() { try { admin("select 1"); return true; } catch { return false; } }

if (!reachable()) {
  const msg = "no PostgreSQL reachable (set DATABASE_URL, or start a local cluster)";
  if (process.env.REQUIRE_DB === "1") {
    console.log("\n  FAIL  accounts backfill could not run: " + msg);
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  console.log("\n  SKIP  accounts backfill: " + msg);
  console.log("\n0 passed, 0 failed (skipped)");
  process.exit(0);
}

// --- build the pre-Phase-1 world ------------------------------------------

const all = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
// Everything that predates the migration under test. The ones that come
// AFTER it are applied further down, in order, because they build on what it
// creates -- 20261209140000 adds account_cards, which references accounts, so
// folding it in here would fail before the test ever ran.
const before = all.filter((f) => f < PHASE1);
const after = all.filter((f) => f > PHASE1);

admin(`drop database if exists ${DB}`);
admin(`create database ${DB}`);
psql(["-q", "-f", SHIM]);
for (const f of before) psql(["-q", "-f", path.join(MIGRATIONS, f)]);

console.log("\n-- seed: a household as it looked before Phase 1 --");
{
  check("Phase 1 migration is not applied yet",
    scalar("select to_regclass('public.accounts') is null") === "t");

  const UID = "11111111-2222-3333-4444-555555555555";
  psql(["-q", "-c", `
    insert into auth.users (id, email) values ('${UID}', 'seed@example.test');
    insert into public.profiles (id, display_name) values ('${UID}', 'Seed');
    set request.jwt.claim.sub = '${UID}';
    select public.create_household('Backfill Test');

    -- 3 imported from Wise email, 2 typed by hand, across 3 currencies and
    -- two calendar days. Mirrors the real mix: most rows are manual.
    insert into public.expenses
      (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
       category, note, spent_on, created_by, source_provider, occurred_at,
       occurred_at_source)
    select p.household_id, v.amt, v.cur, v.eur, v.rate, 'shared', 0,
           'groceries', v.note, v.day, '${UID}', v.src, v.occ, v.occsrc
      from public.profiles p,
           (values
             (159956::numeric, 'COP', 35.21::numeric, 4542.3::numeric, 'a',
              date '2026-12-07', 'wise_email',
              timestamptz '2026-12-08T01:01:26Z', 'gmail_internal_date'),
             (6.27,  'USD', 5.80,  1.08, 'b', date '2026-12-06', 'wise_email',
              timestamptz '2026-12-06T10:00:00Z', 'gmail_internal_date'),
             (0.70,  'EUR', 0.70,  1.0,  'c', date '2026-12-06', 'wise_email',
              timestamptz '2026-12-06T11:00:00Z', 'gmail_internal_date'),
             (12.50, 'EUR', 12.50, 1.0,  'd', date '2026-12-05', null, null, null),
             (40000, 'COP', 8.81,  4542.3,'e', date '2026-12-05', null, null, null)
           ) as v(amt, cur, eur, rate, note, day, src, occ, occsrc)
     where p.id = '${UID}';
  `]);

  check("5 expenses seeded", scalar("select count(*) from public.expenses") === "5");
  check("3 of them came from an importer",
    scalar("select count(*) from public.expenses where source_provider is not null") === "3");
}

// Snapshot everything the app shows, to compare after.
const snap = () => ({
  count:   scalar("select count(*) from public.expenses"),
  eur:     scalar("select coalesce(sum(amount_eur),0)::text from public.expenses"),
  orig:    scalar("select coalesce(sum(amount_orig),0)::text from public.expenses"),
  days:    scalar("select string_agg(spent_on::text, ',' order by spent_on) from public.expenses"),
  digest:  scalar(`select md5(string_agg(
             id::text||'|'||amount_orig||'|'||currency||'|'||amount_eur||'|'||
             coalesce(rate_used::text,'')||'|'||kind||'|'||payer||'|'||category||'|'||
             coalesce(note,'')||'|'||spent_on, ',' order by id))
           from public.expenses`),
});
const pre = snap();

// --- apply Phase 1 ---------------------------------------------------------

psql(["-q", "-f", path.join(MIGRATIONS, PHASE1)]);
const post = snap();

console.log("\n-- the migration moved no money and no dates --");
{
  check("no expense was added or deleted", pre.count === post.count, `${pre.count} -> ${post.count}`);
  check("total in EUR is identical", pre.eur === post.eur, `${pre.eur} -> ${post.eur}`);
  check("total in original currency is identical", pre.orig === post.orig);
  check("every spent_on is unchanged", pre.days === post.days);
  // The strongest form: every user-visible field of every row, hashed.
  check("every existing column of every row is byte-identical",
    pre.digest === post.digest, "a value changed that should not have");
}

console.log("\n-- every expense is attributed --");
{
  check("no expense is left without an account",
    scalar("select count(*) from public.expenses where account_id is null") === "0");
  check("no expense is left without a verification",
    scalar("select count(*) from public.expenses where verification is null") === "0");

  check("imported rows are 'notified', not 'settled'",
    scalar(`select count(*) from public.expenses
             where source_provider is not null and verification = 'notified'`) === "3",
    "an email says it happened; nothing has confirmed settlement");
  check("hand-typed rows are 'manual'",
    scalar(`select count(*) from public.expenses
             where source_provider is null and verification = 'manual'`) === "2");

  check("one account was created per importer seen in the data",
    scalar("select count(*) from public.accounts where label = 'Wise Email'") === "1");
  check("and one 'Unspecified' account for the hand-typed rows",
    scalar("select count(*) from public.accounts where label = 'Unspecified'") === "1");
  check("exactly two accounts, not one per expense",
    scalar("select count(*) from public.accounts") === "2");

  check("imported expenses point at the Wise account",
    scalar(`select count(*) from public.expenses e join public.accounts a on a.id = e.account_id
             where e.source_provider = 'wise_email' and a.label = 'Wise Email'`) === "3");
  check("manual expenses point at Unspecified",
    scalar(`select count(*) from public.expenses e join public.accounts a on a.id = e.account_id
             where e.source_provider is null and a.label = 'Unspecified'`) === "2");
  check("accounts belong to the expense's own household",
    scalar(`select count(*) from public.expenses e join public.accounts a on a.id = e.account_id
             where a.household_id <> e.household_id`) === "0");
}

console.log("\n-- re-running the backfill changes nothing --");
{
  const again = snap();
  psql(["-q", "-f", path.join(MIGRATIONS, PHASE1)]);
  check("a second application is a no-op", snap().digest === again.digest);
  check("and creates no duplicate accounts",
    scalar("select count(*) from public.accounts") === "2");
}

console.log("\n-- settlement links --");
{
  const hh = scalar("select id::text from public.households limit 1");
  psql(["-q", "-c", `
    insert into public.accounts (household_id, institution, kind, label, currency)
    values ('${hh}', 'abnamro', 'payment', 'ABN Current', 'EUR'),
           ('${hh}', 'ics', 'credit_card', 'ICS Mastercard', 'EUR');
    update public.accounts set settles_to_account_id =
      (select id from public.accounts where label = 'ABN Current')
     where label = 'ICS Mastercard';
  `]);
  check("a credit card can name the account that settles it",
    scalar(`select a2.label from public.accounts a1
             join public.accounts a2 on a2.id = a1.settles_to_account_id
            where a1.label = 'ICS Mastercard'`) === "ABN Current");

  check("an account cannot settle to itself",
    (expectFail(`update public.accounts set settles_to_account_id = id
                  where label = 'ABN Current'`) || "").includes("accounts_no_self_settlement"));

  // The cross-household case a CHECK cannot catch.
  const other = "99999999-8888-7777-6666-555555555555";
  psql(["-q", "-c", `
    insert into public.households (id, name) values ('${other}', 'Other House');
    insert into public.accounts (household_id, institution, kind, label, currency)
    values ('${other}', 'other', 'payment', 'Foreign Account', 'EUR');
  `]);
  check("a card cannot settle to an account in another household",
    (expectFail(`update public.accounts set settles_to_account_id =
                   (select id from public.accounts where label = 'Foreign Account')
                  where label = 'ICS Mastercard'`) || "")
      .includes("settlement_account_other_household"),
    "Phase 2 would otherwise reconcile across the household boundary");

  check("duplicate labels in one household are refused",
    (expectFail(`insert into public.accounts (household_id, institution, kind, label, currency)
                 values ('${hh}', 'x', 'payment', 'ABN Current', 'EUR')`) || "")
      .includes("accounts_label_unique"));
}

console.log("\n-- the currency registry replaces the hard-coded lists --");
{
  check("the three supported currencies are seeded",
    scalar("select count(*) from public.currencies where code in ('EUR','USD','COP')") === "3");
  check("KES is NOT seeded -- there is no KES account yet",
    scalar("select count(*) from public.currencies where code = 'KES'") === "0");
  check("COP is recorded as a zero-decimal currency",
    scalar("select decimals::text from public.currencies where code='COP'") === "0");
  check("COP keeps its rate plausibility band",
    scalar("select min_per_eur::text||'-'||max_per_eur::text from public.currencies where code='COP'")
      === "2500-9000");

  check("the hard-coded CHECK is gone from expenses",
    scalar(`select count(*) from pg_constraint where conname='expenses_currency_check'`) === "0");
  check("replaced by a foreign key to the registry",
    scalar(`select count(*) from pg_constraint where conname='expenses_currency_fk'`) === "1");
  check("and the same for profiles.preferred_currency",
    scalar(`select count(*) from pg_constraint where conname='profiles_preferred_currency_fk'`) === "1"
    && scalar(`select count(*) from pg_constraint where conname='profiles_preferred_currency_check'`) === "0");

  // An unknown currency is still refused -- the registry must not be a hole.
  const hh = scalar("select id::text from public.households limit 1");
  check("an unknown currency is still rejected",
    (expectFail(`insert into public.expenses
                   (household_id, amount_orig, currency, amount_eur, rate_used, kind,
                    payer, category, note, spent_on)
                 values ('${hh}', 1, 'XXX', 1, 1, 'shared', 0, 'other', 'x', current_date)`) || "")
      .includes("expenses_currency_fk"));

  // THE acceptance criterion: adding a currency is one INSERT, no code change.
  psql(["-q", "-c", `insert into public.currencies (code, name, decimals, round_up_to)
                     values ('KES', 'Kenyan shilling', 2, 0.01)`]);
  const ok = expectFail(`insert into public.expenses
      (household_id, amount_orig, currency, amount_eur, rate_used, kind,
       payer, category, note, spent_on)
    values ('${hh}', 500, 'KES', 3.40, 147.0, 'shared', 0, 'other', 'nairobi', current_date)`);
  check("adding a currency is ONE insert, after which expenses in it are accepted",
    ok === null, ok ?? "");
  psql(["-q", "-c", `delete from public.expenses where note='nairobi';
                     delete from public.currencies where code='KES'`]);
}

console.log("\n-- the later migrations land on a backfilled database --");
{
  // The backfill is not the end of Phase 1: 20261209140000 adds cards and
  // per-household rates on top of it, and drops accounts.wallet_card_names.
  // Applying it to a database that already HAS backfilled expenses is the
  // case production will actually meet, and it must still not touch money.
  const beforeLater = snap();
  check("there are later migrations to apply (" + after.length + ")", after.length > 0);
  for (const f of after) psql(["-q", "-f", path.join(MIGRATIONS, f)]);
  check("no expense changed when the later migrations ran",
    snap().digest === beforeLater.digest);
  check("account_cards exists", scalar("select to_regclass('public.account_cards') is not null") === "t");
  check("household_rates exists", scalar("select to_regclass('public.household_rates') is not null") === "t");
  check("the per-account wallet name array is gone, replaced by per-card names",
    scalar(`select count(*) from information_schema.columns
             where table_name='accounts' and column_name='wallet_card_names'`) === "0");
  check("a card can be attached to a backfilled account",
    (() => {
      const acc = scalar("select id::text from public.accounts where label='ABN Current'");
      psql(["-q", "-c", `insert into public.account_cards (account_id, label, kind, last4)
                         values ('${acc}', 'Willem debit', 'debit', '1234')`]);
      return scalar(`select count(*) from public.account_cards
                      where account_id='${acc}' and last4='1234'`) === "1";
    })());
  check("two cards on one account can belong to different people",
    (() => {
      const acc = scalar("select id::text from public.accounts where label='ABN Current'");
      const uid = scalar("select id::text from auth.users limit 1");
      psql(["-q", "-c", `insert into public.account_cards (account_id, label, kind, owner_user_id)
                         values ('${acc}', 'Steffie debit', 'debit', '${uid}')`]);
      return scalar(`select count(*) from public.account_cards where account_id='${acc}'`) === "2";
    })());
  check("a second Wallet name identical to the first is refused",
    (() => {
      const acc = scalar("select id::text from public.accounts where label='ABN Current'");
      psql(["-q", "-c", `update public.account_cards set wallet_card_name='abn debit 1234'
                          where label='Willem debit'`]);
      return (expectFail(`update public.account_cards set wallet_card_name='ABN Debit 1234'
                           where label='Steffie debit'`) || "")
        .includes("account_cards_wallet_name_unique");
    })(),
    "Phase 4 maps an Apple Pay event to exactly one card by that name");
}

console.log("\n-- household isolation --");
{
  check("accounts has RLS enabled",
    scalar("select relrowsecurity::text from pg_class where relname='accounts'") === "true");
  check("it has all four household-scoped policies",
    scalar(`select count(*) from pg_policy p join pg_class c on c.oid=p.polrelid
             where c.relname='accounts'`) === "4");
  check("anon cannot read accounts",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='accounts' and grantee='anon'`) === "0");
  check("currencies is readable by signed-in users (it is reference data)",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='currencies' and grantee='authenticated'
               and privilege_type='SELECT'`) === "1");
}

try { admin(`drop database if exists ${DB}`); } catch { /* best effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
