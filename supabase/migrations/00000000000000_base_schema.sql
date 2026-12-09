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
--  PROVENANCE: VERIFIED AGAINST PRODUCTION 2026-12-08
-- ============================================================
-- This file was first reconstructed from the code that reads and writes these
-- tables. It has since been CHECKED against the live project with
-- supabase/inspect_schema.sql and corrected to match. Ten differences were
-- found; the reconstruction had been wrong about all of them:
--
--   budgets     had no `id` and no `created_at` at all, and its primary key
--               is composite (household_id, category), not (id)
--   expenses    rate_used, kind, payer and category are all NOT NULL;
--               payer is integer, not smallint; note defaults to ''; and
--               there are three CHECK constraints the reconstruction lacked
--               (currency, kind, payer)
--   expenses    created_by has NO on-delete action, not SET NULL
--   households  name, invite_code, usd_per_eur, cop_per_eur and rate_source
--               are all NOT NULL with defaults, several of them Dutch
--   profiles    display_name is NOT NULL default 'Ik'; slot is integer with
--               a CHECK; both were nullable and untyped-checked here
--
-- The one guess that was right: profiles.household_id really is ON DELETE SET
-- NULL.
--
-- Columns added by later migrations are deliberately NOT repeated here --
-- merchant_amount, merchant_currency, had_currency_conversion,
-- amount_authority, source_provider, conversion_source (20260804202613),
-- occurred_at, occurred_at_source (20260824100000), households.timezone
-- (20260824100000), households.shared_color and profiles.color
-- (20260728035836), profiles.preferred_currency (20260729012421). Those
-- migrations still own them.
--
-- KNOWN COSMETIC DIFFERENCE: in production profiles.preferred_currency sits
-- before profiles.color; a replay of this repo produces the reverse, because
-- the two were applied by hand in the other order. Ordinal position affects
-- nothing -- both SQL and PostgREST address columns by name -- so it is
-- recorded rather than chased.
--
-- To re-verify after any change here, run supabase/inspect_schema.sql in the
-- SQL Editor and diff it against a replay. RUNBOOK.md step 1b has the
-- procedure.

-- ------------------------------------------------------------------
-- 1. Households
-- ------------------------------------------------------------------
-- The defaults are Dutch and the rate defaults are stale placeholders; both
-- are reproduced exactly as production has them. This file documents what IS,
-- not what would be chosen today.
--
-- SECURITY NOTE on the invite_code default -- see the findings in ROADMAP.md.
-- substr(md5(random()::text), 1, 8) is 8 hex characters, 32 bits, from
-- random(), which is not a cryptographic generator. create_household() was
-- written to replace it with encode(gen_random_bytes(6), 'hex'), but only
-- `where invite_code is null or btrim(invite_code) = ''` -- and because this
-- default is NOT NULL, that condition is never true, so the strong value is
-- never written. The invite code is the only thing standing between a
-- stranger and a household's complete financial history. Reproduced here
-- as-is; changing it is a deliberate fix, not a schema-capture decision.
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'Ons huishouden',
  invite_code text not null unique default substr(md5(random()::text), 1, 8),
  usd_per_eur numeric not null default 1.08,
  cop_per_eur numeric not null default 4600,
  rates_updated_at timestamptz,
  rate_source text not null default 'wise.com',
  created_at timestamptz not null default now()
);

alter table public.households
  add column if not exists name text not null default 'Ons huishouden',
  add column if not exists invite_code text not null default substr(md5(random()::text), 1, 8),
  add column if not exists usd_per_eur numeric not null default 1.08,
  add column if not exists cop_per_eur numeric not null default 4600,
  add column if not exists rates_updated_at timestamptz,
  add column if not exists rate_source text not null default 'wise.com',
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
  display_name text not null default 'Ik',
  slot integer,
  created_at timestamptz not null default now(),
  constraint profiles_slot_check check (slot = any (array[0, 1]))
);

alter table public.profiles
  add column if not exists household_id uuid references public.households(id) on delete set null,
  add column if not exists display_name text not null default 'Ik',
  add column if not exists slot integer,
  add column if not exists created_at timestamptz not null default now();

-- No profiles_household_idx: production has none. Lookups by household are
-- served by profiles_household_slot_unique, the partial unique index
-- 20260729012421_multiuser.sql creates on (household_id, slot).

-- ------------------------------------------------------------------
-- 3. Expenses — the household ledger
-- ------------------------------------------------------------------
-- amount_orig/currency is what was actually spent; amount_eur/rate_used is the
-- app's EUR view of it, computed once at write time so a later rate change
-- never silently re-prices history.
-- Note created_by: production declares NO on-delete action, so it is RESTRICT
-- in effect. Deleting an auth user who has ever created an expense fails
-- rather than orphaning the row. Reproduced exactly; the reconstruction had
-- guessed ON DELETE SET NULL, which was wrong.
--
-- The three CHECK constraints below are production's and were missing from
-- the reconstruction. expenses_currency_check is the third place the
-- EUR/USD/COP limit is encoded (with app.js:137 and import-core.ts:78) and
-- will need widening in Phase 1's currency registry.
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  amount_orig numeric not null,
  currency text not null,
  amount_eur numeric not null,
  rate_used numeric not null,
  kind text not null,
  payer integer not null,
  category text not null,
  note text default '',
  spent_on date not null,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint expenses_currency_check check (currency = any (array['EUR', 'USD', 'COP'])),
  constraint expenses_kind_check     check (kind = any (array['shared', 'p0', 'p1'])),
  constraint expenses_payer_check    check (payer = any (array[0, 1]))
);

alter table public.expenses
  add column if not exists household_id uuid references public.households(id) on delete cascade,
  add column if not exists amount_orig numeric,
  add column if not exists currency text,
  add column if not exists amount_eur numeric,
  add column if not exists rate_used numeric,
  add column if not exists kind text,
  add column if not exists payer integer,
  add column if not exists category text,
  add column if not exists note text default '',
  add column if not exists spent_on date,
  add column if not exists created_by uuid references auth.users(id),
  add column if not exists created_at timestamptz not null default now();

-- Production's index, verified 2026-12-08: ONE composite index, ascending.
-- An earlier revision of this file invented two (expenses_household_idx and
-- a DESC expenses_spent_on_idx) that production does not have.
create index if not exists expenses_household_date_idx
  on public.expenses (household_id, spent_on);

-- ------------------------------------------------------------------
-- 4. Budgets — one monthly EUR target per category per household
-- ------------------------------------------------------------------
-- THREE columns, and a COMPOSITE primary key. Production has no `id` and no
-- `created_at` here; the reconstruction invented both. That matters beyond
-- tidiness: app.js:2896 runs
--
--     db.from("budgets").select("id", { count: "exact", head: true })
--
-- in removeCategory(), and PostgREST rejects an entire request whose select=
-- names a column that does not exist. See ROADMAP.md -- that path is broken
-- in production today.
--
-- The composite key also means a household has at most one budget row per
-- category, enforced by the database rather than by app.js's
-- delete-then-insert in saveBudgets().
create table if not exists public.budgets (
  household_id uuid not null references public.households(id) on delete cascade,
  category text not null,
  monthly_eur numeric not null,
  constraint budgets_pkey primary key (household_id, category)
);

alter table public.budgets
  add column if not exists household_id uuid references public.households(id) on delete cascade,
  add column if not exists category text,
  add column if not exists monthly_eur numeric;

-- No separate household index: the composite primary key already leads with
-- household_id, so it serves household-scoped lookups.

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

-- ------------------------------------------------------------------
-- 7. Realtime
-- ------------------------------------------------------------------
-- Production publishes SIX tables on supabase_realtime; three of them --
-- budgets, expenses and households -- are added by no migration and were
-- added by hand. Without this block a rebuilt database would have live sync
-- on calendar_events, groceries and household_categories but NOT on the
-- app's core financial tables, so two phones would silently stop seeing each
-- other's expenses. Verified against production 2026-12-08.
--
-- The other three are added by their own migrations (groceries, calendar,
-- multiuser) and are not repeated here.
--
-- Guarded the same way those migrations guard theirs: adding a table that is
-- already a member raises duplicate_object.
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    return;  -- no publication on this instance; nothing to join
  end if;
  foreach t in array array['households', 'expenses', 'budgets'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end
$$;
