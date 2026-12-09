-- OurSpending — pre-removal verification, Phase 0.
--
-- READ-ONLY. One statement, ONE result set -- the Supabase SQL Editor shows
-- only the last result of a multi-statement run, so everything is unioned
-- into a single table with its own PASS/STOP verdict per row.
--
-- Answers three questions at once:
--   1. Is Steffie & WJ's timezone set to America/Bogota?
--   2. Does the Jim & Melissa test household hold any data?
--   3. Does its one member own anything outside that household?
--
-- Row '4. VERDICT' is the one to read. Returns no merchant, no amount and no
-- email content -- only counts, a display name and a timezone.

with wj  as (select '6ccffa8e-497e-45cb-874d-cc3eb6d2afad'::uuid id),
     jm  as (select 'a1c2e958-0dae-475c-ad4a-35f43ef41a73'::uuid id),
     dep as (
       select 'expenses' t, count(*) n from public.expenses, jm where household_id = jm.id
       union all select 'budgets',                count(*) from public.budgets,                jm where household_id = jm.id
       union all select 'groceries',              count(*) from public.groceries,              jm where household_id = jm.id
       union all select 'calendar_events',        count(*) from public.calendar_events,        jm where household_id = jm.id
       union all select 'calendar_feeds',         count(*) from public.calendar_feeds,         jm where household_id = jm.id
       union all select 'household_categories',   count(*) from public.household_categories,   jm where household_id = jm.id
       union all select 'merchant_category_rules',count(*) from public.merchant_category_rules,jm where household_id = jm.id
       union all select 'provider_connections',   count(*) from public.provider_connections,   jm where household_id = jm.id
       union all select 'wise_transactions',      count(*) from public.wise_transactions,      jm where household_id = jm.id
       union all select 'email_import_messages',  count(*) from public.email_import_messages,  jm where household_id = jm.id
     ),
     mem as (select p.id, p.display_name,
                    (select count(*) from public.expenses e                 where e.created_by = p.id) ec,
                    (select count(*) from public.email_import_connections c where c.user_id    = p.id) gc,
                    (select count(*) from public.calendar_connections c     where c.user_id    = p.id) cc
               from public.profiles p, jm where p.household_id = jm.id)
select '1. TIMEZONE' step, 'Steffie & WJ timezone' item,
       coalesce((select timezone from public.households h, wj where h.id = wj.id), '(NOT SET)') val,
       case when (select timezone from public.households h, wj where h.id = wj.id) = 'America/Bogota'
            then 'PASS' else 'FAIL' end verdict
union all
select '2. DEPENDENCY', 'jim&melissa.'||t, n::text,
       case when n = 0 then 'PASS' else 'STOP - has data' end from dep
union all
select '2. DEPENDENCY', 'jim&melissa.profiles',
       (select count(*)::text from public.profiles pr, jm where pr.household_id = jm.id),
       case when (select count(*) from public.profiles pr, jm where pr.household_id = jm.id) = 1
            then 'PASS (1 expected)' else 'CHECK' end
union all
select '3. MEMBER', 'display_name', coalesce((select display_name from mem),'(none)'), 'info'
union all
select '3. MEMBER', 'expenses_created_anywhere', coalesce((select ec::text from mem),'0'),
       case when coalesce((select ec from mem),0) = 0 then 'PASS' else 'STOP - owns expenses' end
union all
select '3. MEMBER', 'gmail_connections', coalesce((select gc::text from mem),'0'),
       case when coalesce((select gc from mem),0) = 0 then 'PASS' else 'STOP - owns a connection' end
union all
select '3. MEMBER', 'calendar_connections', coalesce((select cc::text from mem),'0'),
       case when coalesce((select cc from mem),0) = 0 then 'PASS' else 'STOP - owns a connection' end
union all
select '4. VERDICT', 'safe to remove test household?', '',
       case when (select coalesce(sum(n),0) from dep) = 0
             and coalesce((select ec+gc+cc from mem),0) = 0
            then 'YES - run the DELETE' else 'NO - do not run the DELETE' end
union all
select '5. CONTROL', 'Steffie & WJ expense count (must not change)',
       (select count(*)::text from public.expenses ex, wj where ex.household_id = wj.id), 'info'
order by step, item;
