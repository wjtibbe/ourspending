-- OurSpending — rotate household invite codes onto the strong generator.
--
-- ****************************************************************
--  NOT A MIGRATION. NOT RUN BY CI. DO NOT RUN WITHOUT APPROVAL.
--  Defaults to ROLLBACK: running it as-is changes nothing.
-- ****************************************************************
--
-- WHY THIS IS NEEDED
-- 20261208130000_strong_invite_codes.sql makes every NEW household get a
-- 128-bit code. It deliberately does not touch existing rows, because a
-- default applies only to new inserts. Any household created before that
-- migration still carries an 8-character, 32-bit code from random() -- a
-- feasible online search against join_household(), which has no rate limit.
--
-- WHAT ROTATING COSTS
-- An invite code is a bearer credential. Rotating it immediately invalidates
-- the old one. If someone has been given the old code and has not joined yet,
-- their code stops working and they need the new one. That is the whole risk,
-- and it is why this is a separate step rather than part of the migration.
--
-- Rotation does NOT affect anyone already in a household: membership lives in
-- profiles.household_id, not in the code.
--
-- ============================================================
--  STEP 1 — INSPECT (read-only, safe to run any time)
-- ============================================================
-- Run this on its own first. It changes nothing and prints no code values.

select
  h.id,
  h.name,
  length(h.invite_code)                           as code_length,
  length(h.invite_code) >= 32                     as already_strong,
  (select count(*) from profiles p
    where p.household_id = h.id)                  as members,
  (select count(*) from profiles p
    where p.household_id = h.id) >= 2             as both_slots_taken
from households h
order by h.created_at;

-- Read it like this:
--
--   already_strong = true   -> nothing to do for that row.
--   code_length = 8         -> the weak default; this is what rotation fixes.
--   both_slots_taken = true -> nobody can join anyway, so rotating costs
--                              nothing at all: there is no outstanding invite
--                              that could still be used. Rotate freely.
--   both_slots_taken = false-> a slot is open. Make sure whoever you gave the
--                              old code to either has already joined or is
--                              ready to receive the new one.
--
-- If every row is already_strong, stop: there is nothing to rotate.

-- ============================================================
--  STEP 2 — ROTATE (defaults to ROLLBACK)
-- ============================================================
-- Only after STEP 1 looks right. Read the whole block before running it.
--
-- To rotate EVERY weak code, run as-is and read the output; it rolls back.
-- To apply, change the last line from ROLLBACK to COMMIT and run again.
--
-- To rotate ONE household instead, uncomment the `and h.id = '...'` line and
-- paste the id from STEP 1.

begin;

update households h
   set invite_code = public.generate_invite_code()
 where length(h.invite_code) < 32
   -- and h.id = '00000000-0000-0000-0000-000000000000'
;

-- Proof of what changed, including the NEW CODES so you can share them.
-- This is the one place a code value is printed on purpose: you cannot pass
-- on an invite you cannot see. Treat the output like a password -- do not
-- paste it into a chat, an issue or a commit.
select
  h.id,
  h.name,
  h.invite_code                as new_code,
  length(h.invite_code)        as code_length
from households h
order by h.created_at;

-- Sanity checks. All three must hold before you consider committing.
select
  count(*)                                              as households,
  count(*) filter (where length(invite_code) >= 32)     as strong,
  count(distinct lower(invite_code))                    as distinct_codes,
  count(*) filter (where invite_code is null
                      or btrim(invite_code) = '')       as empty_codes
from households;
--   strong          must equal households
--   distinct_codes  must equal households  (uniqueness held)
--   empty_codes     must be 0              (NOT NULL never violated)

-- Change to COMMIT only when the three checks above are right.
ROLLBACK;

-- ============================================================
--  AFTERWARDS
-- ============================================================
-- * Give the new code to anyone who still needs to join. The app shows it in
--   Settings, so they do not need it from this output.
-- * Nobody already in the household has to do anything.
-- * To undo: there is no undo. The old code is gone. That is the point --
--   but it means if you rotate while someone is mid-signup, they will need
--   the new code from you.
