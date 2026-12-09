-- OurSpending — Phase 3: reversals, dynamic rate pairs and import visibility.
--
-- Three additive changes, each small, each with a reason that is not obvious
-- from the DDL alone.
--
-- ROLLBACK
--   alter table public.transaction_events drop column if exists reverses_expense_id;
--   drop view if exists public.import_health;
--   -- the widened CHECKs are supersets; narrowing them again is only safe
--   -- once no row uses a new value:
--   --   delete from public.transaction_events where match_method = 'reversal';
--   --   delete from public.transaction_events where review_reason = 'reversal_target_not_found';

-- ============================================================
--  1. Reversals
-- ============================================================
-- A cancelled card payment states the MERCHANT's amount ("Taxi App cancelled
-- your payment of 1,565 KES") and never says what returned to the account.
-- Converting that at today's rate would reverse a different number from the
-- one that was taken, so the engine finds the original purchase and mirrors
-- its own euro amount. This column records which expense was undone, so the
-- pair is auditable afterwards rather than being two unrelated rows that
-- happen to cancel out.
alter table public.transaction_events
  add column if not exists reverses_expense_id uuid
    references public.expenses(id) on delete set null;

create index if not exists transaction_events_reverses_idx
  on public.transaction_events (reverses_expense_id)
  where reverses_expense_id is not null;

-- Widen the two vocabularies for the reversal path. Both are supersets, so
-- every existing row still satisfies them.
alter table public.transaction_events
  drop constraint if exists transaction_events_match_method_check;
alter table public.transaction_events
  add constraint transaction_events_match_method_check
  check (match_method is null or match_method in
         ('new', 'external_ref', 'account_amount_window', 'fingerprint',
          'reversal', 'manual_link'));

alter table public.transaction_events
  drop constraint if exists transaction_events_review_reason_check;
alter table public.transaction_events
  add constraint transaction_events_review_reason_check
  check (review_reason is null or review_reason in
         ('fuzzy_candidate', 'ambiguous_candidates', 'unknown_account',
          'unsupported_currency', 'missing_amount', 'reversal_target_not_found',
          'stale_observed'));

-- A reversal must stay inside its own household, exactly like expense_id and
-- suggested_expense_id. Folded into the existing guard rather than given its
-- own trigger, so there is one place that answers "can this event point
-- there".
create or replace function public.check_event_household()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.expense_id is not null
     and not exists (select 1 from public.expenses e
                      where e.id = new.expense_id
                        and e.household_id = new.household_id) then
    raise exception 'event_expense_other_household'
      using errcode = 'check_violation';
  end if;
  if new.suggested_expense_id is not null
     and not exists (select 1 from public.expenses e
                      where e.id = new.suggested_expense_id
                        and e.household_id = new.household_id) then
    raise exception 'event_suggestion_other_household'
      using errcode = 'check_violation';
  end if;
  if new.reverses_expense_id is not null
     and not exists (select 1 from public.expenses e
                      where e.id = new.reverses_expense_id
                        and e.household_id = new.household_id) then
    raise exception 'event_reversal_other_household'
      using errcode = 'check_violation';
  end if;
  if new.account_id is not null
     and not exists (select 1 from public.accounts a
                      where a.id = new.account_id
                        and a.household_id = new.household_id) then
    raise exception 'event_account_other_household'
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;

comment on column public.transaction_events.reverses_expense_id is
  'The expense this event undoes (a cancelled card payment). The reversing '
  'ledger row mirrors that expense''s own amount and rate, negated, so the '
  'pair nets to exactly zero and no historical rate is recomputed.';

-- ============================================================
--  2. Rate pairs that can be added without a code change
-- ============================================================
-- household_rates already exists (Phase 1) and is still empty. Seeding it
-- from the two legacy columns is what makes it the source of truth without
-- changing a single stored amount: every expense keeps its own `rate_used`,
-- which is what historical immutability actually rests on. Adding a pair
-- becomes one INSERT.
--
-- Idempotent: the insert is skipped for a pair that already exists, so a
-- household that has edited its rates since is never overwritten.
insert into public.household_rates (household_id, currency, per_eur)
select h.id, 'USD', h.usd_per_eur
  from public.households h
 where h.usd_per_eur is not null and h.usd_per_eur > 0
on conflict (household_id, currency) do nothing;

insert into public.household_rates (household_id, currency, per_eur)
select h.id, 'COP', h.cop_per_eur
  from public.households h
 where h.cop_per_eur is not null and h.cop_per_eur > 0
on conflict (household_id, currency) do nothing;

-- EUR against itself is 1 by definition. Storing it means a rate lookup has
-- no special case for the base currency.
insert into public.household_rates (household_id, currency, per_eur)
select h.id, 'EUR', 1 from public.households h
on conflict (household_id, currency) do nothing;

comment on table public.household_rates is
  'One row per currency pair the household holds, against EUR. The source of '
  'truth for CONVERTING NEW transactions. It is never used to restate an '
  'existing expense: every expense stores the rate_used that applied when it '
  'was written, and that number is never recomputed.';

-- ============================================================
--  3. Import health, as something a person can act on
-- ============================================================
-- "72 messages could not be parsed" is not actionable. "68 newsletters, 3
-- cancelled payments and 1 wording we have never seen" is. This view groups
-- the ledger by what actually happened, newest first, so the app can show a
-- list with a next step beside each line rather than a number.
create or replace view public.import_health
with (security_invoker = true)
as
  select
    m.household_id,
    m.source,
    m.status,
    coalesce(m.skip_reason, m.error_summary, '-')            as detail,
    count(*)                                                  as message_count,
    max(m.received_at)                                        as last_seen,
    min(m.received_at)                                        as first_seen,
    -- Whether a person can do anything about it. A newsletter and an
    -- already-imported message are noise in an error list; an unknown
    -- template and a failure are not.
    (m.status = 'failed'
      or (m.status = 'unparsed'
          and coalesce(m.skip_reason, m.error_summary, '') <> 'wise_marketing'))
                                                              as actionable
    from public.email_import_messages m
   group by m.household_id, m.source, m.status,
            coalesce(m.skip_reason, m.error_summary, '-'),
            (m.status = 'failed'
              or (m.status = 'unparsed'
                  and coalesce(m.skip_reason, m.error_summary, '') <> 'wise_marketing'));

revoke all on public.import_health from anon;
grant select on public.import_health to authenticated;

comment on view public.import_health is
  'Email import outcomes grouped by what happened, with an `actionable` flag '
  'so a newsletter never sits in the same list as a template nobody has '
  'written yet. security_invoker, so the ledger''s own RLS applies.';
