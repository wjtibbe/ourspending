-- Platform objects Supabase provides, recreated minimally so migrations can be
-- replayed against a plain PostgreSQL instance.
--
-- NOT a migration and never applied to production: Supabase already has all of
-- this. It exists so tests/migration-replay.test.js can execute the real
-- migrations instead of reading them as text.

-- Roles are cluster-wide, not per-database, so dropping and recreating the
-- replay database leaves them behind. Guarded so the shim is re-runnable.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
  -- service_role bypasses RLS in a real Supabase project (verified against
  -- production, 2026-12-09: pg_roles.rolbypassrls is true for service_role
  -- and postgres, false for anon and authenticated). Without this the shim
  -- would make the importer look MORE restricted here than it is in
  -- production, which is the direction that hides defects rather than
  -- revealing them: a policy gap would pass locally and fail live.
  -- Applied unconditionally so an already-created role is corrected too.
  alter role service_role bypassrls;
  alter role anon nobypassrls;
  alter role authenticated nobypassrls;
end
$$;

create schema if not exists auth;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- Supabase's auth.users. Only the columns the app's foreign keys reference.
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  created_at timestamptz not null default now()
);

-- auth.uid() reads the request JWT claim. In replay there is no request, so it
-- returns NULL -- which is correct: every RLS policy must still be creatable
-- and must deny by default.
create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

grant usage on schema auth, extensions, public to anon, authenticated, service_role;

-- Supabase Realtime's publication. Three migrations add tables to it with
-- `alter publication supabase_realtime add table ...`, which errors if the
-- publication is absent. Supabase creates it on every project.
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end
$$;
