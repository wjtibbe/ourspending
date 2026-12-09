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

console.log("\n-- Phase 3: reversals --");
{
  const mine = scalar(`select id::text from public.expenses where note='mine'`);
  const theirs = scalar(`select id::text from public.expenses where note='theirs'`);
  check("an event can record the expense it undid",
    expectFail(insertEvent({ source: `'wise_email'`, source_event_id: `'rev-1'`,
                             kind: `'refund'`, direction: `'in'`,
                             match_method: `'reversal'`,
                             reverses_expense_id: `'${mine}'` })) === null);
  check("'reversal' is an accepted match_method",
    scalar(`select count(*) from public.transaction_events
             where match_method = 'reversal'`) === "1");
  check("reversing ANOTHER household's expense is refused",
    (expectFail(insertEvent({ source: `'wise_email'`, source_event_id: `'rev-2'`,
                              reverses_expense_id: `'${theirs}'` })) || "")
      .includes("event_reversal_other_household"),
    "the guard covers all three expense references, not just two");
  check("'reversal_target_not_found' is an accepted review reason",
    expectFail(insertEvent({ source: `'wise_email'`, source_event_id: `'rev-3'`,
                             needs_review: "true",
                             review_reason: `'reversal_target_not_found'` })) === null);
  check("an unknown review reason is still refused",
    (expectFail(insertEvent({ source: `'x'`, source_event_id: `'rev-4'`,
                              needs_review: "true", review_reason: `'maybe'` })) || "")
      .includes("transaction_events_review_reason_check"));
  check("deleting the reversed expense leaves the event behind",
    (() => {
      const e = newExpense(HH1, "to-reverse");
      run(insertEvent({ source: `'wise_email'`, source_event_id: `'rev-5'`,
                        reverses_expense_id: `'${e}'` }));
      run(`delete from public.expenses where id = '${e}'`);
      return scalar(`select count(*) from public.transaction_events
                      where source_event_id='rev-5' and reverses_expense_id is null`) === "1";
    })());
}

console.log("\n-- Phase 3: rate pairs are data, not code --");
{
  // The seeding in 20261209180000 runs against households that ALREADY
  // exist, so replaying the migrations onto an empty database proves nothing
  // about it -- the same trap accounts-backfill.test.js exists for. The
  // households here were created after the replay, so the migration file is
  // applied once more, which is also the idempotence check.
  run(`update public.households set usd_per_eur = 1.08, cop_per_eur = 4542.3
        where id = '${HH1}'`);
  // Re-applying ONE migration out of order is not what production does, and
  // it shows: 20261209180000 drops and recreates the review_reason CHECK, so
  // running it after 20261209200000 narrows the vocabulary again. Every
  // migration from here on is replayed in order, exactly as a real run would.
  const replayFrom = (first) =>
    fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql") && f >= first).sort()
      .forEach((f) => psql(["-q", "-f", path.join(MIGRATIONS, f)]));
  replayFrom("20261209180000_reversals_and_rates.sql");

  check("the legacy pair was seeded into household_rates",
    scalar(`select count(*) from public.household_rates
             where household_id='${HH1}' and currency in ('EUR','USD','COP')`) === "3");
  check("EUR is stored as 1, so a lookup has no special case",
    scalar(`select per_eur::text from public.household_rates
             where household_id='${HH1}' and currency='EUR'`) === "1");
  check("the seeded rate matches what the household column held",
    scalar(`select (r.per_eur = h.usd_per_eur)::text
              from public.household_rates r join public.households h on h.id = r.household_id
             where r.household_id='${HH1}' and r.currency='USD'`) === "true");
  check("every household gets EUR",
    scalar(`select count(*) from public.household_rates
             where household_id='${HH2}' and currency='EUR'`) === "1");
  check("a second household is seeded from ITS OWN columns, not the first's",
    scalar(`select (r.per_eur = h.cop_per_eur)::text
              from public.household_rates r join public.households h on h.id = r.household_id
             where r.household_id='${HH2}' and r.currency='COP'`) === "true",
    "households.cop_per_eur carries a default, so every household has one");
  check("a household whose rate is not usable gets no invented pair",
    (() => {
      // usd_per_eur is NOT NULL with a default, so the unusable case that can
      // actually occur is zero, not null. A zero rate would divide an amount
      // by nothing, so it must not be copied into the registry.
      run(`insert into public.households (id, name, invite_code, usd_per_eur, cop_per_eur)
           values ('33333333-3333-3333-3333-333333333333', 'No Rates', 'norate99', 0, 4600)`);
      replayFrom("20261209180000_reversals_and_rates.sql");
      const usd = scalar(`select count(*) from public.household_rates
                           where household_id='33333333-3333-3333-3333-333333333333'
                             and currency='USD'`);
      const cop = scalar(`select count(*) from public.household_rates
                           where household_id='33333333-3333-3333-3333-333333333333'
                             and currency='COP'`);
      return usd === "0" && cop === "1";
    })(),
    "an unusable rate must stay missing rather than become a guess");

  check("re-running the migration does not overwrite an edited rate",
    (() => {
      run(`update public.household_rates set per_eur = 1.5
            where household_id='${HH1}' and currency='USD'`);
      replayFrom("20261209180000_reversals_and_rates.sql");
      const after = scalar(`select per_eur::text from public.household_rates
                             where household_id='${HH1}' and currency='USD'`);
      run(`update public.household_rates set per_eur = 1.08
            where household_id='${HH1}' and currency='USD'`);
      return after === "1.5";
    })(),
    "a household that has since corrected its rate must keep the correction");

  check("adding a pair is ONE insert",
    expectFail(`insert into public.currencies (code, name, decimals, round_up_to)
                values ('KES', 'Kenyan shilling', 2, 0.01);
                insert into public.household_rates (household_id, currency, per_eur)
                values ('${HH1}', 'KES', 147.0)`) === null);
  check("a non-positive rate is refused",
    (expectFail(`insert into public.household_rates (household_id, currency, per_eur)
                 values ('${HH1}', 'GBP', 0)`) || "").includes("household_rates_positive"),
    "a zero rate would divide an amount by nothing");
  check("a currency outside the registry is refused",
    (expectFail(`insert into public.household_rates (household_id, currency, per_eur)
                 values ('${HH1}', 'XXX', 2)`) || "").length > 0);
  check("rates are household-scoped",
    scalar(`select count(*) from pg_policy p join pg_class c on c.oid=p.polrelid
             where c.relname='household_rates'`) === "4");
  check("no expense was touched by any of this",
    scalar(`select count(*) from public.expenses where rate_used is null`) === "0",
    "every expense keeps the rate that applied when it was written");
}

console.log("\n-- Phase 3: import health is actionable --");
{
  run(`insert into public.email_import_connections (user_id, provider, alias_token)
       values ('${U1}', 'wise_email', 'tok_aaaaaaaaaaaaaaaaaaaaaaaaaaaa')`);
  const conn = scalar(`select id::text from public.email_import_connections limit 1`);
  run(`insert into public.email_import_messages
        (connection_id, user_id, household_id, source, provider_message_id,
         received_at, status, skip_reason)
       select '${conn}', '${U1}', '${HH1}', 'gmail', 'h' || g::text, now(),
              (array['imported','unparsed','unparsed','failed'])[g],
              (array[null,'wise_marketing','parser_awaiting_samples','db_500'])[g]
         from generate_series(1,4) g`);
  check("the view groups by what happened",
    Number(scalar(`select count(*) from public.import_health
                    where household_id='${HH1}'`)) >= 3);
  check("marketing is NOT actionable",
    scalar(`select actionable::text from public.import_health
             where detail='wise_marketing'`) === "false",
    "an error list full of newsletters is one nobody reads");
  check("an unknown template IS actionable",
    scalar(`select actionable::text from public.import_health
             where detail='parser_awaiting_samples'`) === "true");
  check("a failure IS actionable",
    scalar(`select actionable::text from public.import_health
             where detail='db_500'`) === "true");
  check("an imported message is not in the actionable list",
    scalar(`select actionable::text from public.import_health
             where status='imported'`) === "false");
  check("the view runs as the caller, so RLS still applies",
    scalar(`select count(*) from pg_class c
             where c.relname = 'import_health'
               and c.reloptions::text like '%security_invoker=true%'`) === "1");
  check("anon cannot read it",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='import_health' and grantee='anon'`) === "0");
}

console.log("\n-- Phase 4: Apple Pay credentials --");
{
  // auth.uid() reads the JWT claim, so a "session" here is one psql session
  // with that claim set. That is also how the function behaves in production.
  // psql prints one line per statement, so the leading `set` contributes a
  // "SET" line of its own. The answer is the LAST non-empty line.
  const asUser = (uid, sql) => {
    const out = psql(["-tAc", `set request.jwt.claim.sub = '${uid}'; ${sql}`])
      .split("\n").map((l) => l.trim()).filter(Boolean);
    return out.length ? out[out.length - 1] : "";
  };

  const t1 = asUser(U1, "select public.issue_apple_pay_token()");
  check("a token is issued", /^[0-9a-f]{64}$/.test(t1),
    "32 bytes of pgcrypto CSPRNG, hex -- not a uuid");
  check("the PLAINTEXT token is not stored anywhere",
    scalar(`select count(*) from public.apple_pay_connections
             where token_sha256 = '${t1}'`) === "0",
    "a leak of this table must not hand anyone a working credential");
  check("only its digest is",
    scalar(`select count(*) from public.apple_pay_connections
             where token_sha256 = encode(extensions.digest('${t1}', 'sha256'), 'hex')`) === "1");
  check("a hint is stored so two devices can be told apart",
    scalar(`select token_hint from public.apple_pay_connections
             where user_id = '${U1}'`) === t1.slice(0, 6));

  check("asking again without rotating is refused rather than minting a second",
    (() => {
      try {
        asUser(U1, "select public.issue_apple_pay_token()");
        return false;
      } catch (e) {
        return String(e.stderr || e.message).includes("already_issued");
      }
    })(),
    "the token cannot be shown again, so silently issuing another that also " +
    "works would leave two live credentials");

  const t2 = asUser(U1, "select public.issue_apple_pay_token(true)");
  check("rotating issues a different token", t2 !== t1 && /^[0-9a-f]{64}$/.test(t2));
  check("and the OLD one stops working in the same statement",
    scalar(`select count(*) from public.apple_pay_connections
             where token_sha256 = encode(extensions.digest('${t1}', 'sha256'), 'hex')`) === "0",
    "a lost phone must not leave a second working credential behind");
  check("there is still exactly one connection for that person",
    scalar(`select count(*) from public.apple_pay_connections
             where user_id = '${U1}'`) === "1");

  const t3 = asUser(U2, "select public.issue_apple_pay_token()");
  check("the partner gets their own, different token", t3 !== t2);
  check("two connections now exist",
    scalar("select count(*) from public.apple_pay_connections") === "2");

  // Revocation is per person. This is the whole point of a row each.
  asUser(U1, "select public.set_apple_pay_enabled(false)");
  check("one person can disable their own",
    scalar(`select enabled::text from public.apple_pay_connections
             where user_id = '${U1}'`) === "false");
  check("without touching their partner's",
    scalar(`select enabled::text from public.apple_pay_connections
             where user_id = '${U2}'`) === "true",
    "the household shares a ledger; it does not share credentials");
  asUser(U1, "select public.set_apple_pay_enabled(true)");

  check("an unauthenticated caller gets nothing",
    (() => {
      try {
        psql(["-tAc", "reset request.jwt.claim.sub; select public.issue_apple_pay_token()"]);
        return false;
      } catch (e) {
        return String(e.stderr || e.message).includes("not_authenticated");
      }
    })());

  check("RLS is on", scalar(`select relrowsecurity::text from pg_class
                              where relname='apple_pay_connections'`) === "true");
  check("a person sees ONLY their own connection",
    (() => {
      run(`grant select on public.apple_pay_connections to authenticated`);
      const out = psql(["-tAc",
        `set request.jwt.claim.sub = '${U1}'; set role authenticated;
         select count(*) from public.apple_pay_connections; reset role;`])
        .split("\n").map((l) => l.trim()).filter(Boolean);
      // ... SET, SET, <count>, RESET
      return out.includes("1");
    })(),
    "two rows exist; a person must see one");
  check("there is NO insert policy, so a client cannot choose its own token",
    scalar(`select count(*) from pg_policy p join pg_class c on c.oid=p.polrelid
             where c.relname='apple_pay_connections' and p.polcmd = 'a'`) === "0",
    "rows are only ever created by the SECURITY DEFINER function");
  check("anon has no grant at all",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='apple_pay_connections' and grantee='anon'`) === "0");
  check("and cannot execute the issuing function",
    scalar(`select has_function_privilege('anon',
             'public.issue_apple_pay_token(boolean)', 'execute')::text`) === "false");
  check("a short digest is refused by the constraint",
    (expectFail(`insert into public.apple_pay_connections (user_id, token_sha256, token_hint)
                 values ('${U1}', 'abc', 'abc')`) || "").includes("apple_pay_token_sha_len"));
}

console.log("\n-- Phase 4: the health view --");
{
  const asUser = (uid, sql) => {
    const out = psql(["-tAc", `set request.jwt.claim.sub = '${uid}'; ${sql}`])
      .split("\n").map((l) => l.trim()).filter(Boolean);
    return out.length ? out[out.length - 1] : "";
  };
  check("a brand-new connection reads as never_used",
    asUser(U2, "select state from public.apple_pay_health") === "never_used",
    "a token nobody ever used looks identical to a healthy one unless named");
  run(`update public.apple_pay_connections set last_event_at = now()
        where user_id = '${U2}'`);
  check("one event makes it healthy",
    asUser(U2, "select state from public.apple_pay_health") === "healthy");
  run(`update public.apple_pay_connections set failure_count = 3
        where user_id = '${U2}'`);
  check("a failing device is reported as failing",
    asUser(U2, "select state from public.apple_pay_health") === "failing");
  run(`update public.apple_pay_connections set failure_count = 0,
         last_event_at = now() - interval '60 days' where user_id = '${U2}'`);
  check("a long-silent one reads as quiet",
    asUser(U2, "select state from public.apple_pay_health") === "quiet");
  run(`update public.apple_pay_connections set enabled = false where user_id = '${U2}'`);
  check("a disabled one says so above everything else",
    asUser(U2, "select state from public.apple_pay_health") === "disabled");
  check("the view shows only the caller's own row",
    asUser(U2, "select count(*) from public.apple_pay_health") === "1",
    "a person sees their own credential's health and never their partner's");
  check("anon cannot read it",
    scalar(`select count(*) from information_schema.role_table_grants
             where table_name='apple_pay_health' and grantee='anon'`) === "0");
}

console.log("\n-- Phase 4: the review queue carries direction --");
{
  check("direction is in the view",
    scalar(`select count(*) from information_schema.columns
             where table_name='transaction_review_queue' and column_name='direction'`) === "1",
    "the sign of a row created from a held event depends on it");
  check("so does the card",
    scalar(`select count(*) from information_schema.columns
             where table_name='transaction_review_queue' and column_name='card_id'`) === "1");
  check("'transfer_destination_unknown' is an accepted review reason",
    expectFail(insertEvent({ source: `'wise_email'`, source_event_id: `'tr-1'`,
                             kind: `'transfer'`, direction: `'out'`,
                             needs_review: "true",
                             review_reason: `'transfer_destination_unknown'` })) === null,
    "a transfer naming a recipient the household has no account for");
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
