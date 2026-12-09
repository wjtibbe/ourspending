-- OurSpending — Phase 4: Apple Pay via iPhone Shortcuts.
--
-- An iPhone automation ("When I tap to pay with Apple Pay") posts the payment
-- to a webhook as it happens. That is the earliest any source can know about
-- a purchase — before the bank emails and long before a statement — which
-- makes it useful, and also the least reliable, because the device saw a tap
-- and not a settlement. It therefore enters the reconciliation engine at
-- `observed`, the bottom of the confidence ladder, and a later Wise email or
-- statement line upgrades the same expense rather than creating a second.
--
-- WHAT THIS GIVES EACH PERSON
--
-- One token each, revocable independently. Willem revoking his must not
-- disturb Steffie's, which is why the token lives on a per-user row rather
-- than on the household.
--
-- THE TOKEN IS A BEARER CREDENTIAL. It is the only thing standing between a
-- stranger and the ability to write expenses into this household, so:
--
--   * it is 32 bytes from pgcrypto's CSPRNG, not a uuid;
--   * only its SHA-256 digest is stored, so a database leak does not hand
--     anyone a working credential — the same reasoning as a password;
--   * it is returned exactly once, by the function that mints it;
--   * it is matched in constant time at the edge, and a revoked or disabled
--     token is refused before anything is parsed.
--
-- ROLLBACK
--   drop table if exists public.apple_pay_connections;
--   drop function if exists public.issue_apple_pay_token(boolean);
--   drop function if exists public.set_apple_pay_enabled(boolean);
--   drop function if exists public.apple_pay_status();

-- ============================================================
--  1. Per-person connections
-- ============================================================
create table if not exists public.apple_pay_connections (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,

  -- SHA-256 of the token, hex. Never the token itself.
  token_sha256  text not null,
  -- The first few characters, so a person can tell two devices apart in the
  -- UI without the stored value being usable as a credential.
  token_hint    text not null,

  -- A disabled connection keeps its history but stops accepting posts,
  -- without the person having to issue a new token afterwards.
  enabled       boolean not null default true,

  device_label  text,
  last_event_at timestamptz,
  last_error    text,
  -- Counts since the last successful event, for the health indicator. A
  -- device that was set up wrong fails every time, and a count that only
  -- ever goes up is how that becomes visible.
  failure_count integer not null default 0,

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint apple_pay_token_sha_len check (length(token_sha256) = 64),
  constraint apple_pay_token_sha_unique unique (token_sha256),
  -- One connection per person. Re-issuing replaces the token in place, so a
  -- lost phone cannot leave a second working credential behind.
  constraint apple_pay_user_unique unique (user_id)
);

create index if not exists apple_pay_connections_user_idx
  on public.apple_pay_connections (user_id);

alter table public.apple_pay_connections enable row level security;

-- A person sees and manages ONLY their own connection, not their partner's.
-- The household shares a ledger; it does not share credentials.
do $$
declare v text;
begin
  foreach v in array array['select', 'update', 'delete'] loop
    if not exists (select 1 from pg_policies
                    where schemaname = 'public' and tablename = 'apple_pay_connections'
                      and policyname = 'applepay: ' || v || ' own') then
      execute format('create policy %I on public.apple_pay_connections for %s
                        to authenticated using (user_id = auth.uid())',
                     'applepay: ' || v || ' own', v);
    end if;
  end loop;
end
$$;

-- No INSERT policy at all: a row is only ever created by the SECURITY
-- DEFINER function below, which is what guarantees the token is
-- server-generated and never chosen by a client.
revoke all on public.apple_pay_connections from anon;
grant select, update, delete on public.apple_pay_connections to authenticated;

drop trigger if exists apple_pay_connections_touch on public.apple_pay_connections;
create trigger apple_pay_connections_touch
  before update on public.apple_pay_connections
  for each row execute function public.touch_updated_at();

comment on table public.apple_pay_connections is
  'One Apple Pay webhook credential per person, revocable independently. '
  'Only the SHA-256 of the token is stored: a leak of this table must not '
  'hand anyone a working credential.';

-- ============================================================
--  2. Issuing, revoking, and looking at the state
-- ============================================================
-- Returns the token ONCE. There is no way to read it back, by design: if it
-- is lost, a new one is issued and the old one stops working that instant.
create or replace function public.issue_apple_pay_token(p_rotate boolean default false)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_token text;
  v_exists boolean;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;

  select true into v_exists from apple_pay_connections where user_id = v_uid;
  if v_exists and not p_rotate then
    -- Already set up. The token cannot be shown again, so say so rather
    -- than silently issuing a second one that would also work.
    raise exception 'already_issued';
  end if;

  -- 32 bytes, hex. gen_random_bytes is pgcrypto-only and must be schema
  -- qualified on this deliberately narrow search_path.
  v_token := encode(extensions.gen_random_bytes(32), 'hex');

  insert into apple_pay_connections (user_id, token_sha256, token_hint, enabled,
                                     last_error, failure_count)
  values (v_uid, encode(extensions.digest(v_token, 'sha256'), 'hex'),
          left(v_token, 6), true, null, 0)
  on conflict (user_id) do update
    set token_sha256 = excluded.token_sha256,
        token_hint   = excluded.token_hint,
        enabled      = true,
        last_error   = null,
        failure_count = 0,
        updated_at   = now();

  return v_token;
end;
$$;

revoke all on function public.issue_apple_pay_token(boolean) from public, anon;
grant execute on function public.issue_apple_pay_token(boolean) to authenticated;

create or replace function public.set_apple_pay_enabled(p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  update apple_pay_connections
     set enabled = p_enabled, updated_at = now()
   where user_id = v_uid;
  return p_enabled;
end;
$$;

revoke all on function public.set_apple_pay_enabled(boolean) from public, anon;
grant execute on function public.set_apple_pay_enabled(boolean) to authenticated;

comment on function public.issue_apple_pay_token(boolean) is
  'Mints a 32-byte token and returns it ONCE. Only its digest is stored, so '
  'there is no way to show it again; a lost token is replaced, which revokes '
  'the old one in the same statement.';

-- ============================================================
--  3. Apple Pay needs `direction` in the review queue
-- ============================================================
-- An event held for review may be money in or money out, and the sign of a
-- row created from it depends on which. The view did not carry it, so the
-- app had to assume -- which for a refund would have been a sign error.
-- Dropped and recreated rather than replaced: `create or replace view`
-- cannot insert a column in the middle, only append. Dropping is safe here
-- because the view holds no data and nothing depends on it but the app's
-- `select *`, and it is recreated in the same statement block.
drop view if exists public.transaction_review_queue;
create view public.transaction_review_queue
with (security_invoker = true)
as
  select e.id, e.household_id, e.source, e.confidence, e.kind, e.direction,
         e.amount_value, e.amount_currency, e.merchant_raw, e.occurred_at,
         e.account_id, e.card_id, e.review_reason, e.suggested_expense_id,
         e.created_at
    from public.transaction_events e
   where e.needs_review
     and e.reviewed_at is null;

revoke all on public.transaction_review_queue from anon;
grant select on public.transaction_review_queue to authenticated;

-- ============================================================
--  4. One more reason an event can be held
-- ============================================================
-- A transfer naming a recipient the household has no account for. Calling it
-- a transfer hides real money leaving; calling it spending counts a move
-- between your own accounts as consumption. Only a person knows which.
alter table public.transaction_events
  drop constraint if exists transaction_events_review_reason_check;
alter table public.transaction_events
  add constraint transaction_events_review_reason_check
  check (review_reason is null or review_reason in
         ('fuzzy_candidate', 'ambiguous_candidates', 'unknown_account',
          'unsupported_currency', 'missing_amount', 'reversal_target_not_found',
          'transfer_destination_unknown', 'stale_observed'));

-- ============================================================
--  5. Apple Pay health, for the setup screen
-- ============================================================
create or replace view public.apple_pay_health
with (security_invoker = true)
as
  select c.user_id,
         c.token_hint,
         c.enabled,
         c.device_label,
         c.last_event_at,
         c.last_error,
         c.failure_count,
         c.created_at,
         -- What the setup screen shows. "never" is the state that matters
         -- most: a token that has never been used is a Shortcut that was
         -- never finished, and it looks identical to a healthy one unless
         -- it is named.
         case
           when not c.enabled                          then 'disabled'
           when c.last_event_at is null                then 'never_used'
           when c.failure_count > 0                    then 'failing'
           when c.last_event_at < now() - interval '30 days' then 'quiet'
           else 'healthy'
         end as state,
         (select count(*) from public.transaction_events e
           where e.source = 'apple_pay'
             and e.household_id = p.household_id)      as events_total,
         (select count(*) from public.transaction_events e
           where e.source = 'apple_pay'
             and e.household_id = p.household_id
             and e.needs_review and e.reviewed_at is null) as events_in_review
    from public.apple_pay_connections c
    join public.profiles p on p.id = c.user_id
   where c.user_id = auth.uid();

revoke all on public.apple_pay_health from anon;
grant select on public.apple_pay_health to authenticated;

comment on view public.apple_pay_health is
  'The state of this person''s Apple Pay connection, for the setup screen. '
  'security_invoker plus a user_id = auth.uid() filter: a person sees their '
  'own credential''s health and never their partner''s.';
