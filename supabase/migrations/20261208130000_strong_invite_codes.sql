-- OurSpending — cryptographically strong household invite codes.
--
-- SAFETY: additive. Adds one function, replaces one column default, and
-- redefines create_household(). No table, column, policy, grant or row is
-- dropped, and NO EXISTING INVITE CODE IS CHANGED -- rotation is a separate,
-- explicitly approved step (supabase/rotate_invite_codes.sql).
--
-- ============================================================
--  THE DEFECT
-- ============================================================
-- households.invite_code carried
--
--     DEFAULT substr(md5((random())::text), 1, 8)
--
-- Eight hex characters: 32 bits, from random(), which is a linear congruential
-- generator seeded per session -- not a cryptographic source. 2^32 is a
-- feasible online search, and join_household() has no rate limit.
--
-- create_household() was written to replace that with a strong value:
--
--     update households set invite_code = encode(gen_random_bytes(6), 'hex')
--      where id = v_id and (invite_code is null or btrim(invite_code) = '');
--
-- but the column is NOT NULL WITH a default, so by the time that UPDATE runs
-- invite_code is already populated and the WHERE never matches. The strong
-- value was never written. The comment above it -- "Works whether or not the
-- column has a default" -- is exactly backwards.
--
-- Consequence: the invite code is the only thing between a stranger and a
-- household's complete financial history, and it was 32 guessable bits.
--
-- This also hid a second defect: because gen_random_bytes was never reached,
-- the fact that it could not resolve under create_household()'s search_path
-- (fixed in 20261208120000) never raised an error in production.
--
-- ============================================================
--  THE FIX, IN TWO INDEPENDENT LAYERS
-- ============================================================
-- Layer 1 -- the column default is now strong, so ANY path that inserts a
--            household without naming invite_code still gets a good code.
-- Layer 2 -- create_household() names it explicitly, so it does not depend on
--            the default being correct.
--
-- Both call the same generator. Deliberately NOT done: removing the default.
-- create_household() inserts the row before it could compute a code, so a
-- NOT NULL column with no default would make that insert fail.

-- ------------------------------------------------------------------
-- 1. The generator
-- ------------------------------------------------------------------
-- 16 bytes = 128 bits, hex-encoded to 32 characters.
--
-- Hex rather than base64: join_household() compares with
-- lower(btrim(invite_code)) = lower(btrim(p_code)), so the alphabet must
-- survive a case fold. Hex does; base64 does not. 32 characters is long to
-- type, but an invite code is pasted once in the life of a household.
--
-- search_path includes `extensions` because gen_random_bytes is pgcrypto-only
-- and Supabase installs pgcrypto there -- the same trap 20261208120000 fixed.
-- Widening rather than writing extensions.gen_random_bytes keeps this correct
-- whether pgcrypto lives in extensions or in public.
--
-- The loop makes uniqueness a property of the generator rather than a
-- collision the UNIQUE constraint turns into a failed signup. At 128 bits a
-- collision is not a real expectation; the loop costs nothing and means
-- "invite codes are unique" is true by construction. It is bounded so a
-- pathological state cannot spin forever.
create or replace function public.generate_invite_code()
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text;
  v_tries integer := 0;
begin
  loop
    v_code := encode(gen_random_bytes(16), 'hex');
    exit when not exists (
      select 1 from households where lower(invite_code) = lower(v_code)
    );
    v_tries := v_tries + 1;
    if v_tries >= 10 then
      raise exception 'invite_code_generation_failed';
    end if;
  end loop;
  return v_code;
end;
$$;

comment on function public.generate_invite_code() is
  'Returns a unique 128-bit household invite code as 32 lowercase hex '
  'characters, from pgcrypto''s CSPRNG. Hex so the case-insensitive compare '
  'in join_household() is safe.';

-- Not callable from the browser: a client has no reason to mint a code, and
-- exposing a generator invites probing for collisions.
revoke all on function public.generate_invite_code() from public, anon, authenticated;
grant execute on function public.generate_invite_code() to service_role;

-- ------------------------------------------------------------------
-- 2. Layer 1 — the column default
-- ------------------------------------------------------------------
-- Existing rows are untouched: a default applies only to new inserts. The
-- household that already exists keeps its weak code until it is rotated.
alter table public.households
  alter column invite_code set default public.generate_invite_code();

-- ------------------------------------------------------------------
-- 3. Layer 2 — create_household() names the code explicitly
-- ------------------------------------------------------------------
-- Body is 20261208120000's, with the dead UPDATE replaced by passing the code
-- in the INSERT. Keeping both layers means neither a wrong default nor a
-- future edit to this function can silently reintroduce a weak code.
create or replace function public.create_household(p_name text)
returns uuid
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_id uuid;
  v_current uuid;
begin
  if auth.uid() is null then raise exception 'not_authenticated'; end if;

  select household_id into v_current from profiles where id = auth.uid();
  if v_current is not null then raise exception 'already_in_household'; end if;

  insert into households (name, invite_code)
  values (coalesce(nullif(btrim(p_name), ''), 'Our household'),
          public.generate_invite_code())
  returning id into v_id;

  -- Open the guarded path for this transaction only.
  perform set_config('app.household_assign', 'on', true);
  update profiles set household_id = v_id, slot = 0 where id = auth.uid();
  perform set_config('app.household_assign', 'off', true);

  return v_id;
end;
$$;

revoke all on function public.create_household(text) from public, anon;
grant execute on function public.create_household(text) to authenticated;

comment on function public.create_household(text) is
  'Creates a household with a 128-bit invite code and places the caller in '
  'slot 0. The code is passed explicitly rather than left to the column '
  'default, so this function does not depend on the default being correct.';

-- ============================================================
--  JOIN PATH: WHY NO RATE LIMITER IS ADDED
-- ============================================================
-- join_household() is left unchanged, deliberately. Reviewed against the four
-- things that could go wrong:
--
-- 1. BRUTE FORCE. This was the real exposure and it is what the 128 bits
--    fix. Searching 2^32 online is practical; 2^128 is not. A rate limiter
--    would be the right answer to a short code and is the wrong answer to a
--    long one -- it adds state, a failure mode and a support burden to defend
--    something already out of reach.
--
-- 2. ENUMERATION VIA SELECT. Closed already, and not by this file. The
--    "households: read own" policy restricts SELECT to id = my_household(),
--    and my_household() is NULL for a user in no household, so `id = NULL`
--    matches nothing. A user cannot read any household they are not in, so
--    cannot read its invite code.
--
-- 3. THE household_full ORACLE. join_household() raises 'household_full'
--    rather than 'invalid_code' when a code is valid but both slots are
--    taken, so a correct guess is distinguishable from a wrong one even when
--    the join fails. Left as is: it is honest feedback a legitimate user
--    needs, and at 128 bits there is no guess to confirm.
--
-- 4. THE 4-CHARACTER MINIMUM. `length(btrim(p_code)) < 4` is an input sanity
--    check, not a security control, and raising it would reject the existing
--    8-character code before it is rotated. Left alone.
--
-- What this file does NOT fix: the household that exists today still has its
-- 32-bit code. Rotating it changes a live value someone may be about to use,
-- so it is a separate, explicitly approved step. See
-- supabase/rotate_invite_codes.sql.
