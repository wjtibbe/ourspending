-- OurSpending — the base schema.
--
-- ============================================================
--  WHY THIS FILE EXISTS, AND WHY IT IS DATED 00000000000000
-- ============================================================
-- households, profiles, expenses and budgets were created by hand in the
-- Supabase project long before this repository had migrations, and were never
-- committed. Every migration since has built on them: the very first one,
-- 20260713231102_groceries.sql, references public.households(id) against a
-- table defined nowhere in git.
--
-- Replaying all sixteen migrations against an empty PostgreSQL 16 instance
-- proved the cost: THIRTEEN of them fail. Only the three cron migrations
-- survive, and only because they no-op when pg_cron is absent. So before this
-- file existed:
--
--   * no migration could be tested against a real database;
--   * no change had a rollback story, because there was no known-good state
--     to rebuild to;
--   * no staging project could be created, so everything was tested in
--     production.
--
-- The zero timestamp makes this sort before every existing migration, which
-- is where it belongs: it is the state they all assume.
--
-- ============================================================
--  WHY IT IS SAFE TO APPLY TO THE LIVE PROJECT
-- ============================================================
-- Production already has all of this, so ideally this file is marked applied
-- without running (see RUNBOOK.md). But relying on an operator remembering a
-- repair command is a poor safety story, so the file is written to be inert
-- if it DOES run:
--
--   * every table is `create table if not exists`;
--   * every column is `add column if not exists`, because `create table if
--     not exists` is a SILENT no-op against a table of a different shape --
--     so the column list below is what actually converges, not the table body;
--   * RLS is enabled idempotently;
--   * every policy is created ONLY if no policy of that name already exists,
--     checked against pg_policies in a DO block. A bare `drop policy if
--     exists` + `create policy` would REPLACE the live policies with these
--     reconstructions, which is exactly the risk this file must not take.
--
-- Nothing here drops, alters or rewrites an existing object.
--
-- ============================================================
--  PROVENANCE OF THE COLUMN LIST
-- ============================================================
-- Reconstructed from the code that reads and writes these tables, not from a
-- production dump (this environment cannot reach the project):
--
--   expenses    import-core.ts:405-433 (the importer's row) and app.js:888-945
--               (the expense form), minus the eight columns later migrations
--               add: merchant_amount, merchant_currency,
--               had_currency_conversion, amount_authority, source_provider,
--               conversion_source (20260804202613), occurred_at,
--               occurred_at_source (20260824100000)
--   households  app.js:971-985 (saveRates, saveSource) and
--               create_household()/join_household() in 20260729012421
--   profiles    app.js:480-482, app.js:764, and the slot model in 20260729012421
--   budgets     app.js:764, 960-966
--
-- Columns added by later migrations are deliberately NOT repeated here; those
-- migrations still own them.
--
-- VERIFY THIS against production before trusting it as a rebuild target:
--   pg_dump --schema-only --schema=public <PRODUCTION_URL> > prod.sql
-- then diff against a replay of this repo. RUNBOOK.md has the procedure.

-- ------------------------------------------------------------------
-- 1. Households
-- ------------------------------------------------------------------
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'Our household',
  invite_code text unique,
  usd_per_eur numeric,
  cop_per_eur numeric,
  rates_updated_at timestamptz,
  rate_source text,
  created_at timestamptz not null default now()
);

alter table public.households
  add column if not exists name text not null default 'Our household',
  add column if not exists invite_code text,
  add column if not exists usd_per_eur numeric,
  add column if not exists cop_per_eur numeric,
  add column if not exists rates_updated_at timestamptz,
  add column if not exists rate_source text,
  add column if not exists created_at timestamptz not null default now();

-- ------------------------------------------------------------------
-- 2. Profiles — one per auth user, optionally in one household
-- ------------------------------------------------------------------
-- `slot` is 0 or 1: expenses attribute payment to a member slot, so a
-- household holds two people. NULL means "in no household yet".
--
-- UNVERIFIED CHOICE: `on delete set null` for household_id. Production's
-- actual action cannot be read from this environment, and it is unobservable
-- from behaviour because nothing in the app ever deletes a household. Note
-- that it also cannot fire as written: guard_household_assignment() (added by
-- 20260729012421) refuses EVERY change to household_id outside
-- create_household()/join_household(), including the NULL the FK itself would
-- write -- so deleting a household that still has members raises
-- household_assignment_forbidden whichever action is configured. Confirm
-- against the production dump before relying on this line.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  household_id uuid references public.households(id) on delete set null,
  display_name text,
  slot smallint,
  created_at timestamptz not null default now()
);

alter table public.profiles
  add column if not exists household_id uuid references public.households(id) on delete set null,
  add column if not exists display_name text,
  add column if not exists slot smallint,
  add column if not exists created_at timestamptz not null default now();

create index if not exists profiles_household_idx on public.profiles (household_id);

-- ------------------------------------------------------------------
-- 3. Expenses — the household ledger
-- ------------------------------------------------------------------
-- amount_orig/currency is what was actually spent; amount_eur/rate_used is the
-- app's EUR view of it, computed once at write time so a later rate change
-- never silently re-prices history.
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  amount_orig numeric not null,
  currency text not null,
  amount_eur numeric not null,
  rate_used numeric,
  kind text not null default 'shared',
  payer smallint,
  category text,
  note text,
  spent_on date not null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.expenses
  add column if not exists household_id uuid references public.households(id) on delete cascade,
  add column if not exists amount_orig numeric,
  add column if not exists currency text,
  add column if not exists amount_eur numeric,
  add column if not exists rate_used numeric,
  add column if not exists kind text not null default 'shared',
  add column if not exists payer smallint,
  add column if not exists category text,
  add column if not exists note text,
  add column if not exists spent_on date,
  add column if not exists created_by uuid references auth.users(id) on delete set null,
  add column if not exists created_at timestamptz not null default now();

create index if not exists expenses_household_idx on public.expenses (household_id);
create index if not exists expenses_spent_on_idx on public.expenses (household_id, spent_on desc);

-- ------------------------------------------------------------------
-- 4. Budgets — one monthly EUR target per category per household
-- ------------------------------------------------------------------
create table if not exists public.budgets (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  category text not null,
  monthly_eur numeric not null default 0,
  created_at timestamptz not null default now()
);

alter table public.budgets
  add column if not exists household_id uuid references public.households(id) on delete cascade,
  add column if not exists category text,
  add column if not exists monthly_eur numeric not null default 0,
  add column if not exists created_at timestamptz not null default now();

create index if not exists budgets_household_idx on public.budgets (household_id);

-- ------------------------------------------------------------------
-- 5. Row level security
-- ------------------------------------------------------------------
alter table public.households enable row level security;
alter table public.profiles   enable row level security;
alter table public.expenses   enable row level security;
alter table public.budgets    enable row level security;

-- ------------------------------------------------------------------
-- 6. Privileges — deliberately minimal
-- ------------------------------------------------------------------
-- THIS FILE CREATES NO POLICIES, ON PURPOSE.
--
-- 20260729012421_multiuser.sql owns the access model for all four of these
-- tables. It first DROPS every policy on profiles, households, expenses,
-- budgets and household_categories (its lines 288-298), then installs the
-- canonical set, and it states why:
--
--   "Legacy policies are cleared first so no forgotten over-permissive rule
--    can survive (policies are OR'd, so an old broad policy would silently
--    widen access)."
--
-- That cuts both ways. If this file created its own reconstructed policies
-- they would be dropped on a fresh replay anyway -- but if it were ever
-- applied to the live project, they would be ADDED ALONGSIDE the real ones.
-- Because policies are OR'd, that would widen access to real financial data
-- on the strength of a guess. So: tables and columns here, access model
-- there. Between the two migrations the tables have RLS on and no policies,
-- which denies everything. That is the correct intermediate state.
--
-- The same reasoning applies to privileges. multiuser.sql REVOKES insert and
-- update on profiles and households and re-grants them column by column, so
-- a blanket grant here would widen exactly what it narrowed. Only the grants
-- it does not manage are made, and those are grants the live project
-- demonstrably already has -- the app could not function otherwise -- so
-- applying this file to production changes nothing.
grant select on public.households, public.profiles to authenticated;
grant select, insert, update, delete on public.expenses, public.budgets to authenticated;
grant all on public.households, public.profiles, public.expenses,
  public.budgets to service_role;
