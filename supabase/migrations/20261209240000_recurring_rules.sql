-- OurSpending — Phase 6: recurring payments and subscriptions.
--
-- ============================================================
--  AN EXPECTATION IS NOT AN EXPENSE
-- ============================================================
-- Netflix will probably charge 13.99 on the 4th. That is a forecast, not
-- money that has left an account.
--
-- So there is exactly ONE table here, and it holds RULES. There is no table
-- of expected payments, no trigger that materialises one, and no function
-- that turns a rule into an expense. The forecast is computed in
-- `recurrence.js` at read time and never written anywhere, which is what
-- makes double counting a subscription impossible rather than merely
-- avoided: there is nothing to count twice.
--
-- Nothing in this file writes to `public.expenses`. That is the whole
-- safety property, and `tests/recurrence-schema.test.js` asserts it by
-- looking for triggers and functions rather than trusting this comment.
--
-- Additive and idempotent: safe to re-apply, and removing it costs only the
-- subscriptions screen.

create table if not exists public.recurring_rules (
  id             uuid primary key default gen_random_uuid(),
  household_id   uuid not null references public.households(id) on delete cascade,

  -- Where it is charged. Both nullable, and for the same reason
  -- transaction_events' are: an expense written before accounts existed
  -- names neither, and a rule learned from such history cannot invent one.
  account_id     uuid references public.accounts(id)      on delete set null,
  card_id        uuid references public.account_cards(id) on delete set null,

  -- The normalised merchant, which together with the currency and the
  -- account is what makes two charges the same subscription. Stored rather
  -- than recomputed so that changing the normaliser later cannot silently
  -- re-point an existing rule at a different merchant.
  merchant_norm  text not null,
  -- What a person actually reads: the merchant as the last charge spelled it.
  label          text not null,

  currency       text not null references public.currencies(code),
  cadence        text not null,
  -- The billing day for the month-based cadences. 31 means "the last day of
  -- the month", clamped per month -- a subscription billed on the 31st is
  -- billed on the 28th in February and on the 31st again in March.
  anchor_day     smallint,

  expected_amount numeric not null,
  -- The price before the most recent change, when there was one. Kept so a
  -- rise can be NAMED ("9.99 → 13.99") rather than just flagged. A price
  -- rise absorbed in silence is the commonest way a subscription costs more
  -- than anyone realises.
  previous_amount numeric,
  -- How far a charge may differ and still be this subscription. Per rule,
  -- because a fixed fee and a metered bill are not equally predictable.
  tolerance_pct  numeric not null default 5,

  --   active     a person confirmed it. This is the only state that
  --              produces expectations or can go missing.
  --   dismissed  a person said no. Kept precisely SO it is not suggested
  --              again -- a screen that asks the same question every month
  --              is a screen that gets ignored.
  --   ended      the subscription stopped. Kept for the history.
  status         text not null default 'active',
  -- Whether the app proposed it or a person typed it. A detected rule is
  -- only ever a suggestion until someone confirms it, which is what keeps a
  -- guess from raising an alarm.
  source         text not null default 'detected',

  confirmed_by   uuid references auth.users(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  constraint recurring_rules_cadence_check
    check (cadence in ('weekly', 'fortnightly', 'monthly', 'quarterly', 'yearly')),
  constraint recurring_rules_status_check
    check (status in ('active', 'dismissed', 'ended')),
  constraint recurring_rules_source_check
    check (source in ('detected', 'manual')),
  constraint recurring_rules_anchor_day_check
    check (anchor_day is null or (anchor_day >= 1 and anchor_day <= 31)),
  constraint recurring_rules_amount_positive
    check (expected_amount > 0),
  constraint recurring_rules_previous_positive
    check (previous_amount is null or previous_amount > 0),
  constraint recurring_rules_tolerance_range
    check (tolerance_pct >= 0 and tolerance_pct <= 50),
  constraint recurring_rules_merchant_not_blank
    check (length(btrim(merchant_norm)) > 0),
  constraint recurring_rules_label_not_blank
    check (length(btrim(label)) > 0),
  -- A month-based cadence needs a billing day; a weekly one does not have
  -- one to give. Without this a monthly rule could exist with nothing to
  -- anchor its expectations to, and every forecast from it would be a guess.
  constraint recurring_rules_anchor_required
    check (cadence in ('weekly', 'fortnightly') or anchor_day is not null)
);

-- One rule per merchant+currency+account. The coalesce is load-bearing: a
-- plain unique index treats NULLs as distinct, so a household could end up
-- with two rules for the same account-less merchant, each raising its own
-- alarm for the same charge.
create unique index if not exists recurring_rules_group_unique
  on public.recurring_rules (
    household_id, merchant_norm, currency,
    coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create index if not exists recurring_rules_household_status_idx
  on public.recurring_rules (household_id, status);

alter table public.recurring_rules enable row level security;

do $$
declare v text;
begin
  foreach v in array array['select', 'insert', 'update', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname = 'public' and tablename = 'recurring_rules'
                      and policyname = 'recurring: ' || v || ' own household') then
      if v = 'insert' then
        execute 'create policy "recurring: insert own household" on public.recurring_rules
                   for insert to authenticated
                   with check (household_id = public.my_household())';
      elsif v = 'update' then
        execute 'create policy "recurring: update own household" on public.recurring_rules
                   for update to authenticated
                   using (household_id = public.my_household())
                   with check (household_id = public.my_household())';
      else
        execute format('create policy %I on public.recurring_rules for %s to authenticated
                          using (household_id = public.my_household())',
                       'recurring: ' || v || ' own household', v);
      end if;
    end if;
  end loop;
end
$$;

revoke all on public.recurring_rules from anon;
grant select, insert, update, delete on public.recurring_rules to authenticated;

drop trigger if exists recurring_rules_touch on public.recurring_rules;
create trigger recurring_rules_touch
  before update on public.recurring_rules
  for each row execute function public.touch_updated_at();

-- A rule may only name an account in its own household, and a card on that
-- account. The same defect a foreign key cannot express as
-- transaction_events.expense_id, and the same remedy.
create or replace function public.check_recurring_rule_scope()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.account_id is not null
     and not exists (select 1 from public.accounts a
                      where a.id = new.account_id
                        and a.household_id = new.household_id) then
    raise exception 'recurring rule % names account % outside household %',
      new.id, new.account_id, new.household_id;
  end if;
  if new.card_id is not null then
    if new.account_id is null then
      raise exception 'recurring rule % names card % but no account', new.id, new.card_id;
    end if;
    if not exists (select 1 from public.account_cards c
                    where c.id = new.card_id and c.account_id = new.account_id) then
      raise exception 'recurring rule % names card % which is not on account %',
        new.id, new.card_id, new.account_id;
    end if;
  end if;
  return new;
end
$$;

drop trigger if exists recurring_rules_scope_check on public.recurring_rules;
create trigger recurring_rules_scope_check
  before insert or update on public.recurring_rules
  for each row execute function public.check_recurring_rule_scope();

comment on table public.recurring_rules is
  'Confirmed and dismissed recurring-payment rules. Holds no expected '
  'payments: a forecast is derived in recurrence.js at read time and never '
  'written, so a subscription cannot be counted twice. Nothing in this '
  'table''s migration writes to public.expenses.';

comment on column public.recurring_rules.status is
  'active = confirmed by a person, the only state that expects a future '
  'charge or can go missing. dismissed = kept so it is never suggested '
  'again. ended = it stopped.';
