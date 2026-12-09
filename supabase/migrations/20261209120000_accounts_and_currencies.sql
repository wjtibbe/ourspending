-- OurSpending — Phase 1: accounts, payment methods and a currency registry.
--
-- Gives the app the account dimension it has never had, so Phase 2 can tell
-- "the same purchase seen twice" from "two purchases", and so a credit-card
-- settlement can be recognised as a transfer rather than counted as spend.
--
-- SAFETY: two new tables and two new nullable columns. No existing column is
-- dropped or retyped and no existing row is deleted or re-dated. The ONE
-- non-additive step is swapping two hard-coded currency CHECK constraints for
-- foreign keys to the new registry; it is called out in section 5 with its
-- rollback, and it only ever widens what is allowed.
--
-- ============================================================
--  A DELIBERATE SIMPLIFICATION OF THE ROADMAP
-- ============================================================
-- ROADMAP.md Phase 1 proposed TWO tables, financial_accounts and
-- payment_methods. This builds ONE, `accounts`, with a `wallet_card_names`
-- array in place of the second table.
--
-- Why: the household has four or five accounts in total. A second table buys
-- a join, a second Settings screen and a second set of RLS policies, and the
-- only things it was for are (a) matching an Apple Pay Wallet card name to an
-- account and (b) letting one account carry several cards. A text[] does both
-- in one column.
--
-- What it gives up: per-card attributes (a card's own limit, its own last4 in
-- reporting, a card that is cancelled while the account lives on). None of
-- those is needed today. If one becomes needed, splitting the array into a
-- child table is a mechanical migration -- far cheaper than carrying an
-- unused table through four more phases.

-- ============================================================
--  1. Currency registry
-- ============================================================
-- Replaces three hard-coded lists (app.js CURRENCIES, import-core.ts
-- SUPPORTED_CURRENCIES, and the CHECK constraints in section 5) with one
-- table, so adding KES later is an INSERT and nothing else.
--
-- `decimals` and `round_up_to` describe how the app already behaves: COP is
-- a zero-decimal currency rounded up to whole pesos, EUR and USD are rounded
-- up to whole cents (app.js ceilCur). They are recorded here so that
-- behaviour stops being an `if` on a hard-coded code.
--
-- `min_per_eur` / `max_per_eur` are the plausibility band the rate fetcher
-- applies before accepting a rate -- app.js currently hard-codes a COP band
-- of 2500..9000. NULL means "no band checked".
create table if not exists public.currencies (
  code          text primary key,
  name          text not null,
  decimals      smallint not null default 2,
  round_up_to   numeric not null default 0.01,
  min_per_eur   numeric,
  max_per_eur   numeric,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  constraint currencies_code_format check (code ~ '^[A-Z]{3}$'),
  constraint currencies_decimals_check check (decimals between 0 and 4)
);

-- Exactly the three the app supports today -- this migration adds no new
-- currency and changes no behaviour. KES is deliberately NOT seeded: there is
-- no KES account yet, and seeding an unused currency would put it in the
-- app's picker for nobody.
insert into public.currencies (code, name, decimals, round_up_to, min_per_eur, max_per_eur)
values ('EUR', 'Euro',              2, 0.01, 1,    1),
       ('USD', 'US dollar',         2, 0.01, 0.5,  3),
       ('COP', 'Colombian peso',    0, 1,    2500, 9000)
on conflict (code) do nothing;

alter table public.currencies enable row level security;
grant select on public.currencies to authenticated, anon;
grant all    on public.currencies to service_role;

-- Readable by everyone signed in: it is a reference list, not household data.
do $$
begin
  if not exists (select 1 from pg_policies
                  where schemaname='public' and tablename='currencies'
                    and policyname='Anyone signed in reads currencies') then
    create policy "Anyone signed in reads currencies" on public.currencies
      for select to authenticated using (true);
  end if;
end
$$;

-- ============================================================
--  2. Accounts
-- ============================================================
-- One row per place money actually leaves from: a bank account, a credit
-- card, an e-wallet, or cash.
--
-- settles_to_account_id is the load-bearing column for Phase 2. A credit card
-- points at the account that pays its bill, so the monthly collection can be
-- recognised as a transfer between two known accounts instead of being
-- guessed at from the amount. Self-reference is forbidden; a NULL means the
-- account settles itself (a current account).
--
-- wallet_card_names holds the names Apple Pay reports for cards that draw on
-- this account, lowercased on write by the app. Phase 4 maps an incoming
-- Wallet event to an account through it. Empty array = no Apple Pay card.
create table if not exists public.accounts (
  id                    uuid primary key default gen_random_uuid(),
  household_id          uuid not null references public.households(id) on delete cascade,
  -- Who holds it. NULL = a shared household account with no single owner.
  owner_user_id         uuid references auth.users(id) on delete set null,
  institution           text not null,
  kind                  text not null,
  label                 text not null,
  currency              text not null references public.currencies(code),
  wallet_card_names     text[] not null default '{}',
  settles_to_account_id uuid references public.accounts(id) on delete set null,
  active                boolean not null default true,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint accounts_kind_check
    check (kind in ('payment', 'credit_card', 'ewallet', 'cash')),
  constraint accounts_no_self_settlement
    check (settles_to_account_id is null or settles_to_account_id <> id),
  constraint accounts_label_unique unique (household_id, label)
);

create index if not exists accounts_household_idx on public.accounts (household_id);

alter table public.accounts enable row level security;
grant select, insert, update, delete on public.accounts to authenticated;
grant all on public.accounts to service_role;

-- Household-scoped, matching the shape multiuser.sql uses for every other
-- household table: my_household() rather than an inline subquery.
do $$
declare
  v text;
begin
  foreach v in array array['select', 'insert', 'update', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname='public' and tablename='accounts'
                      and policyname = 'accounts: ' || v || ' own household') then
      if v = 'insert' then
        execute 'create policy "accounts: insert own household" on public.accounts
                   for insert to authenticated
                   with check (household_id = public.my_household())';
      elsif v = 'update' then
        execute 'create policy "accounts: update own household" on public.accounts
                   for update to authenticated
                   using (household_id = public.my_household())
                   with check (household_id = public.my_household())';
      else
        execute format('create policy %I on public.accounts for %s to authenticated
                          using (household_id = public.my_household())',
                       'accounts: ' || v || ' own household', v);
      end if;
    end if;
  end loop;
end
$$;

drop trigger if exists accounts_touch on public.accounts;
create trigger accounts_touch
  before update on public.accounts
  for each row execute function public.touch_updated_at();

-- A settlement link must stay inside one household: without this, a card in
-- one household could name an account in another and Phase 2 would reconcile
-- across the boundary. A CHECK cannot see another row, so this is a trigger.
create or replace function public.accounts_settlement_same_household()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.settles_to_account_id is not null
     and not exists (
       select 1 from accounts a
        where a.id = new.settles_to_account_id
          and a.household_id = new.household_id) then
    raise exception 'settlement_account_other_household';
  end if;
  return new;
end;
$$;

drop trigger if exists accounts_settlement_guard on public.accounts;
create trigger accounts_settlement_guard
  before insert or update on public.accounts
  for each row execute function public.accounts_settlement_same_household();

-- ============================================================
--  3. Expense columns
-- ============================================================
-- Both nullable: a NULL account_id means "not attributed yet", which is a
-- real state and not an error.
--
-- verification is the confidence ladder Phase 2 reconciles on:
--   settled   a bank/card statement booked it. Authoritative.
--   notified  the institution said it happened (Wise email, Amex alert).
--   observed  a device saw a tap (Apple Pay). May never settle.
--   manual    a person typed it.
alter table public.expenses
  add column if not exists account_id uuid references public.accounts(id) on delete set null,
  add column if not exists verification text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'expenses_verification_check') then
    alter table public.expenses
      add constraint expenses_verification_check
      check (verification is null
             or verification in ('settled', 'notified', 'observed', 'manual'));
  end if;
end
$$;

create index if not exists expenses_account_idx
  on public.expenses (account_id) where account_id is not null;

-- ============================================================
--  4. Backfill
-- ============================================================
-- Driven by data already on the row, never by a guess:
--   source_provider is not null -> that provider's account, verification
--                                  'notified' (an email said so; nothing has
--                                  confirmed settlement)
--   source_provider is null     -> the household's "Unspecified" account,
--                                  verification 'manual'
--
-- Idempotent: it creates only accounts that do not exist and writes only to
-- rows whose account_id is still NULL, so re-running changes nothing.
do $$
declare
  r record;
begin
  -- One account per (household, source_provider) actually present in the data.
  for r in
    select distinct e.household_id, e.source_provider
      from expenses e
     where e.source_provider is not null
  loop
    insert into accounts (household_id, institution, kind, label, currency)
    values (r.household_id,
            split_part(r.source_provider, '_', 1),
            case when split_part(r.source_provider, '_', 1) = 'wise'
                 then 'ewallet' else 'payment' end,
            initcap(replace(r.source_provider, '_', ' ')),
            'EUR')
    on conflict (household_id, label) do nothing;
  end loop;

  -- One "Unspecified" account per household that has any unattributed expense.
  for r in
    select distinct e.household_id from expenses e where e.source_provider is null
  loop
    insert into accounts (household_id, institution, kind, label, currency)
    values (r.household_id, 'unknown', 'payment', 'Unspecified', 'EUR')
    on conflict (household_id, label) do nothing;
  end loop;

  update expenses e
     set account_id = a.id,
         verification = coalesce(e.verification, 'notified')
    from accounts a
   where e.account_id is null
     and e.source_provider is not null
     and a.household_id = e.household_id
     and a.label = initcap(replace(e.source_provider, '_', ' '));

  update expenses e
     set account_id = a.id,
         verification = coalesce(e.verification, 'manual')
    from accounts a
   where e.account_id is null
     and e.source_provider is null
     and a.household_id = e.household_id
     and a.label = 'Unspecified';
end
$$;

-- ============================================================
--  5. Currency registry replaces the hard-coded CHECKs
-- ============================================================
-- THE ONE NON-ADDITIVE STEP IN THIS FILE.
--
-- expenses_currency_check and profiles_preferred_currency_check each hard-code
-- ARRAY['EUR','USD','COP'], so adding a currency meant editing a constraint on
-- a live table. Replacing them with foreign keys to `currencies` makes adding
-- one an INSERT, which is what the Phase 1 acceptance criterion asks for.
--
-- Safe because the registry is seeded with exactly the three values those
-- CHECKs allowed, so every existing row already satisfies the new key. The
-- swap only ever WIDENS what is accepted -- it cannot reject a row the CHECK
-- would have passed.
--
-- ROLLBACK: drop the two foreign keys and re-add the CHECKs:
--   alter table public.expenses drop constraint expenses_currency_fk;
--   alter table public.expenses add constraint expenses_currency_check
--     check (currency = any (array['EUR','USD','COP']));
--   alter table public.profiles drop constraint profiles_preferred_currency_fk;
--   alter table public.profiles add constraint profiles_preferred_currency_check
--     check (preferred_currency = any (array['EUR','USD','COP']));
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'expenses_currency_fk') then
    alter table public.expenses
      add constraint expenses_currency_fk
      foreign key (currency) references public.currencies(code);
  end if;
  alter table public.expenses drop constraint if exists expenses_currency_check;

  if not exists (select 1 from pg_constraint where conname = 'profiles_preferred_currency_fk') then
    alter table public.profiles
      add constraint profiles_preferred_currency_fk
      foreign key (preferred_currency) references public.currencies(code);
  end if;
  alter table public.profiles drop constraint if exists profiles_preferred_currency_check;
end
$$;

-- ============================================================
--  6. Realtime
-- ============================================================
-- accounts joins the tables both phones already see live, so adding an
-- account on one appears on the other without a reload -- the same treatment
-- expenses and budgets get.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.accounts;
    exception when duplicate_object then null;
    end;
  end if;
end
$$;

comment on table public.accounts is
  'Where money actually leaves from. settles_to_account_id lets a credit card '
  'name the account that pays it, so Phase 2 can recognise a settlement as a '
  'transfer rather than spend. wallet_card_names maps Apple Pay card names '
  'onto an account for Phase 4.';
comment on table public.currencies is
  'The single source of truth for supported currencies. Adding one is an '
  'INSERT: expenses.currency and profiles.preferred_currency are foreign keys '
  'to this table, not hard-coded CHECK constraints.';
