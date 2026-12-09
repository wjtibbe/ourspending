-- OurSpending — remove the obsolete "Jim & Melissa" test household.
--
-- ****************************************************************
--  NOT A MIGRATION. NOT RUN BY CI. Defaults to ROLLBACK.
--  Approved 2026-12-08 for the test household ONLY.
-- ****************************************************************
--
-- DELETES NO AUTHENTICATION ACCOUNT. That was excluded from the approval and
-- is excluded here: nothing below touches auth.users, and the member's
-- profile row survives with household_id set to NULL, which is the same
-- state any signed-up user has before joining a household. They can create
-- or join one afterwards.
--
-- ============================================================
--  WHAT WAS VERIFIED, 2026-12-08
-- ============================================================
-- Every household-scoped table was counted for
-- a1c2e958-0dae-475c-ad4a-35f43ef41a73:
--
--   expenses 0   budgets 0   groceries 0   calendar_events 0
--   calendar_feeds 0   household_categories 0   merchant_category_rules 0
--   provider_connections 0   wise_transactions 0   email_import_messages 0
--   profiles 1
--
-- So there is no test DATA to remove -- only the household row and one
-- membership. Re-run STEP 1 before committing: these counts are from
-- 2026-12-08 and the point of checking is that they are still zero.
--
-- ============================================================
--  WHY A PLAIN DELETE FAILS
-- ============================================================
-- profiles.household_id is ON DELETE SET NULL, so deleting the household
-- makes Postgres write NULL into that member's row -- and
-- guard_household_assignment() (20260729012421) refuses EVERY change to
-- household_id, including that one:
--
--   ERROR: household_assignment_forbidden
--   HINT:  Use create_household() or join_household().
--
-- This is the interaction recorded in ROADMAP.md under Phase 0. The guard
-- has a deliberate escape hatch -- a transaction-local flag that
-- create_household() and join_household() set -- and STEP 2 uses it for one
-- statement inside one transaction. PostgREST clients cannot set it, so this
-- does not widen anything.
--
-- The alternative, deleting the profile row first, is NOT used: it would
-- orphan the auth account rather than returning it to "signed up, no
-- household".

-- ============================================================
--  STEP 1 — VERIFY (read-only, run on its own first)
-- ============================================================
select 'households'              as tbl, count(*) from public.households              where id            = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'profiles',              count(*) from public.profiles                where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'expenses',              count(*) from public.expenses                where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'budgets',               count(*) from public.budgets                 where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'groceries',             count(*) from public.groceries               where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'calendar_events',       count(*) from public.calendar_events         where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'calendar_feeds',        count(*) from public.calendar_feeds          where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'household_categories',  count(*) from public.household_categories    where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'merchant_category_rules',count(*) from public.merchant_category_rules where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'provider_connections',  count(*) from public.provider_connections    where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'wise_transactions',     count(*) from public.wise_transactions       where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
union all select 'email_import_messages', count(*) from public.email_import_messages   where household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'
order by 1;

-- EVERY count except households (1) and profiles (1) must be 0.
-- If any other row is non-zero, STOP: it is not an empty test household any
-- more and the approval given does not cover deleting real data.

-- Who the member is, and whether they own anything outside this household.
-- All three trailing counts should be 0 for a disposable test account.
select p.id, p.display_name, p.slot, p.created_at,
       (select count(*) from public.expenses e                 where e.created_by = p.id) as expenses_created,
       (select count(*) from public.email_import_connections c where c.user_id    = p.id) as gmail_connections,
       (select count(*) from public.calendar_connections c     where c.user_id    = p.id) as calendar_connections
from public.profiles p
where p.household_id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73';

-- Confirm the OTHER household is untouched by any of this.
select id, name,
       (select count(*) from public.expenses e where e.household_id = h.id) as expenses
from public.households h
order by h.created_at;

-- ============================================================
--  STEP 2 — DELETE (defaults to ROLLBACK)
-- ============================================================
-- Run only after STEP 1 reads as described. To apply, change the final
-- ROLLBACK to COMMIT and run again.

begin;

-- One statement, one transaction. set_config(..., true) is transaction-local,
-- so the guard closes again the moment this transaction ends, whether it
-- commits or rolls back.
select set_config('app.household_assign', 'on', true);

delete from public.households
 where id = 'a1c2e958-0dae-475c-ad4a-35f43ef41a73';

select set_config('app.household_assign', 'off', true);

-- Proof. Expect: one household left, and the ex-member still present with a
-- NULL household_id -- their login still works.
select 'households remaining' as check, count(*)::text as value from public.households
union all
select 'ex-member profile still exists',
       (select count(*)::text from public.profiles
         where id in (select id from public.profiles where household_id is null))
union all
select 'profiles with NULL household', (select count(*)::text from public.profiles where household_id is null)
union all
select 'Steffie & WJ expenses untouched',
       (select count(*)::text from public.expenses
         where household_id = '6ccffa8e-497e-45cb-874d-cc3eb6d2afad');

-- Steffie & WJ must still read 1229 (or higher if imports have run since).
-- If it has DROPPED, something is wrong -- roll back and stop.

ROLLBACK;  -- change to COMMIT only when the output above is right
