-- OurSpending — retention jobs, actually scheduled.
--
-- SAFETY: additive and idempotent. Creates one function and (when pg_cron is
-- present) two cron jobs. No table, column, policy, grant, index or row is
-- dropped or rewritten. Running it repeatedly converges on exactly two jobs.
--
-- ============================================================
--  WHY THIS MIGRATION EXISTS
-- ============================================================
-- Two purge functions were shipped months ago and have never run in
-- production:
--
--   purge_expired_email_raw_content()  -- 20260804002220_email_import.sql
--   purge_email_import_oauth_states()  -- 20260805182726_gmail_import.sql
--
-- Both files carry a commented-out `cron.schedule(...)` block for an operator
-- to run by hand, and nobody did. The consequence is specific:
-- 20260804002220 states that the sanitised message body is "kept for SEVEN
-- DAYS to diagnose parser failures during rollout", and
-- purge_expired_email_raw_content() is what makes that true. Unscheduled, the
-- retained body is kept indefinitely instead. The stated retention period was
-- simply not enforced.
--
-- What was NOT wrong: that same migration grants column-level SELECT which
-- deliberately omits raw_text and raw_html, so an unpurged body is still
-- unreadable by every client, its own owner included. This was a retention
-- gap, not an exposure. This migration closes the gap.
--
-- ============================================================
--  WHY A FUNCTION RATHER THAN BARE cron.schedule() CALLS
-- ============================================================
-- Same reasoning as ensure_gmail_hourly_sync(), with one simplification:
-- these two jobs need no configuration at all. They are plain in-database
-- calls -- no endpoint, no secret, nothing from Vault -- so unlike the Gmail
-- schedule there is no "configured yet?" question and no reason for them to
-- stay uninstalled on a provisioned project.
--
-- The function still no-ops rather than failing when pg_cron is absent: a
-- migration that hard-failed on a local or partially provisioned project
-- would block every unrelated deploy.
--
-- ============================================================
--  WHO THE JOBS RUN AS
-- ============================================================
-- Both purge functions are SECURITY DEFINER with EXECUTE revoked from public,
-- anon and authenticated, and granted only to service_role. A pg_cron job
-- runs as the role recorded on it, which is the role that scheduled it --
-- here `postgres`, because this installer is SECURITY DEFINER and migrations
-- are applied as postgres. postgres owns the purge functions, and in
-- PostgreSQL an owner keeps EXECUTE on its own function regardless of a
-- REVOKE ... FROM PUBLIC. So the jobs can call them and no additional grant
-- is needed -- deliberately, because widening those grants is exactly what
-- the original migrations set out to prevent.

-- ---------------------------------------------------------------------------
-- The schedules, in one place
-- ---------------------------------------------------------------------------
-- Daily and staggered 20 minutes apart so the two never contend, and well
-- away from the hourly Gmail sync's minute 0.
--
-- Once a day is sufficient for both. Retention is 7 days, so a missed run
-- shifts the purge by a day rather than breaking the guarantee, and
-- purge_expired_email_raw_content() is batched (5000 rows per call) so a
-- backlog drains over consecutive runs instead of holding a long transaction
-- open.
create or replace function public.retention_job_schedules()
returns table (job_name text, schedule text, command text)
language sql
immutable
as $$
  select 'purge-email-raw-content'::text,
         '20 3 * * *'::text,
         'select public.purge_expired_email_raw_content();'::text
  union all
  select 'purge-email-import-oauth-states'::text,
         '40 3 * * *'::text,
         'select public.purge_email_import_oauth_states();'::text
$$;

comment on function public.retention_job_schedules() is
  'The single source of truth for the retention cron jobs: name, schedule and '
  'command for each. Tests assert these exact values.';

-- ---------------------------------------------------------------------------
-- Idempotent (re)installation
-- ---------------------------------------------------------------------------
create or replace function public.ensure_retention_jobs()
returns text
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_job      record;
  v_existing bigint;
  v_count    integer := 0;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'ensure_retention_jobs: pg_cron not installed, skipping';
    return 'skipped_no_pg_cron';
  end if;

  -- pg_net is deliberately NOT required: unlike the Gmail sync these jobs make
  -- no HTTP call.

  for v_job in select * from public.retention_job_schedules() loop
    -- Idempotence: remove any existing job of this name FIRST, so repeated
    -- runs converge on exactly one job per name rather than stacking
    -- duplicates. cron.unschedule(name) raises if the job is absent, hence
    -- the lookup.
    select jobid into v_existing
      from cron.job where jobname = v_job.job_name limit 1;
    if v_existing is not null then
      perform cron.unschedule(v_job.job_name);
    end if;

    perform cron.schedule(v_job.job_name, v_job.schedule, v_job.command);
    v_count := v_count + 1;
  end loop;

  return 'scheduled_' || v_count::text;
end
$$;

comment on function public.ensure_retention_jobs() is
  'Installs or re-installs the retention cron jobs from '
  'retention_job_schedules(). Idempotent: always converges on exactly one job '
  'per name. No-ops when pg_cron is absent.';

-- Only the service role may re-install the schedules.
revoke all on function public.ensure_retention_jobs() from public, anon, authenticated;
grant execute on function public.ensure_retention_jobs() to service_role;
revoke all on function public.retention_job_schedules() from public, anon;
grant execute on function public.retention_job_schedules() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Install now
-- ---------------------------------------------------------------------------
-- This runs once, when the migration is applied. Note that it does NOT re-run
-- on later deploys: `supabase db push` applies only pending migrations, so an
-- already-applied file is never executed again. (The comment on
-- 20260824100100_gmail_hourly_cron.sql claiming its installer is "re-asserted
-- on every deploy" is wrong for the same reason -- left alone here rather than
-- edited, because changing it is a separate decision about whether the deploy
-- workflow should call these installers explicitly.)
--
-- To re-assert after drift, run: select public.ensure_retention_jobs();
do $$
declare r text;
begin
  r := public.ensure_retention_jobs();
  raise notice 'ensure_retention_jobs: %', r;
end
$$;

-- ---------------------------------------------------------------------------
-- VERIFYING (read-only, non-sensitive)
-- ---------------------------------------------------------------------------
-- Unlike the Gmail job, these commands embed no endpoint and no secret, so the
-- full row is safe to look at:
--
--   select jobname, schedule, active, command
--     from cron.job
--    where jobname in ('purge-email-raw-content',
--                      'purge-email-import-oauth-states')
--    order by jobname;
--
-- Expect exactly two rows, active, at '20 3 * * *' and '40 3 * * *'.
--
-- To confirm the retention gap is closing, count bodies still past expiry:
--
--   select count(*) from public.email_import_messages
--    where raw_content_expires_at is not null
--      and raw_content_expires_at <= now()
--      and (raw_text is not null or raw_html is not null);
--
-- This should reach 0 within a day of the first run. To clear a backlog
-- immediately rather than waiting for the schedule:
--
--   select public.purge_expired_email_raw_content();   -- returns rows purged
--
-- To pause either job:  select cron.unschedule('<jobname>');
-- To restore both:      select public.ensure_retention_jobs();
