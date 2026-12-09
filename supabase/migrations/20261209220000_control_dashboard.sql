-- OurSpending — Phase 7: the control centre.
--
-- Everything here exists to answer questions a person currently has to open
-- the SQL editor for: what is connected, what arrived, what is not confirmed,
-- and which periods a bank has never told us about.
--
-- Two rules shaped every line of it.
--
--   1. No fabricated indicator. A view here reports a FACT or reports
--      nothing. Where a state cannot be known -- an integration that has
--      never run, a period no statement covers -- that is said, not guessed
--      at. The health LADDERS themselves stay in `control-dashboard.js` and
--      `sync-health.js`, where they are unit-tested; duplicating them in SQL
--      would give the app two answers that drift apart.
--
--   2. Nothing here writes a transaction. Every view is read-only, and the
--      one table records only what an import DID, never what it should have
--      done. Surfacing a suspicion must not become acting on one.
--
-- Idempotent: safe to re-apply.

-- ============================================================
--  1. statement_imports — the coverage ledger
-- ============================================================
-- Phase 5 deliberately did NOT create this table: per-line reversal already
-- exists through transaction_events, so an import-level record looked
-- speculative. Phase 7 gives it a concrete job that nothing else can do.
--
-- "Last imported period per account" and "which periods were never covered"
-- cannot be derived from the transactions themselves. The min/max dates of
-- the lines that arrived understate coverage at both ends, and a period that
-- was imported and happened to be EMPTY is indistinguishable from one that
-- was never imported at all. That difference is the whole point: one is
-- fine, the other is a month of spending nobody has checked.
--
-- It is deliberately small. No filename: bank exports are named after the
-- account ("ABNAMRO_NL12ABNA0123456789_2026-12.TAB"), so storing one would
-- write an IBAN into a row that exists only to hold a date range. No file
-- contents, no line bodies, no payloads -- Phase 5's rule that a statement
-- file is read and discarded still holds.
create table if not exists public.statement_imports (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households(id) on delete cascade,
  account_id    uuid not null references public.accounts(id)   on delete cascade,

  -- Which reader parsed it: 'camt053', 'mt940' or 'delimited'. Free text
  -- rather than a CHECK, for the same reason transaction_events.source is:
  -- a new reader must not need a migration before it is allowed to speak.
  format        text not null,

  -- The period the STATEMENT covers, which is not the same as the span of
  -- the lines inside it. For CAMT.053 and MT940 it comes from the statement's
  -- own header; for a delimited file it is the first and last row's dates,
  -- which is the most that file can honestly claim.
  period_start  date not null,
  period_end    date not null,

  -- Whether period_start/period_end were stated BY the file or inferred from
  -- its rows. Coverage from an inferred period is a weaker claim -- a CSV
  -- cannot say "and there was nothing else that week" -- and the dashboard
  -- says so rather than presenting the two as equal.
  period_source text not null default 'inferred',

  line_count       integer not null default 0,
  new_count        integer not null default 0,
  matched_count    integer not null default 0,
  duplicate_count  integer not null default 0,
  review_count     integer not null default 0,
  skipped_count    integer not null default 0,

  imported_by   uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now(),

  constraint statement_imports_period_order check (period_end >= period_start),
  constraint statement_imports_format_not_blank check (length(btrim(format)) > 0),
  constraint statement_imports_period_source_check
    check (period_source in ('stated', 'inferred')),
  constraint statement_imports_counts_nonneg
    check (line_count >= 0 and new_count >= 0 and matched_count >= 0
           and duplicate_count >= 0 and review_count >= 0 and skipped_count >= 0)
);

create index if not exists statement_imports_account_period_idx
  on public.statement_imports (account_id, period_start, period_end);
create index if not exists statement_imports_household_created_idx
  on public.statement_imports (household_id, created_at desc);

alter table public.statement_imports enable row level security;

-- SELECT, INSERT and DELETE for the household; no UPDATE.
--
-- No UPDATE because this is a log: a period either was imported or was not,
-- and editing the record afterwards would let coverage claim something that
-- never happened.
--
-- DELETE is allowed, because the opposite failure is worse. A wrong period
-- -- a file whose dates were misread -- would otherwise assert forever that
-- a month had been checked when it had not, and there would be no way to
-- withdraw the claim. Deleting a row forgets that an import happened; it
-- removes no transaction and no expense.
do $$
declare v text;
begin
  foreach v in array array['select', 'insert', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname = 'public' and tablename = 'statement_imports'
                      and policyname = 'statement imports: ' || v || ' own household') then
      if v = 'insert' then
        execute 'create policy "statement imports: insert own household"
                   on public.statement_imports for insert to authenticated
                   with check (household_id = public.my_household()
                               and exists (select 1 from public.accounts a
                                            where a.id = account_id
                                              and a.household_id = public.my_household()))';
      else
        execute format('create policy %I on public.statement_imports for %s to authenticated
                          using (household_id = public.my_household())',
                       'statement imports: ' || v || ' own household', v);
      end if;
    end if;
  end loop;
end
$$;

revoke all on public.statement_imports from anon;
grant select, insert, delete on public.statement_imports to authenticated;

comment on table public.statement_imports is
  'One row per confirmed statement import: which account, which period, how '
  'many lines did what. Exists so that "never imported" can be told apart '
  'from "imported and empty", which no transaction can express. Holds no '
  'filename and no file contents by design.';

-- An import may only name an account in its own household. The same defect
-- a foreign key cannot express as transaction_events.expense_id, and the
-- same remedy.
create or replace function public.check_statement_import_household()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.accounts a
                  where a.id = new.account_id
                    and a.household_id = new.household_id) then
    raise exception 'statement import % names account % outside household %',
      new.id, new.account_id, new.household_id;
  end if;
  return new;
end
$$;

drop trigger if exists statement_imports_household_check on public.statement_imports;
create trigger statement_imports_household_check
  before insert or update on public.statement_imports
  for each row execute function public.check_statement_import_household();

-- ============================================================
--  1b. expenses.card_id — which card, not just which account
-- ============================================================
-- "Spending by payment method" needs the card. The account answers a
-- different question: an ABN AMRO account with two debit cards is one
-- account and two payment methods, and the whole reason cards were given
-- owners in Phase 1 is that they are how spending splits between two people.
--
-- transaction_events has carried card_id since Phase 2, so the fact was
-- already being recorded -- it just stopped at the event and never reached
-- the ledger row the app reads. Deriving it through the events at read time
-- would leave every pre-engine row with no answer and make the breakdown
-- quietly partial.
--
-- Additive and null for every existing row, which is the honest value: those
-- payments really do predate any record of which card made them.
alter table public.expenses
  add column if not exists card_id uuid references public.account_cards(id) on delete set null;

create index if not exists expenses_card_idx
  on public.expenses (card_id) where card_id is not null;

comment on column public.expenses.card_id is
  'The card this payment was made with, when a source named one. NULL means '
  'unknown, never "no card" -- every row written before Phase 7 is NULL.';

-- A card must belong to the expense's own account. Without this an Apple Pay
-- Wallet name that matched the wrong card could attribute spending to the
-- wrong person's card on the right account, which is exactly the kind of
-- error nobody would notice.
create or replace function public.check_expense_card()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.card_id is not null then
    if new.account_id is null then
      raise exception 'expense % names card % but no account', new.id, new.card_id;
    end if;
    if not exists (select 1 from public.account_cards c
                    where c.id = new.card_id
                      and c.account_id = new.account_id) then
      raise exception 'expense % names card % which is not on account %',
        new.id, new.card_id, new.account_id;
    end if;
  end if;
  return new;
end
$$;

drop trigger if exists expenses_card_check on public.expenses;
create trigger expenses_card_check
  before insert or update on public.expenses
  for each row execute function public.check_expense_card();

-- card_id joins the columns a person's edit is remembered for. Re-created
-- here rather than edited in place in the Phase 2 migration, so that file
-- keeps describing the schema as it was when it shipped.
create or replace function public.record_manual_expense_edits()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  col text;
  edited text[] := old.manual_overrides;
begin
  if current_user = 'service_role' then
    return new;
  end if;

  foreach col in array array['amount_orig', 'currency', 'amount_eur', 'category',
                             'note', 'kind', 'payer', 'spent_on', 'account_id',
                             'card_id', 'is_transfer', 'counterpart_account_id'] loop
    if to_jsonb(old) -> col is distinct from to_jsonb(new) -> col
       and not (edited @> array[col]) then
      edited := edited || col;
    end if;
  end loop;

  new.manual_overrides := edited;
  return new;
end
$$;

-- ============================================================
--  2. Statement coverage per account
-- ============================================================
-- One row per account that has ever had a statement imported, plus the
-- facts the dashboard needs to say how fresh that is. Accounts with NO
-- import are deliberately absent rather than present with nulls: the app
-- joins them in from `accounts`, so "no statement has ever been imported for
-- this account" is rendered as exactly that, and never as a zero.
create or replace view public.statement_coverage
with (security_invoker = true)
as
  select s.household_id,
         s.account_id,
         count(*)                                  as import_count,
         min(s.period_start)                        as covered_from,
         max(s.period_end)                          as covered_to,
         max(s.created_at)                          as last_imported_at,
         -- The most recent import's own period, which is what "last
         -- imported period" means on screen. max(period_end) is the furthest
         -- the account has ever been covered to; they differ whenever an
         -- older statement is uploaded after a newer one.
         (array_agg(s.period_start order by s.created_at desc))[1] as last_period_start,
         (array_agg(s.period_end   order by s.created_at desc))[1] as last_period_end,
         (array_agg(s.format       order by s.created_at desc))[1] as last_format,
         bool_or(s.period_source = 'stated')        as any_period_stated,
         sum(s.line_count)                          as lines_total,
         sum(s.new_count)                           as new_total,
         sum(s.matched_count)                       as matched_total,
         sum(s.duplicate_count)                     as duplicate_total
    from public.statement_imports s
   group by s.household_id, s.account_id;

revoke all on public.statement_coverage from anon;
grant select on public.statement_coverage to authenticated;

comment on view public.statement_coverage is
  'Per-account statement coverage. An account with no imports is absent, not '
  'zero -- the app joins accounts in so "never imported" reads as itself.';

-- ============================================================
--  3. Coverage gaps
-- ============================================================
-- The uncovered stretches BETWEEN imported periods, for one account, in
-- order. Only interior gaps: the stretch before the first statement and the
-- one after the last are not gaps, they are simply the edges of what has
-- been imported, and reporting them would mean every account permanently
-- shows two "gaps" that no action can ever close.
--
-- Overlapping periods collapse: statements routinely repeat the previous few
-- days, and a running maximum of period_end is what makes a re-upload
-- produce no gap rather than a spurious one.
create or replace view public.statement_coverage_gaps
with (security_invoker = true)
as
  with ordered as (
    select s.household_id,
           s.account_id,
           s.period_start,
           s.period_end,
           max(s.period_end) over (
             partition by s.account_id
             order by s.period_start, s.period_end
             rows between unbounded preceding and 1 preceding
           ) as covered_through
      from public.statement_imports s
  )
  select household_id,
         account_id,
         (covered_through + 1) as gap_start,
         (period_start - 1)    as gap_end,
         (period_start - covered_through - 1)::integer as gap_days
    from ordered
   where covered_through is not null
     and period_start > covered_through + 1;

revoke all on public.statement_coverage_gaps from anon;
grant select on public.statement_coverage_gaps to authenticated;

comment on view public.statement_coverage_gaps is
  'Uncovered stretches between imported statement periods. Interior gaps '
  'only: the span before the first statement is not a gap, and showing it '
  'would put a permanent unfixable warning on every account.';

-- ============================================================
--  4. Transactions a statement never confirmed
-- ============================================================
-- A tap or an email is a PROVISIONAL observation. A statement is the bank
-- saying it happened. When a statement covers the day an observation falls
-- on and the observation is still provisional, one of two things is true:
-- the payment never actually completed, or reconciliation failed to match
-- it. Both are worth a person's attention; neither is worth acting on
-- automatically, so this view only lists.
--
-- The three conditions that keep this from becoming noise:
--
--   * Only events inside a period a statement actually covers. Without an
--     imported statement there is nothing to confirm against, and every
--     recent tap would appear here forever.
--   * A 3-day margin at the end of the covered period. Banks book late; a
--     statement downloaded on the 5th may not yet carry the 4th.
--   * Events already reviewed, or already held in the review queue, are
--     excluded. They are somewhere a person can see them; listing them twice
--     turns one job into two.
create or replace view public.unconfirmed_transactions
with (security_invoker = true)
as
  select e.id            as event_id,
         e.household_id,
         e.account_id,
         e.card_id,
         e.source,
         e.confidence,
         e.kind,
         e.direction,
         e.amount_value,
         e.amount_currency,
         e.merchant_raw,
         e.occurred_at,
         e.expense_id,
         c.covered_to,
         c.last_imported_at
    from public.transaction_events e
    join public.statement_coverage c
      on c.account_id = e.account_id
     and c.household_id = e.household_id
   where e.confidence in ('observed', 'notified')
     and e.account_id is not null
     and e.reviewed_at is null
     and not e.needs_review
     and e.occurred_at::date >= c.covered_from
     and e.occurred_at::date <= c.covered_to - 3
     -- No settled event reached the same expense. That IS confirmation, and
     -- it is the normal, happy outcome: the tap and the statement line are
     -- two observations of one payment.
     and not exists (
       select 1 from public.transaction_events s
        where s.expense_id = e.expense_id
          and e.expense_id is not null
          and s.confidence = 'settled'
     );

revoke all on public.unconfirmed_transactions from anon;
grant select on public.unconfirmed_transactions to authenticated;

comment on view public.unconfirmed_transactions is
  'Provisional observations inside a period a statement covers that no '
  'settled event ever confirmed. Lists only; creates nothing. Excludes the '
  'last 3 days of a covered period because banks book late.';

-- ============================================================
--  5. Possible duplicates, stated as possible
-- ============================================================
-- Two expenses that look like one payment recorded twice. The engine already
-- refuses to merge an ambiguous match and parks it in the review queue, so
-- this view is for the pairs that never reached the engine at all -- above
-- all the common one: a person types a payment in, and an importer later
-- creates its own row for the same payment.
--
-- The rule that keeps it quiet is DIFFERENT PROVENANCE. Two rows with the
-- same provenance are not evidence of anything: a household genuinely buys
-- two identical coffees, and ROADMAP §2.4 is explicit that two legitimate
-- identical purchases must never be merged. One typed row and one imported
-- row for the same amount on the same account within three days is a
-- different claim, and a weak one -- which is why nothing here acts, and why
-- `same_merchant` is exposed so the app can show the confident pairs first.
--
-- Bounded to 180 days: a self-join wants a horizon, and a duplicate from
-- last year is not something anyone is about to resolve.
create or replace view public.possible_duplicate_expenses
with (security_invoker = true)
as
  with provenance as (
    select x.id,
           x.household_id,
           x.account_id,
           x.amount_orig,
           x.currency,
           x.amount_eur,
           x.spent_on,
           x.note,
           x.is_transfer,
           -- One label per expense. Several events from the SAME source
           -- collapse; events from two sources make the provenance mixed,
           -- which already means reconciliation linked them, so such a row
           -- can never pair with anything here.
           --
           -- source_provider is the middle rung and it is the one that
           -- matters most in practice: every expense imported before the
           -- engine existed has no events at all, and without this fallback
           -- those rows would all read as 'manual' -- making the typed-row
           -- vs imported-row pair, the commonest real duplicate there is,
           -- invisible to this view.
           coalesce(
             (select string_agg(distinct ev.source, '+' order by ev.source)
                from public.transaction_events ev
               where ev.expense_id = x.id),
             x.source_provider,
             'manual') as provenance
      from public.expenses x
     where x.spent_on >= (current_date - 180)
  )
  select a.household_id,
         a.id            as expense_a,
         b.id            as expense_b,
         a.provenance    as provenance_a,
         b.provenance    as provenance_b,
         a.amount_orig,
         a.currency,
         a.amount_eur,
         a.account_id,
         a.spent_on      as spent_on_a,
         b.spent_on      as spent_on_b,
         abs(b.spent_on - a.spent_on)::integer as days_apart,
         (lower(btrim(coalesce(a.note, ''))) = lower(btrim(coalesce(b.note, '')))
           and btrim(coalesce(a.note, '')) <> '')                as same_merchant
    from provenance a
    join provenance b
      on b.household_id = a.household_id
     and b.id > a.id
     and b.account_id is not distinct from a.account_id
     and b.currency = a.currency
     and b.amount_orig = a.amount_orig
     and abs(b.spent_on - a.spent_on) <= 3
   where a.account_id is not null
     and a.provenance <> b.provenance
     and not a.is_transfer
     and not b.is_transfer;

revoke all on public.possible_duplicate_expenses from anon;
grant select on public.possible_duplicate_expenses to authenticated;

comment on view public.possible_duplicate_expenses is
  'Expense pairs that may be one payment recorded twice, restricted to pairs '
  'with DIFFERENT provenance (typed vs imported). Two rows of the same '
  'provenance are not evidence -- identical purchases are real. Lists only.';

-- ============================================================
--  6. Recent arrivals, with their provenance
-- ============================================================
-- What the control centre's "recently imported" list reads. One row per
-- expense an automated source produced, carrying the sources that observed
-- it and the best confidence any of them reached -- which is exactly the
-- verification status the dashboard shows.
--
-- The LEFT join matters. Every expense imported before the engine existed
-- (the Wise/Gmail rows, `source_provider = 'wise'`, `verification =
-- 'notified'`) has no transaction_events at all, and an inner join would
-- make the control centre report that nothing has ever been imported while
-- hundreds of imported rows sit in the ledger. So provenance falls back to
-- the columns those rows DO carry, which is a recorded fact and not a guess:
-- `source_provider` for the source, `verification` for the status.
create or replace view public.recent_imported_transactions
with (security_invoker = true)
as
  select x.id                  as expense_id,
         x.household_id,
         x.spent_on,
         x.occurred_at,
         x.occurred_at_source,
         x.note,
         x.category,
         x.kind                as expense_kind,
         x.payer,
         x.amount_orig,
         x.currency,
         x.amount_eur,
         x.merchant_amount,
         x.merchant_currency,
         x.account_id,
         x.card_id,
         x.is_transfer,
         x.manual_overrides,
         coalesce(ev.sources, x.source_provider)             as sources,
         ev.event_kinds,
         -- The engine's answer when there is one, the row's own recorded
         -- verification otherwise. Both are on the same four-rung ladder.
         coalesce(ev.best_confidence, x.verification)        as best_confidence,
         ev.last_event_at,
         coalesce(ev.event_count, 0)                         as event_count,
         (ev.expense_id is null)                             as pre_engine
    from public.expenses x
    left join (
      select e.expense_id,
             string_agg(distinct e.source, ',' order by e.source)  as sources,
             string_agg(distinct e.kind,   ',' order by e.kind)    as event_kinds,
             -- The ladder lives in confidence_rank(), so this cannot drift
             -- from the engine's own ordering.
             (array_agg(e.confidence order by public.confidence_rank(e.confidence) desc))[1]
                                                                   as best_confidence,
             max(e.occurred_at)                                    as last_event_at,
             count(*)                                              as event_count
        from public.transaction_events e
       where e.expense_id is not null
       group by e.expense_id
    ) ev on ev.expense_id = x.id
   where ev.expense_id is not null
      or x.source_provider is not null;

revoke all on public.recent_imported_transactions from anon;
grant select on public.recent_imported_transactions to authenticated;

comment on view public.recent_imported_transactions is
  'Expenses an automated source produced, with every source that observed '
  'them and the best confidence reached. Verification comes from '
  'confidence_rank() where events exist, and from the row''s own recorded '
  'verification for rows imported before the engine -- never from a guess.';

-- ============================================================
--  7. Integration facts — not integration verdicts
-- ============================================================
-- One row per integration, carrying only what was recorded: when it last
-- succeeded, when it last ran, what the last error said. The VERDICT
-- (healthy / delayed / failing / never used) is computed in
-- `control-dashboard.js`, against a clock, and unit-tested there.
--
-- That split is deliberate. `sync_health()` already exists in JavaScript and
-- is tested; a second copy in SQL would be a second answer, and the two would
-- disagree the first time a threshold changed. A view that returns facts can
-- be wrong only by being stale.
--
-- No credential, digest, token hint or alias appears here. The account a
-- person connected is named; the secret that connects it is not.
create or replace view public.integration_facts
with (security_invoker = true)
as
  -- Email import (Gmail, and the dormant forwarding path). The connection
  -- belongs to a PERSON, not a household -- it is their mailbox -- so the
  -- household comes from their profile.
  select 'email'::text                      as integration,
         p.household_id,
         c.user_id,
         c.provider                          as detail,
         c.enabled,
         c.last_synced_at                    as last_success_at,
         c.last_checked_at                   as last_attempt_at,
         c.last_error,
         null::integer                       as failure_count,
         c.created_at
    from public.email_import_connections c
    join public.profiles p on p.id = c.user_id
   where p.household_id = public.my_household()

  union all

  -- Apple Pay. Scoped to the caller: a person sees their own connection's
  -- state. The partner's row is their own business, and the dashboard says
  -- "not set up on this device" rather than reporting on someone else.
  select 'apple_pay'::text,
         p.household_id,
         a.user_id,
         a.device_label,
         a.enabled,
         a.last_event_at,
         a.last_event_at,
         a.last_error,
         a.failure_count,
         a.created_at
    from public.apple_pay_connections a
    join public.profiles p on p.id = a.user_id
   where a.user_id = auth.uid()

  union all

  -- Statement import. It has no connection to be healthy or unhealthy: it is
  -- a manual act, so the only fact is when it last happened per account.
  select 'statement'::text,
         s.household_id,
         s.imported_by,
         s.account_id::text,
         true,
         max(s.created_at),
         max(s.created_at),
         null::text,
         null::integer,
         min(s.created_at)
    from public.statement_imports s
   where s.household_id = public.my_household()
   group by s.household_id, s.imported_by, s.account_id;

revoke all on public.integration_facts from anon;
grant select on public.integration_facts to authenticated;

comment on view public.integration_facts is
  'Recorded facts per integration: last success, last attempt, last error. '
  'The health verdict is derived in control-dashboard.js so the app has one '
  'ladder, not two. Contains no credential, digest or token hint.';
