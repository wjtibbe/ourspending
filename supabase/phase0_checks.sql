-- OurSpending — Phase 0 production health checks.
--
-- READ-ONLY. Every statement is a SELECT. Nothing is created, altered,
-- deleted or scheduled. Safe to run on production at any time.
--
-- Returns NO merchant names, NO amounts, NO email content, NO tokens and NO
-- secret values -- only states, counts and dates. Section 1 reports the cron
-- job's existence and schedule but never its command, which embeds the
-- endpoint and the shared secret.
--
-- RUN THEM ONE AT A TIME. The Supabase SQL Editor displays only the LAST
-- result set of a multi-statement run, so pasting this whole file shows you
-- query 8 and silently discards the other seven. Each numbered block below is
-- self-contained: select one, run it, read it, move on.

-- ============================================================
--  QUERY 1 of 8 — Is the hourly Gmail sync installed and ready?
-- ============================================================
select jsonb_pretty(public.gmail_cron_health()) as gmail_cron_health;

-- ============================================================
--  QUERY 2 of 8 — Is the Gmail connection itself healthy?
-- ============================================================
-- Deliberately omits account_email, granted_scopes and every credential
-- column. `hours_since_success` is the number that matters: sync-health.js
-- measures staleness from the last SUCCESS, not the last attempt, because a
-- job that runs hourly and fails every time would otherwise look fine.
select
  enabled,
  status,
  coalesce(last_error, '-')                                   as last_error,
  last_checked_at,
  last_synced_at,
  round(extract(epoch from (now() - last_synced_at)) / 3600.0, 1)
                                                              as hours_since_success,
  case
    when not enabled                       then 'DISABLED'
    when last_error in ('reconnect_required', 'insufficient_scope',
                        'invalid_grant')   then 'RECONNECT NEEDED'
    when last_error is not null            then 'LAST SYNC FAILED'
    when last_synced_at is null            then 'NEVER SYNCED'
    when now() - last_synced_at > interval '2 hours'
                                           then 'DELAYED'
    else 'HEALTHY'
  end                                                         as verdict
from public.email_import_connections
order by created_at;

-- ============================================================
--  QUERY 3 of 8 — Ledger state breakdown
-- ============================================================
-- Counts and states only. See supabase/ledger_status.sql for the fuller view.
select
  status,
  coalesce(skip_reason, '-')  as skip_reason,
  count(*)                    as messages,
  count(expense_id)           as with_expense,
  case
    when status in ('received', 'failed', 'unparsed')       then 'RETRYABLE'
    when status = 'skipped'
     and skip_reason in ('no_household', 'unresolved_slot') then 'RETRYABLE'
    else 'TERMINAL'
  end                         as on_next_sync,
  min(received_at)            as oldest,
  max(received_at)            as newest
from public.email_import_messages
group by status, skip_reason
order by on_next_sync desc, messages desc;

-- ------------------------------------------------------------------
--  QUERY 4 of 8 — How recently did an import produce an expense?
-- ------------------------------------------------------------------
select
  count(*)                                                   as imported_total,
  count(*) filter (where received_at > now() - interval '7 days')
                                                             as imported_last_7d,
  max(received_at)                                           as most_recent_import
from public.email_import_messages
where status = 'imported';

-- ============================================================
--  QUERY 5 of 8 — Household timezone, as it stands
-- ============================================================
select
  id,
  name,
  coalesce(timezone, '(not set -- treated as UTC)') as timezone
from public.households
order by created_at;

-- ============================================================
--  QUERY 6 of 8 — How many historical expenses are filed on the wrong day?
-- ============================================================
-- ASSESSMENT ONLY. This modifies nothing.
--
-- spent_on was computed with the household timezone in force AT IMPORT TIME.
-- With timezone NULL that is UTC, so a purchase at 20:01 in Bogota -- 01:01
-- UTC the next day -- was filed one day late. Setting the timezone fixes
-- FUTURE imports; it does not retroactively move existing rows.
--
-- Only rows with occurred_at can be judged: that is the true instant. Rows
-- without it (manual entries, and imports from before
-- 20260824100000_transaction_timestamps) have no instant to compare against,
-- so their spent_on is simply what was entered and is not wrong.
select
  count(*)                                                   as expenses_total,
  count(occurred_at)                                         as have_occurred_at,
  count(*) - count(occurred_at)                              as cannot_be_judged,
  count(*) filter (
    where occurred_at is not null
      and spent_on <> (occurred_at at time zone 'America/Bogota')::date
  )                                                          as would_shift_under_bogota
from public.expenses;

-- ------------------------------------------------------------------
--  QUERY 7 of 8 — The shape of the discrepancy: how far off, over what period
-- ------------------------------------------------------------------
-- A healthy result is every row at -1 (filed a day late), none at +1.
select
  (occurred_at at time zone 'America/Bogota')::date - spent_on as day_offset,
  count(*)                                                     as expenses,
  min(spent_on)                                                as earliest,
  max(spent_on)                                                as latest
from public.expenses
where occurred_at is not null
  and spent_on <> (occurred_at at time zone 'America/Bogota')::date
group by 1
order by 1;

-- ------------------------------------------------------------------
--  QUERY 8 of 8 — Which source produced the misfiled rows
--  ANSWERED 2026-12-08: 54 rows, all source=wise, occurred_at_source=
--  gmail_internal_date. The import pipeline, as expected.
-- ------------------------------------------------------------------
select
  coalesce(source_provider, '(manual)')  as source,
  coalesce(occurred_at_source, '-')      as occurred_at_source,
  count(*)                               as misfiled
from public.expenses
where occurred_at is not null
  and spent_on <> (occurred_at at time zone 'America/Bogota')::date
group by 1, 2
order by misfiled desc;
