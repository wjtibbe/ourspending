// Retention job contract, read from the migrations.
//
//   node tests/retention-jobs.test.js
//
// These assertions are structural: they read the SQL rather than run it, the
// same approach tests/transaction-time.test.ts already uses for the hourly
// cron migration. There is no Postgres here, so what can be proved is the
// shape of the file -- which is precisely where the bug was. Both purge
// functions existed and were correct; the only thing missing was a live
// cron.schedule() for either of them.
//
// The rule that matters most:
//
//   * 20260804002220_email_import.sql promises the sanitised message body is
//     kept for SEVEN DAYS. That promise is only true if
//     purge_expired_email_raw_content() actually runs on a schedule. For
//     months it did not, so the stated retention period was not enforced.
//     The test below fails if the schedule disappears again.

const fs = require("node:fs");
const path = require("node:path");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

const migrations = path.join(__dirname, "..", "supabase", "migrations");
const read = (f) => fs.readFileSync(path.join(migrations, f), "utf8");

const RETENTION = "20261130120000_retention_jobs.sql";
const sql = read(RETENTION);

console.log("\n-- the two purge functions still exist where the jobs expect them --");
{
  const emailImport = read("20260804002220_email_import.sql");
  const gmailImport = read("20260805182726_gmail_import.sql");

  check("purge_expired_email_raw_content is still defined",
    emailImport.includes("create or replace function public.purge_expired_email_raw_content"));
  check("purge_email_import_oauth_states is still defined",
    gmailImport.includes("create or replace function public.purge_email_import_oauth_states"));

  // If either were granted more widely, scheduling them would not be the only
  // way they can run -- and the original migrations went to some length to
  // make service_role the only grantee.
  check("raw-content purge stays revoked from authenticated",
    emailImport.includes(
      "revoke all on function public.purge_expired_email_raw_content(integer) from public, anon, authenticated"));
  check("oauth-state purge stays revoked from authenticated",
    /revoke all on function public\.purge_email_import_oauth_states\(\)\s*from public, anon, authenticated/
      .test(gmailImport));
}

console.log("\n-- both retention jobs are scheduled, not merely documented --");
{
  // The actual defect: a cron.schedule() that exists only inside a comment.
  // Strip comments first, then assert the call survives.
  const live = sql
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("--"))
    .join("\n");

  check("there is a LIVE cron.schedule call, not a commented-out one",
    live.includes("perform cron.schedule"),
    "a schedule inside a comment is what caused this bug");

  check("the raw-content purge is scheduled by name",
    sql.includes("'purge-email-raw-content'"));
  check("the oauth-state purge is scheduled by name",
    sql.includes("'purge-email-import-oauth-states'"));

  check("the raw-content job calls the purge function",
    sql.includes("select public.purge_expired_email_raw_content();"));
  check("the oauth-state job calls the purge function",
    sql.includes("select public.purge_email_import_oauth_states();"));

  check("the schedules are daily and staggered",
    sql.includes("'20 3 * * *'") && sql.includes("'40 3 * * *'"),
    "staggered so the two never contend");
  check("neither lands on minute 0, where the hourly Gmail sync runs",
    !/'0 \d+ \* \* \*'/.test(sql) && !/' *0 \* \* \* \*'/.test(sql));
}

console.log("\n-- idempotence is structural --");
{
  const body = sql.split("create or replace function public.ensure_retention_jobs()")[1] ?? "";

  check("the installer exists",
    sql.includes("create or replace function public.ensure_retention_jobs()"));
  // Positions compared inside the FUNCTION BODY only: the header comments also
  // mention cron.schedule(), and matching those would make this assertion pass
  // or fail for reasons unrelated to the code.
  check("an existing job is unscheduled before rescheduling",
    body.includes("perform cron.unschedule") &&
    body.indexOf("perform cron.unschedule") < body.indexOf("perform cron.schedule"),
    `unschedule@${body.indexOf("perform cron.unschedule")} schedule@${body.indexOf("perform cron.schedule")}`);
  check("the unschedule is guarded by an existence lookup, not blind",
    body.includes("from cron.job where jobname"));
  check("it installs on apply", sql.includes("r := public.ensure_retention_jobs();"));
}

console.log("\n-- safety properties --");
{
  check("it no-ops rather than failing when pg_cron is absent",
    sql.includes("skipped_no_pg_cron"));
  // Unlike the Gmail schedule these jobs make no HTTP call, so requiring
  // pg_net would leave them uninstalled on a project that does not need it.
  check("pg_net is NOT required", !sql.includes("skipped_no_pg_net"));
  // And with no endpoint and no secret there is nothing to read from Vault.
  check("it needs no Vault configuration",
    !sql.includes("vault.decrypted_secrets") && !sql.includes("skipped_not_configured"));
  check("no secret material is committed",
    !/secret\s*:?=\s*['"][A-Za-z0-9+/=]{8,}/i.test(sql));
  check("only service_role may reinstall the schedules",
    sql.includes("grant execute on function public.ensure_retention_jobs() to service_role"));
  check("the installer is security definer",
    /create or replace function public\.ensure_retention_jobs\(\)[\s\S]{0,200}security definer/
      .test(sql));
  check("its search_path is pinned",
    /ensure_retention_jobs\(\)[\s\S]{0,300}set search_path = public, extensions, pg_temp/.test(sql));
}

console.log("\n-- the migration is additive --");
{
  // The repo's standing rule: a migration never drops or rewrites existing
  // objects. Retention is about clearing column VALUES, never schema.
  const live = sql
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("--"))
    .join("\n")
    .toLowerCase();

  for (const forbidden of ["drop table", "drop column", "drop function public.purge",
                           "truncate", "delete from public.email_import_messages",
                           "alter table"]) {
    check(`it contains no "${forbidden}"`, !live.includes(forbidden));
  }
  // Only LIVE SQL matters here: this migration's header deliberately discusses
  // the Gmail schedule in prose, so asserting over the whole file would fail
  // for the comments rather than for the code.
  check("no live statement references the hourly Gmail job",
    !live.includes("gmail-hourly-sync") && !live.includes("ensure_gmail_hourly_sync"),
    "the Gmail job must be left exactly as it is");
}

console.log("\n-- the schedule source of truth is queryable from SQL --");
{
  // Same pattern as gmail_sync_cron_schedule(): the values live in one
  // function so a drifted job can be compared against them rather than
  // against a number copied into a comment.
  check("retention_job_schedules() exposes name, schedule and command",
    sql.includes("create or replace function public.retention_job_schedules()") &&
    sql.includes("returns table (job_name text, schedule text, command text)"));
  check("it is immutable", /retention_job_schedules\(\)[\s\S]{0,200}immutable/.test(sql));
  check("the installer reads its jobs from it, not from literals in the loop",
    sql.includes("from public.retention_job_schedules() loop"));
  check("anon cannot execute it",
    sql.includes("revoke all on function public.retention_job_schedules() from public, anon"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
