-- OurSpending — Phase 6b: the full life of a recurring expense.
--
-- Phase 6 could detect a subscription and forecast it. This adds the parts a
-- person needs to OWN one: create it from nothing, change it, pause it,
-- archive it, say how it is split and where it is charged, and say whether
-- its amount is fixed or genuinely variable.
--
-- The rule that has not changed: AN EXPECTATION IS STILL NOT AN EXPENSE.
-- Nothing here stores an expected payment, nothing here writes to
-- `public.expenses`, and `tests/recurrence-schema.test.js` still fails if
-- anything ever does.
--
-- Additive and idempotent.

-- ============================================================
--  1. The columns a person configures
-- ============================================================

alter table public.recurring_rules
  -- "Every N". The cadence stays the unit (weekly, monthly, …) and this
  -- multiplies it, so "every 6 weeks" and "every 2 years" need no new
  -- vocabulary and no new date arithmetic. 1 for everything that existed
  -- before, which is what those rules already meant.
  add column if not exists interval_count smallint not null default 1,

  -- fixed    the charge is the same every time. A different amount is a
  --          PRICE CHANGE and is surfaced.
  -- variable the amount is expected to move -- an energy bill, a usage
  --          charge. The timing still matters, so a missed one is still
  --          flagged, but a different amount is simply the amount, and
  --          calling it a price rise every month would be noise.
  add column if not exists amount_mode text not null default 'fixed',

  -- What the charge IS, so a confirmed rule describes the payment rather
  -- than only predicting it. All nullable: a rule learned from history
  -- inherits what the history had, and history that says nothing stays
  -- saying nothing.
  add column if not exists category text,
  -- Mirrors expenses.kind: 'shared', 'p0', 'p1'.
  add column if not exists expense_kind text,
  -- Mirrors expenses.payer: which of the two paid. Only meaningful for a
  -- shared charge.
  add column if not exists payer smallint,

  -- When the rule starts expecting. This is what lets a person create a
  -- subscription BEFORE its first charge: without it the first expectation
  -- could only be derived from a charge that has not happened yet.
  add column if not exists starts_on date,
  -- A known end. A twelve-month contract stops expecting on its own rather
  -- than being reported missing forever.
  add column if not exists ends_on date,

  add column if not exists paused_at timestamptz;

-- Widen the status vocabulary. `paused` and `archived` are different things
-- and both are needed: a paused subscription is coming back and should stop
-- raising alarms meanwhile; an archived one is over and should leave the
-- screen without taking its history with it.
alter table public.recurring_rules
  drop constraint if exists recurring_rules_status_check;
alter table public.recurring_rules
  add constraint recurring_rules_status_check
  check (status in ('active', 'paused', 'dismissed', 'ended', 'archived'));

alter table public.recurring_rules
  drop constraint if exists recurring_rules_amount_mode_check;
alter table public.recurring_rules
  add constraint recurring_rules_amount_mode_check
  check (amount_mode in ('fixed', 'variable'));

alter table public.recurring_rules
  drop constraint if exists recurring_rules_interval_count_check;
alter table public.recurring_rules
  add constraint recurring_rules_interval_count_check
  check (interval_count >= 1 and interval_count <= 52);

alter table public.recurring_rules
  drop constraint if exists recurring_rules_expense_kind_check;
alter table public.recurring_rules
  add constraint recurring_rules_expense_kind_check
  check (expense_kind is null or expense_kind in ('shared', 'p0', 'p1'));

-- A payer is only meaningful for a shared charge, and a shared charge needs
-- one. Without this pairing a rule could say "shared" and name nobody, which
-- is exactly the row the expense editor cannot render.
alter table public.recurring_rules
  drop constraint if exists recurring_rules_payer_pairing;
alter table public.recurring_rules
  add constraint recurring_rules_payer_pairing
  check ((expense_kind is distinct from 'shared' and payer is null)
         or (expense_kind = 'shared' and payer in (0, 1)));

alter table public.recurring_rules
  drop constraint if exists recurring_rules_dates_order;
alter table public.recurring_rules
  add constraint recurring_rules_dates_order
  check (ends_on is null or starts_on is null or ends_on >= starts_on);

-- `paused` and `paused_at` must agree, or a paused rule with no timestamp
-- becomes impossible to explain on screen.
alter table public.recurring_rules
  drop constraint if exists recurring_rules_paused_pairing;
alter table public.recurring_rules
  add constraint recurring_rules_paused_pairing
  check ((status = 'paused') = (paused_at is not null));

comment on column public.recurring_rules.interval_count is
  'Multiplies the cadence: cadence=''weekly'', interval_count=6 is every six '
  'weeks. 1 for every rule that predates this column, which is what they '
  'already meant.';
comment on column public.recurring_rules.amount_mode is
  'fixed: a different amount is a price change and is surfaced. variable: '
  'the amount is expected to move, so only the timing is watched.';
comment on column public.recurring_rules.starts_on is
  'When the rule begins expecting. Lets a subscription be created before its '
  'first charge, which no amount of history could do.';

-- ============================================================
--  2a. The two pieces of arithmetic, as functions
-- ============================================================

-- The merchant key, character for character the same as
-- `normalizeMerchant()` in `_shared/reconciliation.ts` -- which is what the
-- engine already writes into `transaction_events.merchant_norm` -- and the
-- same again in `recurrence.js`.
--
-- Three copies, because three runtimes need it. A SECOND, nearly-identical
-- normaliser would be worse than three identical ones: the app would hold
-- two different ideas of "the same merchant", and a subscription could match
-- an event the engine thought was a different shop. So
-- `tests/recurrence-schema.test.js` runs all three over one corpus and fails
-- if any of them disagrees, exactly as confidence_rank() is held to its
-- TypeScript twin.
--
-- The diacritic fold is a `translate` rather than `unaccent`, which is an
-- extension this project does not install. The list is the Latin letters
-- that NFD actually decomposes; ß, æ and ø do not decompose, so JavaScript
-- turns them into spaces and so does the character class below. Keeping the
-- two in step matters more than folding them "better".
create or replace function public.normalize_merchant(s text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          translate(
            lower(coalesce(s, '')),
            'àáâãäåçèéêëìíîïñòóôõöùúûüýÿšžčćęąńśżźřťďůāēīōūğ',
            'aaaaaaceeeeiiiinooooouuuuyyszcceanszzrtduaeioug'),
          '[^a-z0-9 ]+', ' ', 'g'),
        -- A run of digits is a store or terminal number, not part of the
        -- name: NETFLIX 4471 and NETFLIX 9982 are one merchant.
        '\y\d{2,}\y', ' ', 'g'),
      '\s+', ' ', 'g'))
$$;

comment on function public.normalize_merchant(text) is
  'The merchant key. Mirrors normalizeMerchant() in _shared/reconciliation.ts '
  'and in recurrence.js; a test holds all three implementations together.';

create or replace function public.cadence_interval(c text)
returns interval
language sql
immutable
set search_path = ''
as $$
  select case c
    when 'weekly'      then interval '7 days'
    when 'fortnightly' then interval '14 days'
    when 'monthly'     then interval '1 month'
    when 'quarterly'   then interval '3 months'
    when 'yearly'      then interval '1 year'
    else null
  end
$$;

-- One period on, with the billing day restored.
--
-- Postgres clamps 31 January + 1 month to 28 February, which is right. What
-- it cannot know is that the subscription should be back on the 31st in
-- March rather than staying on the 28th for ever -- so the anchor day is
-- re-applied after the move. Without this a month-end subscription walks
-- backwards through the calendar one February at a time.
create or replace function public.next_recurrence(
  from_date date, cadence text, n integer, anchor_day integer)
returns date
language plpgsql
immutable
set search_path = ''
as $$
declare
  step interval := public.cadence_interval(cadence);
  moved date;
  month_start date;
  last_day integer;
begin
  if from_date is null or step is null then return null; end if;
  moved := (from_date + (greatest(coalesce(n, 1), 1) * step))::date;
  if cadence in ('monthly', 'quarterly', 'yearly') and anchor_day is not null then
    month_start := date_trunc('month', moved)::date;
    last_day := extract(day from (month_start + interval '1 month - 1 day'))::integer;
    moved := month_start + (least(anchor_day, last_day) - 1);
  end if;
  return moved;
end
$$;

comment on function public.next_recurrence(date, text, integer, integer) is
  'The next charge date. Mirrors advance()/addMonths() in recurrence.js, '
  'including the anchor day coming back after a short month, and a test '
  'holds the two implementations together.';

-- ============================================================
--  2. The expectation, computed in SQL
-- ============================================================
-- The browser works expectations out in `recurrence.js`. The reconciliation
-- engine runs in Deno and needs the same answer, and giving it a second
-- hand-written copy of the month arithmetic is how two answers drift apart.
--
-- So the engine reads THIS view instead. Postgres already does month
-- arithmetic correctly -- `date + interval '1 month'` clamps 31 January to
-- 28 February -- which is the hard part, and the part a reimplementation
-- would get wrong.
--
-- `tests/recurrence-schema.test.js` drives this view and `recurrence.js`
-- over the same rules and asserts they agree, the same way confidence_rank()
-- in SQL is held to its TypeScript twin.
create or replace view public.recurring_expectations
with (security_invoker = true)
as
  with base as (
    select r.*,
           -- The last real charge that belongs to this rule. Matched on the
           -- same key the detector groups by: merchant, currency, account.
           (select max(x.spent_on)
              from public.expenses x
             where x.household_id = r.household_id
               and x.is_transfer = false
               and x.amount_orig > 0
               and coalesce(x.account_id, '00000000-0000-0000-0000-000000000000'::uuid)
                   = coalesce(r.account_id, '00000000-0000-0000-0000-000000000000'::uuid)
               and upper(x.currency) = upper(r.currency)
               and public.normalize_merchant(x.note) = r.merchant_norm
           ) as last_seen_on
      from public.recurring_rules r
     where r.status in ('active', 'paused')
  )
  select b.id                as rule_id,
         b.household_id,
         b.account_id,
         b.card_id,
         b.merchant_norm,
         b.label,
         b.currency,
         b.cadence,
         b.interval_count,
         b.amount_mode,
         b.expected_amount,
         b.tolerance_pct,
         b.status,
         b.starts_on,
         b.ends_on,
         b.last_seen_on,
         -- One period on from the last charge, or from starts_on when there
         -- has never been one. NULL when neither exists: a rule with no
         -- history and no start date cannot say when anything is due, and
         -- saying so is better than picking a date.
         case
           when b.last_seen_on is not null then
             public.next_recurrence(b.last_seen_on, b.cadence, b.interval_count, b.anchor_day)
           when b.starts_on is not null then b.starts_on
           else null
         end as next_expected_on
    from base b;

revoke all on public.recurring_expectations from anon;
grant select on public.recurring_expectations to authenticated;

comment on view public.recurring_expectations is
  'The next expected charge per active or paused rule, computed with '
  'Postgres interval arithmetic so the Edge Functions need no second copy '
  'of the month maths. Stores nothing: an expectation is not an expense.';

-- ============================================================
--  3. Ambiguous recurring matches go to the review queue
-- ============================================================
-- A charge that looks like it satisfies a rule but is not obviously the same
-- merchant. "NETFLIX.COM" is expected; "NETFLIX INTL BV" arrives on the same
-- account, for the same amount, on the expected day.
--
-- Merging them automatically would be a guess, and §2.4 is explicit that an
-- ambiguous match is parked rather than merged. So it joins the queue a
-- person already looks at, with a reason of its own.
alter table public.transaction_events
  drop constraint if exists transaction_events_review_reason_check;
alter table public.transaction_events
  add constraint transaction_events_review_reason_check
  check (review_reason is null or review_reason in
         ('fuzzy_candidate', 'ambiguous_candidates', 'unknown_account',
          'unsupported_currency', 'missing_amount', 'reversal_target_not_found',
          'transfer_destination_unknown', 'stale_observed',
          'recurring_candidate'));
