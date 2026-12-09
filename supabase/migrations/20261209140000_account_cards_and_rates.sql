-- OurSpending — Phase 1 part 2: cards, and rates that follow the registry.
--
-- SAFETY: two new tables, two new columns on `currencies`, and one column
-- dropped from `accounts` that shipped hours ago and has never held a value.
-- No existing row is deleted or re-dated; no financial column is touched.
--
-- ============================================================
--  WHY `account_cards` EXISTS AFTER ALL
-- ============================================================
-- 20261209120000 deliberately collapsed the roadmap's two tables into one,
-- on the grounds that a household with five accounts does not need a child
-- table to map Apple Pay names. Two requirements overrule that:
--
--   "Support multiple cards associated with the same underlying account."
--   "Distinguish between payment methods belonging to Willem, Steffie or
--    shared household accounts."
--
-- One ABN AMRO current account with Willem's debit card and Steffie's debit
-- card on it is two instruments drawing on one pool of money, each owned by
-- a different person. An array of Wallet names cannot express that: it has
-- nowhere to put the owner, the last4 or a card that is cancelled while the
-- account lives on.
--
-- So `accounts` stays the pool of money and `account_cards` holds the
-- instruments. `accounts.wallet_card_names` is dropped: keeping it would
-- leave two places to look up an Apple Pay name, which is exactly the
-- ambiguity Phase 4 must not have. Dropping it is free -- the column is
-- hours old and no UI ever wrote to it.

-- ============================================================
--  1. Cards
-- ============================================================
-- owner_user_id NULL means the card is shared, the same convention
-- accounts uses. A card's owner may differ from its account's: a shared
-- household account can carry one card per person, which is the case the
-- requirement above describes.
create table if not exists public.account_cards (
  id                uuid primary key default gen_random_uuid(),
  account_id        uuid not null references public.accounts(id) on delete cascade,
  label             text not null,
  owner_user_id     uuid references auth.users(id) on delete set null,
  kind              text not null default 'debit',
  -- Last four digits only, for telling two cards apart in a list. Never a
  -- full PAN: the app has no use for one and storing one would drag this
  -- project into territory it should stay out of.
  last4             text,
  -- The name Apple Pay reports for this card, lowercased on write so Phase 4
  -- can match without worrying about how the Shortcut capitalises it.
  wallet_card_name  text,
  active            boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint account_cards_kind_check check (kind in ('debit', 'credit', 'virtual')),
  constraint account_cards_last4_check check (last4 is null or last4 ~ '^[0-9]{4}$'),
  constraint account_cards_label_unique unique (account_id, label)
);

create index if not exists account_cards_account_idx on public.account_cards (account_id);
-- Phase 4 looks a card up by the Wallet name alone, so the name must be
-- unique across the whole project: two accounts claiming the same Apple Pay
-- card would make the mapping ambiguous.
create unique index if not exists account_cards_wallet_name_unique
  on public.account_cards (lower(wallet_card_name))
  where wallet_card_name is not null and wallet_card_name <> '';

alter table public.account_cards enable row level security;
grant select, insert, update, delete on public.account_cards to authenticated;
grant all on public.account_cards to service_role;

-- Scoped through the parent account's household: a card has no household of
-- its own, so the policy follows the account rather than duplicating the
-- column and risking the two disagreeing.
do $$
declare v text;
begin
  foreach v in array array['select', 'insert', 'update', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname='public' and tablename='account_cards'
                      and policyname = 'cards: ' || v || ' own household') then
      if v = 'insert' then
        execute 'create policy "cards: insert own household" on public.account_cards
                   for insert to authenticated with check (exists (
                     select 1 from public.accounts a
                      where a.id = account_id and a.household_id = public.my_household()))';
      elsif v = 'update' then
        execute 'create policy "cards: update own household" on public.account_cards
                   for update to authenticated
                   using (exists (select 1 from public.accounts a
                                   where a.id = account_id and a.household_id = public.my_household()))
                   with check (exists (select 1 from public.accounts a
                                        where a.id = account_id and a.household_id = public.my_household()))';
      else
        execute format('create policy %I on public.account_cards for %s to authenticated
                          using (exists (select 1 from public.accounts a
                                          where a.id = account_id
                                            and a.household_id = public.my_household()))',
                       'cards: ' || v || ' own household', v);
      end if;
    end if;
  end loop;
end
$$;

drop trigger if exists account_cards_touch on public.account_cards;
create trigger account_cards_touch
  before update on public.account_cards
  for each row execute function public.touch_updated_at();

-- Now that cards own the Wallet mapping, the array on accounts would be a
-- second place to look. It shipped in 20261209120000, has never been written
-- to by any UI, and nothing reads it.
alter table public.accounts drop column if exists wallet_card_names;

-- ============================================================
--  2. Rates follow the registry
-- ============================================================
-- households.usd_per_eur and cop_per_eur are two fixed columns, so "adding a
-- currency is one INSERT" was only true of the CHECK constraints -- a KES
-- expense would still have had nowhere to get its rate from. This finishes
-- the job: one row per household per currency.
--
-- EUR is stored explicitly at 1.0 rather than special-cased in code, so the
-- lookup has no branch and no currency is privileged.
create table if not exists public.household_rates (
  household_id  uuid not null references public.households(id) on delete cascade,
  currency      text not null references public.currencies(code),
  per_eur       numeric not null,
  updated_at    timestamptz not null default now(),
  constraint household_rates_pkey primary key (household_id, currency),
  constraint household_rates_positive check (per_eur > 0)
);

alter table public.household_rates enable row level security;
grant select, insert, update, delete on public.household_rates to authenticated;
grant all on public.household_rates to service_role;

do $$
declare v text;
begin
  foreach v in array array['select', 'insert', 'update', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname='public' and tablename='household_rates'
                      and policyname = 'rates: ' || v || ' own household') then
      if v = 'insert' then
        execute 'create policy "rates: insert own household" on public.household_rates
                   for insert to authenticated with check (household_id = public.my_household())';
      elsif v = 'update' then
        execute 'create policy "rates: update own household" on public.household_rates
                   for update to authenticated
                   using (household_id = public.my_household())
                   with check (household_id = public.my_household())';
      else
        execute format('create policy %I on public.household_rates for %s to authenticated
                          using (household_id = public.my_household())',
                       'rates: ' || v || ' own household', v);
      end if;
    end if;
  end loop;
end
$$;

-- Backfill from the columns the app has been using. Idempotent.
insert into public.household_rates (household_id, currency, per_eur, updated_at)
select h.id, 'EUR', 1, coalesce(h.rates_updated_at, now()) from public.households h
union all
select h.id, 'USD', h.usd_per_eur, coalesce(h.rates_updated_at, now())
  from public.households h where h.usd_per_eur > 0
union all
select h.id, 'COP', h.cop_per_eur, coalesce(h.rates_updated_at, now())
  from public.households h where h.cop_per_eur > 0
on conflict (household_id, currency) do nothing;

-- households.usd_per_eur / cop_per_eur are deliberately NOT dropped. The
-- deployed frontend still reads them, and dropping a column the running app
-- selects would break it between the migration and the function/asset
-- deploy. Once the UI in this change has shipped and been seen working, they
-- are dead weight and can be dropped in a later migration.

-- ============================================================
--  3. The registry gains what the frontend still hard-codes
-- ============================================================
-- app.js has a SYMBOL map and a fmt() that branches on 'COP'. Both become
-- lookups once the symbol and decimal count live here.
alter table public.currencies
  add column if not exists symbol text,
  add column if not exists sort_order smallint not null default 100;

update public.currencies set symbol = '€',   sort_order = 10 where code = 'EUR' and symbol is null;
update public.currencies set symbol = '$',   sort_order = 20 where code = 'USD' and symbol is null;
update public.currencies set symbol = 'COP', sort_order = 30 where code = 'COP' and symbol is null;

-- ============================================================
--  4. Realtime
-- ============================================================
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    return;
  end if;
  foreach t in array array['account_cards', 'household_rates'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end
$$;

comment on table public.account_cards is
  'The instruments that draw on an account. One shared current account can '
  'carry one card per person, each with its own owner, last4 and Apple Pay '
  'name. wallet_card_name is unique project-wide so Phase 4 can map a Wallet '
  'event to exactly one card.';
comment on table public.household_rates is
  'One rate per household per currency, replacing the fixed usd_per_eur and '
  'cop_per_eur columns. Adding a currency is now genuinely one row in '
  'currencies plus one here -- no schema change anywhere.';
