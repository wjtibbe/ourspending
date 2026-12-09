-- OurSpending — Phase 2: the central transaction reconciliation engine.
--
-- The separation this introduces, from ROADMAP.md §2.1:
--
--     transaction_events     every raw observation, from every source,
--            │  (many)       never edited after it is written
--            ▼  reconciliation
--     expenses               the household's ledger — unchanged in shape,
--               (one)        still editable in the normal expense screen
--
-- A Wise email, an Apple Pay tap and a statement line describing ONE purchase
-- are three events and one expense. "No duplicates across sources" stops
-- being a rule each importer has to remember and becomes a property of one
-- component, which is the only way it can be tested exhaustively.
--
-- Everything here is additive. `expenses` gains three nullable/defaulted
-- columns and keeps every row, every value and every constraint it had. No
-- importer is rerouted by this migration: the engine runs behind a flag
-- (RECONCILE_ENABLED, default off), so rollback is flipping the flag, never a
-- data migration. See _shared/reconciliation.ts for the matching rules and
-- tests/reconciliation.test.ts for what they guarantee.
--
-- ROLLBACK
--   drop table if exists public.transaction_events;
--   drop trigger if exists expenses_record_manual_edits on public.expenses;
--   drop function if exists public.record_manual_expense_edits();
--   alter table public.expenses
--     drop column if exists is_transfer,
--     drop column if exists counterpart_account_id,
--     drop column if exists manual_overrides;

-- ============================================================
--  1. Vocabulary
-- ============================================================
-- These are deliberately CHECK constraints rather than enums: widening a
-- CHECK is one statement, while adding a value to an enum type cannot be
-- rolled back inside a transaction.

-- What a source observed. The ladder in ROADMAP.md §2.2, lowest to highest:
--
--   manual    a person typed it. No institution has confirmed anything.
--   observed  a device saw a tap (Apple Pay). May never settle, and the
--             Shortcut may not even know the currency.
--   notified  the institution SAID it happened (Wise email, Amex alert).
--             Not a statement: a notified payment can still be reversed.
--   settled   the institution booked it. Authoritative.
--
-- A higher-confidence event upgrades and corrects the expense it matches. A
-- lower-confidence one never downgrades it. The ranking lives in SQL as well
-- as in TypeScript so a hand-written repair cannot invert it by accident.
create or replace function public.confidence_rank(c text)
returns smallint
language sql
immutable
set search_path = ''
as $$
  select case c
    when 'settled'  then 3::smallint
    when 'notified' then 2::smallint
    when 'observed' then 1::smallint
    when 'manual'   then 0::smallint
    else null
  end
$$;

comment on function public.confidence_rank(text) is
  'Ordering of the confidence ladder. Higher wins. NULL for an unknown value '
  'so a comparison against it is never silently true.';

-- ============================================================
--  2. transaction_events
-- ============================================================
create table if not exists public.transaction_events (
  id                 uuid primary key default gen_random_uuid(),
  household_id       uuid not null references public.households(id) on delete cascade,

  -- Where the money moved. Both nullable: a statement line may name an
  -- account we have not set up yet, and most sources cannot name a card.
  account_id         uuid references public.accounts(id) on delete set null,
  card_id            uuid references public.account_cards(id) on delete set null,

  -- WHO told us. Free text rather than a CHECK: Phase 3 and Phase 5 add
  -- sources, and a new importer must not need a migration to be allowed to
  -- speak. The reconciliation policy per source lives in TypeScript, which
  -- is where it can be tested.
  source             text not null,

  -- The source's OWN identifier for this observation -- a Gmail message id,
  -- an Apple Pay event id, a statement line reference. This is source-level
  -- idempotency and is deliberately NOT the cross-source matching key: the
  -- same purchase has three different ids in three sources.
  source_event_id    text,

  confidence         text not null,

  -- What KIND of movement this is. Spend is not the only thing that reaches
  -- an account, and treating a credit-card repayment as spend counts the
  -- same money twice -- once when the card was used and again when the bill
  -- was paid.
  --
  --   purchase        ordinary spend
  --   refund          money coming back for an earlier purchase
  --   cashback        money back that is not tied to one purchase
  --   transfer        between two accounts the household owns
  --   card_repayment  a card's bill, debited from the account that settles it
  --   atm_withdrawal  cash out; leaves the bank but is not yet spent
  --   fee             bank or card charge
  kind               text not null default 'purchase',
  direction          text not null,

  -- ALWAYS what the account actually saw, in the account's own currency,
  -- exactly like expenses.amount_orig. Never recomputed at a later rate:
  -- re-deriving a past amount from today's rate is how a ledger drifts.
  amount_value       numeric not null,
  amount_currency    text not null references public.currencies(code),

  -- The merchant's own amount when a conversion happened. Metadata, never a
  -- matching key.
  merchant_amount    numeric,
  merchant_currency  text references public.currencies(code),

  merchant_raw       text,
  -- Lower-cased, punctuation-stripped form used by fuzzy matching. Written
  -- by the engine so the same normalisation is applied to every source.
  merchant_norm      text,

  occurred_at        timestamptz not null,
  occurred_at_source text,

  -- A reference both sides of a pair would carry (a card authorisation code
  -- that appears in the alert and again on the statement). When two events
  -- share one, they are the same transaction -- the only matching rule that
  -- needs no window and no tolerance.
  external_ref       text,

  -- Last-resort identity within ONE source. Per-source by policy, never
  -- global: two identical purchases in the same minute are a real scenario,
  -- and for a source that supplies its own event id this layer is switched
  -- off rather than widened. ROADMAP.md §2.4.
  fingerprint        text,

  -- The ledger row this observation was reconciled onto. NULL means not
  -- reconciled yet, or held for review.
  expense_id         uuid references public.expenses(id) on delete set null,
  match_method       text,

  -- The review queue. An ambiguous match is NEVER merged automatically: the
  -- event is stored, flagged, and left for a person. suggested_expense_id
  -- records what it might be, so review is one tap rather than a search.
  needs_review       boolean not null default false,
  review_reason      text,
  suggested_expense_id uuid references public.expenses(id) on delete set null,
  reviewed_at        timestamptz,
  reviewed_by        uuid references auth.users(id) on delete set null,

  -- Provenance only. Never read by a matching decision -- if a rule needs a
  -- value, that value gets a column, so the rule stays inspectable in SQL.
  payload            jsonb,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  constraint transaction_events_confidence_check
    check (confidence in ('settled', 'notified', 'observed', 'manual')),
  constraint transaction_events_kind_check
    check (kind in ('purchase', 'refund', 'cashback', 'transfer',
                    'card_repayment', 'atm_withdrawal', 'fee')),
  constraint transaction_events_direction_check
    check (direction in ('out', 'in')),
  constraint transaction_events_match_method_check
    check (match_method is null or match_method in
           ('new', 'external_ref', 'account_amount_window', 'fingerprint',
            'manual_link')),
  constraint transaction_events_review_reason_check
    check (review_reason is null or review_reason in
           ('fuzzy_candidate', 'ambiguous_candidates', 'unknown_account',
            'unsupported_currency', 'missing_amount', 'stale_observed')),
  -- A reviewed event has been looked at by someone. Pairing the two columns
  -- stops "reviewed" being set without a reviewer, which would make the
  -- queue's history unreadable.
  constraint transaction_events_reviewed_pair
    check ((reviewed_at is null) = (reviewed_by is null)),
  -- Source identity. The source's own id must appear once.
  constraint transaction_events_source_not_blank
    check (length(btrim(source)) > 0),
  constraint transaction_events_amount_nonzero
    check (amount_value <> 0)
);

-- SOURCE-LEVEL IDEMPOTENCY, and nothing else.
--
-- Global rather than per household on purpose: a provider's event id is
-- already unique within that provider, so a collision across households
-- would mean the same message was ingested twice, which is exactly what this
-- is for. It is a partial index because most manual events have no id.
create unique index if not exists transaction_events_source_id_unique
  on public.transaction_events (source, source_event_id)
  where source_event_id is not null;

-- CROSS-SOURCE matching keys. Scoped per household: an external_ref is only
-- meaningful inside the household whose account it belongs to.
create index if not exists transaction_events_household_occurred_idx
  on public.transaction_events (household_id, occurred_at desc);
create index if not exists transaction_events_external_ref_idx
  on public.transaction_events (household_id, external_ref)
  where external_ref is not null;
create index if not exists transaction_events_match_window_idx
  on public.transaction_events (household_id, account_id, amount_currency,
                                amount_value, occurred_at);
create index if not exists transaction_events_expense_idx
  on public.transaction_events (expense_id)
  where expense_id is not null;
-- The review queue is read as "everything still waiting", so index exactly
-- that rather than the whole table.
create index if not exists transaction_events_review_idx
  on public.transaction_events (household_id, created_at desc)
  where needs_review and reviewed_at is null;
-- Per-source fingerprints. Unique so the last-resort layer cannot admit the
-- same observation twice within one source, and partial so a source with
-- fingerprinting switched off simply writes NULL and is unaffected.
create unique index if not exists transaction_events_fingerprint_unique
  on public.transaction_events (household_id, source, fingerprint)
  where fingerprint is not null;

alter table public.transaction_events enable row level security;

do $$
declare v text;
begin
  foreach v in array array['select', 'insert', 'update', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname = 'public' and tablename = 'transaction_events'
                      and policyname = 'events: ' || v || ' own household') then
      if v = 'insert' then
        execute 'create policy "events: insert own household" on public.transaction_events
                   for insert to authenticated
                   with check (household_id = public.my_household())';
      elsif v = 'update' then
        execute 'create policy "events: update own household" on public.transaction_events
                   for update to authenticated
                   using (household_id = public.my_household())
                   with check (household_id = public.my_household())';
      else
        execute format('create policy %I on public.transaction_events for %s to authenticated
                          using (household_id = public.my_household())',
                       'events: ' || v || ' own household', v);
      end if;
    end if;
  end loop;
end
$$;

-- anon must never see a transaction. authenticated is filtered by the
-- policies above; service_role bypasses RLS and is what the importer uses.
revoke all on public.transaction_events from anon;
grant select, insert, update, delete on public.transaction_events to authenticated;

drop trigger if exists transaction_events_touch on public.transaction_events;
create trigger transaction_events_touch
  before update on public.transaction_events
  for each row execute function public.touch_updated_at();

-- An event may only point at an expense in its own household. A foreign key
-- cannot express this, and without it reconciliation could link across the
-- household boundary -- the one defect that would leak another household's
-- spending into a total.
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

drop trigger if exists transaction_events_household_guard on public.transaction_events;
create trigger transaction_events_household_guard
  before insert or update on public.transaction_events
  for each row execute function public.check_event_household();

comment on table public.transaction_events is
  'Every raw observation of a money movement, from every source. Append-only '
  'in spirit: an event records what a source said, and is corrected only by '
  'reconciliation metadata (expense_id, match_method, review fields). The '
  'household ledger stays in expenses.';

-- ============================================================
--  3. expenses: transfers and manual corrections
-- ============================================================
alter table public.expenses
  -- Money that moved between the household's own accounts is not spend.
  -- Excluding it is what stops a credit-card bill being counted a second
  -- time, having already been counted when the card was used.
  add column if not exists is_transfer boolean not null default false,
  add column if not exists counterpart_account_id uuid
    references public.accounts(id) on delete set null,
  -- The columns a PERSON has edited on this row. Reconciliation never
  -- overwrites a column named here, so a correction survives every later
  -- statement import. Appended by the trigger below rather than by the app,
  -- so it cannot be forgotten at a call site.
  add column if not exists manual_overrides text[] not null default '{}';

create index if not exists expenses_household_transfer_idx
  on public.expenses (household_id, spent_on desc)
  where not is_transfer;

comment on column public.expenses.is_transfer is
  'True when this row moves money between the household''s own accounts '
  '(a card repayment, an account-to-account transfer). Excluded from spend '
  'totals; still visible, because hiding money that moved is worse than '
  'showing it.';
comment on column public.expenses.manual_overrides is
  'Column names a person has edited. The reconciliation engine refuses to '
  'overwrite any column listed here, which is how a manual correction '
  'survives a later, higher-confidence import.';

-- Records the edit. The engine runs as service_role and is therefore exempt;
-- anything else touching these columns is a person using the app, and that
-- is precisely what must be protected.
--
-- current_user is what distinguishes them: PostgREST issues
-- `set local role = authenticated | anon | service_role` per request, so the
-- role inside this trigger is the one the request authenticated as. A direct
-- psql session as the owner is also treated as a person, which errs the safe
-- way -- a hand-written repair is a manual correction.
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

  -- The columns a person can change in the app. Provenance columns
  -- (source_provider, occurred_at_source, …) are deliberately absent: they
  -- describe where a row came from, not what it means, and an importer must
  -- stay free to correct them.
  foreach col in array array['amount_orig', 'currency', 'amount_eur', 'category',
                             'note', 'kind', 'payer', 'spent_on', 'account_id',
                             'is_transfer', 'counterpart_account_id'] loop
    if to_jsonb(old) -> col is distinct from to_jsonb(new) -> col
       and not (edited @> array[col]) then
      edited := edited || col;
    end if;
  end loop;

  new.manual_overrides := edited;
  return new;
end
$$;

comment on function public.record_manual_expense_edits() is
  'Appends every user-edited column name to expenses.manual_overrides. '
  'service_role (the importer and the reconciliation engine) is exempt, so '
  'only a person''s edit is recorded as one.';

drop trigger if exists expenses_record_manual_edits on public.expenses;
create trigger expenses_record_manual_edits
  before update on public.expenses
  for each row execute function public.record_manual_expense_edits();

-- ============================================================
--  4. Review queue helper
-- ============================================================
-- Reading "what still needs a decision" should not require the client to
-- know the flag/time pairing. A view keeps that rule in one place and
-- inherits the table's RLS.
-- Dropped and recreated rather than replaced. `create or replace view`
-- refuses to drop or reorder a column, so once a LATER migration widens this
-- view, re-running this file fails -- which is what the replay test's second
-- pass does. Dropping first makes this statement idempotent against any
-- future shape. Safe: a view holds no data, and it is recreated immediately.
drop view if exists public.transaction_review_queue;
create view public.transaction_review_queue
with (security_invoker = true)
as
  select e.id, e.household_id, e.source, e.confidence, e.kind,
         e.amount_value, e.amount_currency, e.merchant_raw, e.occurred_at,
         e.account_id, e.review_reason, e.suggested_expense_id, e.created_at
    from public.transaction_events e
   where e.needs_review
     and e.reviewed_at is null;

revoke all on public.transaction_review_queue from anon;
grant select on public.transaction_review_queue to authenticated;

comment on view public.transaction_review_queue is
  'Events reconciliation refused to decide on its own. security_invoker so '
  'the underlying table''s RLS applies to the caller, not to the view owner.';

-- ============================================================
--  5. Realtime
-- ============================================================
do $$
declare t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    return;
  end if;
  foreach t in array array['transaction_events'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end
$$;
