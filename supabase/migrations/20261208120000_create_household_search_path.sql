-- OurSpending — fix create_household()'s search_path.
--
-- SAFETY: additive. Redefines one function body-identically except for its
-- search_path. No table, column, policy, grant, index or row is touched.
--
-- ============================================================
--  THE BUG
-- ============================================================
-- public.create_household() in 20260729012421_multiuser.sql is SECURITY
-- DEFINER with
--
--     set search_path = public, pg_temp
--
-- and calls gen_random_bytes(6) unqualified to mint the invite code.
-- gen_random_bytes is provided by pgcrypto, which Supabase installs into the
-- `extensions` schema -- not on that narrow path. So the call cannot resolve
-- and creating a household raises:
--
--     ERROR: function gen_random_bytes(integer) does not exist
--
-- 20260804002220_email_import.sql already documents this exact trap, having
-- hit it later:
--
--   "gen_random_uuid() still resolves unqualified because it has been a
--    pg_catalog builtin since Postgres 13; gen_random_bytes() is
--    pgcrypto-only and is not on that narrow path, so it must be
--    schema-qualified everywhere it is called below."
--
-- multiuser.sql predates that lesson. Found by tests/migration-replay.test.js,
-- which calls create_household() against a freshly replayed schema.
--
-- This is LATENT, not an outage: the existing household was created before
-- this code path took its current form, and nothing calls create_household()
-- again until someone starts a second household. join_household() is
-- unaffected -- it mints no code.
--
-- ============================================================
--  WHY WIDEN THE PATH RATHER THAN QUALIFY THE CALL
-- ============================================================
-- Writing `extensions.gen_random_bytes(6)` would be the obvious fix, and it
-- is the riskier one: it asserts where pgcrypto lives. If this project has
-- pgcrypto in `public` instead -- which would explain why the function has
-- apparently worked -- that hardcoded schema would BREAK a path that
-- currently succeeds.
--
-- Adding `extensions` to the search_path resolves gen_random_bytes wherever
-- pgcrypto actually is, so the fix is correct under both layouts. It is also
-- the pattern the repo already uses: ensure_gmail_hourly_sync() and
-- ensure_retention_jobs() both carry `set search_path = public, extensions,
-- pg_temp`.
--
-- The body below is copied verbatim from 20260729012421_multiuser.sql. Only
-- the search_path line differs. Keep it that way: if that function changes,
-- this file must be updated with it, or a later deploy will silently revert
-- the change.

create or replace function public.create_household(p_name text)
returns uuid
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_id uuid;
  v_current uuid;
begin
  if auth.uid() is null then raise exception 'not_authenticated'; end if;

  select household_id into v_current from profiles where id = auth.uid();
  if v_current is not null then raise exception 'already_in_household'; end if;

  insert into households (name) values (coalesce(nullif(btrim(p_name), ''), 'Our household'))
  returning id into v_id;

  -- 12 hex chars (48 bits). Works whether or not the column has a default.
  update households
     set invite_code = encode(gen_random_bytes(6), 'hex')
   where id = v_id and (invite_code is null or btrim(invite_code) = '');

  -- Open the guarded path for this transaction only.
  perform set_config('app.household_assign', 'on', true);
  update profiles set household_id = v_id, slot = 0 where id = auth.uid();
  perform set_config('app.household_assign', 'off', true);

  return v_id;
end;
$$;

-- Unchanged from multiuser.sql; repeated so the grants cannot drift if this
-- file is applied to a project where that migration ran a different version.
revoke all on function public.create_household(text) from public, anon;
grant execute on function public.create_household(text) to authenticated;

comment on function public.create_household(text) is
  'Creates a household and places the caller in slot 0. search_path includes '
  'extensions so gen_random_bytes (pgcrypto) resolves wherever it is installed.';
