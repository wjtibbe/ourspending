-- OurSpending — hardening found by the end-of-roadmap audit.
--
-- Two real findings from Supabase's database linter, run against production
-- on 2026-12-09. Neither is exploitable as it stands; both are free to fix
-- and remove a class of mistake rather than a specific one.
--
-- Everything else the linter reported was examined and deliberately left
-- alone; the reasoning is at the bottom of this file so the next person does
-- not have to work it out again.
--
-- Additive and idempotent. No data is touched.

-- ============================================================
--  1. Trigger functions must not be callable over the API
-- ============================================================
-- Four SECURITY DEFINER functions are reachable as
-- `/rest/v1/rpc/<name>` by `anon` and by `authenticated`. All four are
-- TRIGGER functions: they exist to be fired by the database and have no
-- business being invoked by a client at all.
--
-- They are SECURITY DEFINER because they must read across RLS to check that
-- an event, a card or a rule belongs to the right household — which is
-- exactly why they should not also be a public entry point. Calling one
-- without trigger context raises rather than doing anything useful, so there
-- is no known exploit; revoking EXECUTE closes the door anyway, because
-- "currently harmless" is a weaker property than "not reachable".
--
-- PUBLIC is revoked as well as the two named roles: a role added later
-- inherits PUBLIC, and this should not have to be remembered again.
-- Swept rather than listed. The linter named four; the sweep in
-- `tests/security-audit.test.js` found NINE, including `touch_updated_at`,
-- `record_manual_expense_edits` and `guard_household_assignment` — the three
-- that actually matter, since between them they decide what counts as a
-- person's manual correction and which household a row belongs to.
--
-- A hand-kept list is a list that gets forgotten, so this revokes from every
-- function in `public` that returns `trigger`, and the test fails if a new
-- one ever appears without the same treatment.
do $$
declare fn text;
begin
  for fn in
    select p.oid::regprocedure::text
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prorettype = 'trigger'::regtype
  loop
    execute format('revoke all on function %s from public', fn);
    execute format('revoke all on function %s from anon', fn);
    execute format('revoke all on function %s from authenticated', fn);
  end loop;
end
$$;

-- ============================================================
--  2. Pin search_path on the remaining functions
-- ============================================================
-- Every SECURITY DEFINER function already pins its search_path. These four
-- do not, and they are the last ones in the schema that do not.
--
-- They are not SECURITY DEFINER, so they run as the caller and the risk is
-- much smaller — but `touch_updated_at` fires on updates to almost every
-- table in the database, and a function that resolves `now()` through a
-- search_path somebody else controls is a hazard worth removing while it
-- costs one line.
--
-- Bodies are unchanged, character for character; only the setting is added.
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.wise_transactions_default_transaction_id()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.wise_transaction_id is null then
    new.wise_transaction_id := new.wise_reference;
  end if;
  -- Two plain assignments, not a COALESCE, so this works whichever type
  -- `amount`/`currency` turn out to be.
  if new.amount is null then
    if new.amount_value is not null then
      new.amount := new.amount_value;
    else
      new.amount := 0;
    end if;
  end if;
  if new.currency is null then
    if new.amount_currency is not null then
      new.currency := new.amount_currency;
    else
      new.currency := '';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.gmail_sync_cron_schedule()
returns text
language sql
immutable
set search_path = ''
as $$ select '0 * * * *'::text $$;

create or replace function public.retention_job_schedules()
returns table(job_name text, schedule text, command text)
language sql
immutable
set search_path = ''
as $$
  select 'purge-email-raw-content'::text,
         '20 3 * * *'::text,
         'select public.purge_expired_email_raw_content();'::text
  union all
  select 'purge-email-import-oauth-states'::text,
         '40 3 * * *'::text,
         'select public.purge_email_import_oauth_states();'::text
$$;

-- ============================================================
--  What the audit found and deliberately did NOT change
-- ============================================================
--
-- `rls_enabled_no_policy` on calendar_oauth_tokens, email_import_credentials,
-- email_import_oauth_states, provider_credentials and provider_sync_runs.
-- The linter reports this as INFO, and here it is the strongest possible
-- setting rather than an oversight: RLS is on and there are NO policies, so
-- every client role is denied every row. Only service_role, which bypasses
-- RLS, can read them — and those five tables hold refresh tokens, PKCE
-- verifiers and OAuth state. A policy would WIDEN access. Left alone on
-- purpose.
--
-- `extension_in_public` for pg_net. Moving it would break the cron jobs that
-- call Edge Functions over HTTP, which is the whole hourly Gmail sync, for
-- a warning about tidiness. Not worth the risk on a two-person household's
-- live ledger.
--
-- The other twelve `security_definer_function_executable` findings are the
-- app's real RPCs — create_household, join_household, my_household,
-- issue_apple_pay_token and so on. They are SECURITY DEFINER because they
-- must be, they check auth.uid() themselves, and being callable by a
-- signed-in user is the point of them.
--
-- `auth_leaked_password_protection` is a dashboard toggle, not a migration.
-- It is in the activation checklist instead.
