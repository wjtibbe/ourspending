// Phase 2 — the parts of the reconciliation engine that live in the database.
//
//   node tests/reconciliation-schema.test.js
//
// tests/reconciliation.test.ts proves the matching rules. It cannot prove the
// guarantees PostgreSQL makes, and those carry just as much weight:
//
//   * source-level idempotency is a UNIQUE INDEX, so a race between two
//     syncs cannot create the same observation twice even if both pass the
//     in-memory check;
//   * an event can never point at another household's expense -- a FOREIGN
//     KEY cannot express that, so it is a trigger, and a trigger that is
//     never tested is a comment;
//   * expenses.manual_overrides is written by a trigger that must fire for a
//     person and must NOT fire for the importer, which is the whole
//     mechanism behind "manual corrections are preserved".
//
// Same plumbing as migration-replay.test.js: DATABASE_URL, or a local socket
// as the postgres superuser. Skips loudly without one unless REQUIRE_DB=1,
// which CI sets.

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
const DB = "osrecon_test";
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
    console.log("\n  FAIL  reconciliation schema could not run: " + msg);
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  console.log("\n  SKIP  reconciliation schema: " + msg);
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
  select public.create_household('Recon Test');
`);
run(`
  set request.jwt.claim.sub = '${U2}';
  select public.create_household('Other House');
`);

const HH1 = scalar(`select household_id::text from public.profiles where id = '${U1}'`);
const HH2 = scalar(`select household_id::text from public.profiles where id = '${U2}'`);

run(`
  insert into public.accounts (household_id, institution, kind, label, currency)
  values ('${HH1}', 'ABN AMRO', 'payment', 'ABN Current', 'EUR'),
         ('${HH1}', 'Amex', 'credit_card', 'Amex Green', 'EUR'),
         ('${HH2}', 'Bancolombia', 'payment', 'Bancolombia', 'COP');
  update public.accounts set settles_to_account_id =
    (select id from public.accounts where label = 'ABN Current')
   where label = 'Amex Green';
`);
const ACC1 = scalar(`select id::text from public.accounts where label='ABN Current'`);
const ACC2 = scalar(`select id::text from public.accounts where label='Bancolombia'`);

const newExpense = (hh, note, amount = 12.5) => {
  run(`insert into public.expenses
        (household_id, amount_orig, currency, amount_eur, rate_used, kind, payer,
         category, note, spent_on, created_by, verification)
       values ('${hh}', ${amount}, 'EUR', ${amount}, 1, 'shared', 0, 'groceries',
               '${note}', date '2026-12-08', '${U1}', 'notified')`);
  return scalar(`select id::text from public.expenses where note = '${note}'`);
};

console.log("-- the table exists and is shaped as the engine expects --");
{
  check("transaction_events exists",
    scalar("select to_regclass('public.transaction_events') is not null") === "t");
  check("the review-queue view exists",
    scalar("select to_regclass('public.transaction_review_queue') is not null") === "t");
  check("expenses gained is_transfer, counterpart and manual_overrides",
    scalar(`select count(*) from information_schema.columns
             where table_name='expenses'
               and column_name in ('is_transfer','counterpart_account_id','manual_overrides')`) === "3");
  check("is_transfer defaults to false and is NOT NULL",
    scalar(`select is_nullable || '/' || coalesce(column_default,'-')
              from information_schema.columns
             where table_name='expenses' and column_name='is_transfer'`) === "NO/false");
  check("manual_overrides defaults to an empty array",
    scalar(`select count(*) from public.expenses where manual_overrides <> '{}'`) === "0");
}

console.log("\n-- the confidence ladder agrees with the TypeScript --");
{
  check("settled > notified > observed > manual",
    scalar(`select (public.confidence_rank('settled') > public.confidence_rank('notified')
                and public.confidence_rank('notified') > public.confidence_rank('observed')
                and public.confidence_rank('observed') > public.confidence_rank('manual'))::text`) === "true");
  check("an unknown confidence ranks NULL, so no comparison against it is true",
    scalar("select coalesce(public.confidence_rank('guesswork')::text, 'null')") === "null");
}

const insertEvent = (over = {}) => {
  const o = {
    household_id: `'${HH1}'`, account_id: `'${ACC1}'`, source: `'wise_email'`,
    source_event_id: `'msg-${Math.random().toString(36).slice(2, 10)}'`,
    confidence: `'notified'`, kind: `'purchase'`, direction: `'out'`,
    amount_value: "12.5", amount_currency: `'EUR'`,
    occurred_at: `timestamptz '2026-12-08T10:00:00Z'`,
    ...over,
  };
  const cols = Object.keys(o).join(", ");
  const vals = Object.values(o).join(", ");
  return `insert into public.transaction_events (${cols}) values (${vals})`;
};

console.log("\n-- source-level idempotency is enforced by the database --");
{
  run(insertEvent({ source_event_id: `'msg-dup'` }));
  const err = expectFail(insertEvent({ source_event_id: `'msg-dup'` }));
  check("the same source + source_event_id twice is refused",
    (err || "").includes("transaction_events_source_id_unique"),
    "a race between two syncs must not create the observation twice");

  run(insertEvent({ source: `'statement'`, source_event_id: `'msg-dup'` }));
  check("a DIFFERENT source may reuse the same id",
    scalar(`select count(*) from public.transaction_events where source_event_id='msg-dup'`) === "2",
    "ids are only unique within the provider that issued them");

  run(insertEvent({ source_event_id: "null" }));
  run(insertEvent({ source_event_id: "null" }));
  check("events with no id are not held to the unique index",
    scalar(`select count(*) from public.transaction_events where source_event_id is null`) === "2");
}

console.log("\n-- per-source fingerprints --");
{
  run(insertEvent({ source: `'legacy'`, source_event_id: "null", fingerprint: `'ah|12.5000|EUR|2026-12-08T10:00'` }));
  const err = expectFail(insertEvent({
    source: `'legacy'`, source_event_id: "null", fingerprint: `'ah|12.5000|EUR|2026-12-08T10:00'`,
  }));
  check("the same fingerprint twice within one source is refused",
    (err || "").includes("transaction_events_fingerprint_unique"));
  check("the SAME fingerprint in a different source is allowed",
    expectFail(insertEvent({
      source: `'legacy2'`, source_event_id: "null",
      fingerprint: `'ah|12.5000|EUR|2026-12-08T10:00'`,
    })) === null,
    "two sources describing one purchase is the normal case, not a duplicate");
  check("the same fingerprint in another household is allowed",
    expectFail(insertEvent({
      household_id: `'${HH2}'`, account_id: `'${ACC2}'`, amount_currency: `'COP'`,
      amount_value: "50000", source: `'legacy'`, source_event_id: "null",
      fingerprint: `'ah|12.5000|EUR|2026-12-08T10:00'`,
    })) === null);
}

console.log("\n-- the vocabulary is closed --");
{
  check("an unknown confidence is refused",
    (expectFail(insertEvent({ confidence: `'pretty_sure'` })) || "")
      .includes("transaction_events_confidence_check"));
  check("an unknown kind is refused",
    (expectFail(insertEvent({ kind: `'vibe'` })) || "")
      .includes("transaction_events_kind_check"));
  check("an unknown direction is refused",
    (expectFail(insertEvent({ direction: `'sideways'` })) || "")
      .includes("transaction_events_direction_check"));
  check("an unknown match_method is refused",
    (expectFail(insertEvent({ match_method: `'i_reckon'` })) || "")
      .includes("transaction_events_match_method_check"));
  check("an unknown review_reason is refused",
    (expectFail(insertEvent({ needs_review: "true", review_reason: `'dunno'` })) || "")
      .includes("transaction_events_review_reason_check"));
  check("a zero amount is refused",
    (expectFail(insertEvent({ amount_value: "0" })) || "")
      .includes("transaction_events_amount_nonzero"));
  check("an unknown currency is refused by the registry foreign key",
    (expectFail(insertEvent({ amount_currency: `'XXX'` })) || "")
      .includes("amount_currency"));
  check("reviewed_at without a reviewer is refused",
    (expectFail(insertEvent({ reviewed_at: "now()" })) || "")
      .includes("transaction_events_reviewed_pair"));
}

console.log("\n-- an event can never reach across the household boundary --");
{
  const mine = newExpense(HH1, "mine");
  const theirs = newExpense(HH2, "theirs");

  check("linking to an expense in my own household is fine",
    expectFail(insertEvent({ expense_id: `'${mine}'` })) === null);
  check("linking to ANOTHER household's expense is refused",
    (expectFail(insertEvent({ expense_id: `'${theirs}'` })) || "")
      .includes("event_expense_other_household"),
    "this is the one defect that would leak spending between households");
  check("suggesting another household's expense is refused too",
    (expectFail(insertEvent({ needs_review: "true", review_reason: `'fuzzy_candidate'`,
                              suggested_expense_id: `'${theirs}'` })) || "")
      .includes("event_suggestion_other_household"),
    "a review queue that shows another household's rows is the same leak");
  check("naming another household's account is refused",
    (expectFail(insertEvent({ account_id: `'${ACC2}'` })) || "")
      .includes("event_account_other_household"));
  check("an UPDATE cannot move a link across the boundary either",
    (expectFail(`update public.transaction_events set expense_id = '${theirs}'
                  where source_event_id = 'msg-dup' and source = 'wise_email'`) || "")
      .includes("event_expense_other_household"),
    "guarding only INSERT would leave the door open");
}

console.log("\n-- manual corrections are recorded, and only a person's --");
{
  const e = newExpense(HH1, "manual-test", 20);

  // The importer and the engine run as service_role.
  run(`set role service_role;
       update public.expenses set note = 'importer rewrote this' where id = '${e}';
       reset role;`);
  check("an importer's write records NO manual override",
    scalar(`select coalesce(array_length(manual_overrides,1),0)::text
              from public.expenses where id='${e}'`) === "0",
    "service_role is the engine; its corrections are not a person's");

  // A person editing in the app comes through as `authenticated`. The JWT claim
  // has to be set in the SAME session: expenses' RLS policy resolves the
  // household through my_household() -> auth.uid(), and without a claim the
  // UPDATE matches no rows, the trigger never fires, and the test would pass
  // vacuously by proving nothing happened.
  run(`set request.jwt.claim.sub = '${U1}';
       set role authenticated;
       update public.expenses set note = 'Lunch with Steffie', category = 'dining'
        where id = '${e}';
       reset role;`);
  check("a person's edit records the columns they changed",
    scalar(`select array_to_string(manual_overrides, ',')
              from public.expenses where id='${e}'`).split(",").sort().join(",") === "category,note");

  run(`set request.jwt.claim.sub = '${U1}';
       set role authenticated;
       update public.expenses set note = 'Lunch, again' where id = '${e}';
       reset role;`);
  check("editing the same column twice does not duplicate it",
    scalar(`select array_length(manual_overrides,1)::text from public.expenses where id='${e}'`) === "2");

  run(`set request.jwt.claim.sub = '${U1}';
       set role authenticated;
       update public.expenses set spent_on = date '2026-12-07', amount_orig = 25,
                                  payer = 1, is_transfer = true
        where id = '${e}';
       reset role;`);
  check("every protected column is tracked",
    ["amount_orig", "category", "is_transfer", "note", "payer", "spent_on"].every((c) =>
      scalar(`select (manual_overrides @> array['${c}'])::text
                from public.expenses where id='${e}'`) === "true"));

  run(`set request.jwt.claim.sub = '${U1}';
       set role authenticated;
       update public.expenses set source_provider = 'wise_email' where id = '${e}';
       reset role;`);
  check("provenance columns are NOT treated as manual edits",
    scalar(`select (manual_overrides @> array['source_provider'])::text
              from public.expenses where id='${e}'`) === "false",
    "where a row came from is the importer's to correct, not the user's to own");

  const untouched = newExpense(HH1, "untouched");
  check("an expense nobody edited keeps an empty list",
    scalar(`select array_length(manual_overrides,1) is null
              from public.expenses where id='${untouched}'`) === "t");

  // service_role must not be able to erase the record of a person's edit by
  // accident -- it can only write the column deliberately.
  run(`set role service_role;
       update public.expenses set note = 'engine note' where id = '${e}';
       reset role;`);
  check("an engine write afterwards does not clear the overrides",
    scalar(`select (manual_overrides @> array['note'])::text
              from public.expenses where id='${e}'`) === "true");
}

console.log("\n-- the review queue --");
{
  run(`update public.transaction_events set needs_review = false, review_reason = null`);
  const e = newExpense(HH1, "queued");
  run(insertEvent({ source: `'statement'`, source_event_id: `'line-q'`, confidence: `'settled'`,
                    needs_review: "true", review_reason: `'fuzzy_candidate'`,
                    suggested_expense_id: `'${e}'` }));
  check("a flagged event appears in the queue",
    scalar(`select count(*) from public.transaction_review_queue
             where review_reason = 'fuzzy_candidate'`) === "1");
  run(`update public.transaction_events
          set reviewed_at = now(), reviewed_by = '${U1}'
        where review_reason = 'fuzzy_candidate'`);
  check("reviewing it removes it from the queue",
    scalar("select count(*) from public.transaction_review_queue") === "0");
  check("but the event itself is kept",
    scalar(`select count(*) from public.transaction_events
             where review_reason = 'fuzzy_candidate'`) === "1",
    "the queue is a view over history, not a worklist that is consumed");
  check("the view runs as the caller, so RLS still applies",
    scalar(`select count(*) from pg_class c join pg_rewrite r on r.ev_class = c.oid
             where c.relname = 'transaction_review_queue'
               and c.reloptions::text like '%security_invoker=true%'`) === "1");
}

console.log("\n-- household isolation on the table itself --");
{
  check("RLS is enabled",
    scalar(`select relrowsecurity::text from pg_class where relname='transaction_events'`) === "true");
  check("it has all four household-scoped policies",
    scalar(`select count(*) from pg_policy p join pg_class c on c.oid=p.polrelid
             where c.relname='transaction_events'`) === "4");
  check("anon has no grant on the events table",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='transaction_events' and grantee='anon'`) === "0");
  check("anon has no grant on the review queue either",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='transaction_review_queue' and grantee='anon'`) === "0");
}

console.log("\n-- existing financial data is untouched --");
{
  check("every pre-existing expense still reads as spend",
    scalar(`select count(*) from public.expenses where is_transfer`) === "1",
    "only the one row a test deliberately flagged");
  check("no expense lost its amount or its date",
    scalar(`select count(*) from public.expenses
             where amount_orig is null or spent_on is null`) === "0");
  check("deleting an expense does not delete the events that observed it",
    (() => {
      const e = newExpense(HH1, "to-delete");
      run(insertEvent({ source: `'statement'`, source_event_id: `'line-del'`,
                        expense_id: `'${e}'` }));
      run(`delete from public.expenses where id = '${e}'`);
      return scalar(`select count(*) from public.transaction_events
                      where source_event_id='line-del' and expense_id is null`) === "1";
    })(),
    "an observation is a fact about the world; deleting the ledger row does not unmake it");
}

try { admin(`drop database if exists ${DB}`); } catch { /* best effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
