# One-time Supabase setup runbook

Everything in the repository is merged to `main` and deployed by CI/CD. Two
things remain that CI/CD **cannot** do for you, and this is how to finish them.

Run this from a place that has the Supabase CLI authenticated and linked to
project `cleeaaqyhmevacsfjawi` — a Codespace or your own machine. Verify each
step before moving on; nothing here is urgent enough to guess at.

---

## Why these two steps are manual

**The Vault bootstrap** stores the endpoint and the shared cron secret. It
cannot live in a committed migration, because the migration would then contain
the secret in git. `ensure_gmail_hourly_sync()` reads both from Vault at call
time and deliberately no-ops with a NOTICE when they are absent, so an
unconfigured project never blocks an unrelated deploy — the cost is that
somebody has to put them there once.

**The household timezone** is deliberately not hard-coded in a migration. It is
a per-household choice, and it is settable from Settings → Household. The SQL
below is only a fallback if you would rather set it directly.

---

## Step 1 — confirm you are pointed at the right project

```bash
npx supabase migration list
```

Expect project ref `cleeaaqyhmevacsfjawi` and a Local/Remote table. If it says
`LegacyProjectNotLinkedError`, you are not in a linked environment — stop here
and run `npx supabase link --project-ref cleeaaqyhmevacsfjawi` first.

Every migration in `supabase/migrations/` should show as applied on Remote —
the newest is `20261130120000_retention_jobs`. If any are local-only, CI/CD has
not deployed them: check **Actions → Deploy to Supabase (production)**, and
confirm the repository variable `PRODUCTION_DEPLOY_ENABLED` is `true`. Prefer
re-running that workflow over `db push` by hand, so `main` stays the source of
truth.

## Step 1b — verify the base schema against production (one time)

`00000000000000_base_schema.sql` holds `households`, `profiles`, `expenses` and
`budgets`, which were created by hand in the project years before this repo had
migrations and were never committed. Its column list was **reconstructed from
the code that reads and writes those tables**, not from a production dump —
this is the one thing in the repo that has not been checked against reality.

Until it is, the repo cannot be trusted as a rebuild target. Dump production's
public schema and compare:

```bash
pg_dump --schema-only --schema=public \
  "postgresql://postgres:<DB_PASSWORD>@db.cleeaaqyhmevacsfjawi.supabase.co:5432/postgres" \
  > /tmp/prod-schema.sql
```

The connection string is in **Project Settings → Database → Connection string**.
This is read-only; `--schema-only` fetches no rows.

Then compare the four tables against the migration. Mismatches to look for, in
order of importance:

| Look for | Why it matters |
|---|---|
| A column in production that the migration lacks | A rebuilt database would silently lose it |
| A different type or `not null` | An insert that works today could fail on a rebuild |
| A different `on delete` action on `profiles.household_id` | The migration's choice is a documented guess |
| Extra tables not in any migration | Same problem as the base schema, one level down |

Correct the migration to match production, not the other way round. Then
re-run `node tests/migration-replay.test.js` and confirm it still passes.

**Do not apply this migration to production.** It is written to be inert if it
runs — every statement is `if not exists`, it creates no policies and drops
nothing — but the intended path is to mark it applied without running:

```bash
npx supabase migration repair --status applied 00000000000000
```

## Step 2 — see what is already configured

In the SQL editor:

```sql
select jsonb_pretty(public.gmail_cron_health());
```

This is read-only and reports existence only — never a secret value, never the
cron command (which embeds both the endpoint and the secret).

If the function does not exist, the new migrations have not been applied; go
back to step 1.

Read the result:

| field | meaning |
|---|---|
| `cron_extension_installed` / `net_extension_installed` | pg_cron / pg_net present |
| `vault_url_configured` / `vault_secret_configured` | the two Vault entries exist |
| `job_installed` / `job_active` | the `gmail-hourly-sync` job exists and is on |
| `expected_schedule` / `actual_schedule` / `schedule_matches` | drift detection |
| `ready` | all of the above are true |

If `ready` is already `true`, skip to step 6.

## Step 3 — check the EXISTING function secret first

> **Read this before generating anything.**
>
> `SYNC_CRON_SECRET` very likely already exists as an Edge Function secret from
> the original Gmail setup. **Vault being empty does not mean the function
> secret is empty.** Generating a new secret here would rotate a live value:
> the deployed `gmail-sync` would keep comparing against the old one, and every
> scheduled run would return 401 until both sides matched again.

```bash
npx supabase secrets list
```

That prints names and digests, not values.

* **If `SYNC_CRON_SECRET` is listed** — reuse it. You need its plaintext to put
  the same value into Vault. If you do not have it recorded anywhere, treat it
  as a rotation and follow step 4 for BOTH sides.
* **If it is not listed** — generate one, step 4.

## Step 4 — set the secret (only if needed)

Generate locally, without printing it:

```bash
export CRON_SECRET="$(openssl rand -base64 32)"
```

Set it as the Edge Function secret:

```bash
npx supabase secrets set SYNC_CRON_SECRET="$CRON_SECRET"
```

Then store the SAME value in Vault (SQL editor — paste the value into the
statement; do not echo it to a terminal):

```sql
select vault.create_secret(
  '<the same value as SYNC_CRON_SECRET>',
  'gmail_sync_secret',
  'Shared secret gmail-sync compares in constant time');
```

If you rotated an existing secret, redeploy so the function picks it up:

```bash
npx supabase functions deploy gmail-sync
```

## Step 5 — extensions, URL, and install the schedule

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret(
  'https://cleeaaqyhmevacsfjawi.supabase.co/functions/v1/gmail-sync',
  'gmail_sync_url',
  'Gmail sync endpoint for the hourly cron job');

select public.ensure_gmail_hourly_sync();   -- expect: scheduled
```

`ensure_gmail_hourly_sync()` unschedules any existing job of the same name
before scheduling, so running it repeatedly converges on exactly one job. It is
also re-run by every future deploy, which means a drifted schedule self-heals.

## Step 6 — verify

```sql
select jsonb_pretty(public.gmail_cron_health());
```

Expect:

* `ready: true`
* `job_installed: true`, `job_active: true`
* `actual_schedule: "0 * * * *"`, `schedule_matches: true`
* `vault_url_configured: true`, `vault_secret_configured: true`

And exactly one job:

```sql
select jobname, schedule, active from cron.job where jobname = 'gmail-hourly-sync';
```

One row. If you see two, something scheduled outside
`ensure_gmail_hourly_sync()`; remove the stray one with
`select cron.unschedule(<jobid>);` and re-run step 5.

## Step 6b — confirm the retention jobs are installed

`20261130120000_retention_jobs` installs these on apply, so normally there is
nothing to do here — just confirm:

```sql
select jobname, schedule, active
  from cron.job
 where jobname in ('purge-email-raw-content', 'purge-email-import-oauth-states')
 order by jobname;
```

Two rows, both active, at `40 3 * * *` and `20 3 * * *`. If they are missing,
`pg_cron` was absent when the migration ran (step 5 installs it); re-assert
with:

```sql
select public.ensure_retention_jobs();   -- expect: scheduled_2
```

These two jobs are why the seven-day retention on diagnostic message bodies is
an actual guarantee rather than a comment. For months it was only a comment:
both purge functions shipped, neither was ever scheduled. To check the backlog
is draining:

```sql
select count(*) from public.email_import_messages
 where raw_content_expires_at is not null
   and raw_content_expires_at <= now()
   and (raw_text is not null or raw_html is not null);
```

Should reach 0 within a day. To clear it immediately:
`select public.purge_expired_email_raw_content();`

## Step 7 — household timezone

Preferred: **Settings → Household → Household timezone** in the app. The field
suggests the browser's zone when nothing is stored, validates the name, and
never overwrites an existing value without you pressing Save.

To inspect directly (non-sensitive):

```sql
select id, name, timezone from public.households order by created_at;
```

`timezone` NULL means UTC, which files a 23:40 Bogota purchase under the next
day. If exactly one household exists and its timezone is NULL:

```sql
update public.households set timezone = 'America/Bogota' where id = '<id>';
```

**If more than one household exists, do not guess** — set each from its own
Settings page, or pick deliberately by id.

## Step 8 — ledger repair, only if still needed

`supabase/repair_self_deduped_rows.sql` recovers ledger rows that an earlier
bug converted from retryable into terminal `duplicate`. STEP 1 in that file is
read-only; the script defaults to `ROLLBACK`. Change it to `COMMIT` only if the
inspected count looks right. It never touches genuine duplicates or any row
that produced an expense.

Afterwards, run a manual sync from Settings and check
`supabase/ledger_status.sql`.

## Step 9 — backfill after an outage longer than 8 days

**Read this if the Gmail connection was broken for more than a week.** It is
the step most likely to be needed and the easiest to miss.

Discovery asks Gmail for `newer_than:8d` (see `buildWiseQuery()` in
`_shared/gmail.ts`). That window survives a multi-day outage, but **not** a
longer one. Reconnecting after a three-week outage imports the last 8 days and
silently leaves the rest behind — there is no error, because from the importer's
point of view there was simply nothing older in range.

Widen the window for one run with the `GMAIL_LOOKBACK_DAYS` override:

```bash
npx supabase secrets set GMAIL_LOOKBACK_DAYS=45
npx supabase functions deploy gmail-sync    # secrets are picked up on deploy
```

Then press **Sync now** in Settings, once, and watch the result. Afterwards put
it back:

```bash
npx supabase secrets unset GMAIL_LOOKBACK_DAYS
npx supabase functions deploy gmail-sync
```

Choose a number that covers the whole gap with room to spare — 45 for a
three-week outage. Two things make this safe rather than risky:

* **Re-importing is a no-op.** All four dedupe layers are keyed per connection
  and independent of the window: layer 1 claims each Gmail message id before
  any work is done, and layers 2–4 (RFC Message-ID, external reference,
  fingerprint) catch anything that slips past. A wide window re-sees messages
  it has already imported and imports each exactly once.
* **Dates come from the message, not from the run.** `resolveOccurredAt()`
  prefers the amount's own timestamp, then Gmail's `internalDate`, and only
  falls back to sync time. A purchase backfilled weeks late still files on the
  day it happened, in the household timezone from step 7.

Leave the override in place no longer than the backfill needs: the hourly cron
uses the same window, so a permanent 45 days means re-listing six weeks of mail
every hour for no benefit.

Afterwards, check `supabase/ledger_status.sql` for rows stuck at `received` or
`failed`.

---

## THE CHECKLIST — everything only you can do

Everything else is done. These are the actions that need a person, in order.
Each links to the step that explains it.

### A. Set up the real accounts (app, 10 minutes)

**Settings → Accounts & cards.** Nothing below works properly until these
exist, because an account is what an imported payment is attributed to.

- [ ] **Wise** — kind *E-wallet*, currency *EUR*. One already exists from the
      Phase 1 backfill, named "Wise Email"; rename it if you like.
- [ ] **ABN AMRO current account** — kind *Bank account*, currency *EUR*,
      owner *Shared* if you both use it.
- [ ] **Cash** — kind *Cash*, currency *EUR*. **Required for ATM
      withdrawals**: a withdrawal moves money here rather than counting as
      spending. Without it the withdrawal is still excluded from spend, it
      just records no destination.
- [ ] **ICS Mastercard** — kind *Credit card*. Then set **Paid off from** to
      the ABN AMRO account. This is what lets the monthly bill be recognised
      as a transfer instead of being counted as spending a second time.
- [ ] **Amex** — kind *Credit card*, **Paid off from** set the same way.
- [ ] A **card** under each account that has one, with its owner (Willem or
      Steffie) — and, for anything you pay with on the phone, its **Apple
      Wallet name**.

Two sanity checks once done: each credit card shows "↳ Paid off from …" under
its name, and Settings → Apple Pay lists the Wallet names it can recognise.

### B. Switch the reconciliation engine on (dashboard, 2 minutes)

- [ ] Write down today's totals — the query is in **step 10**.
- [ ] Set `RECONCILE_ENABLED = 1` in **Supabase → Project Settings → Edge
      Functions → Secrets**.
- [ ] Redeploy the functions, or wait for the next deploy.
- [ ] Run the first-hour checks in **step 10**.

Rollback is deleting that secret and redeploying. Nothing to migrate back.

### C. Apple Pay, per phone (phone, 5 minutes each)

- [ ] **Settings → Apple Pay → Set up Apple Pay on this phone.** Copy the
      token — it is shown once.
- [ ] Build the Shortcut automation with the five steps the screen shows.
- [ ] **Test the connection** from the app while the token is on screen.
- [ ] Make one real payment and confirm it appears.
- [ ] Repeat on the second phone with that person's own token.

Full detail, and the real-device checklist, in **APPLE_PAY_SETUP.md**.

### D. Optional

- [ ] Add a currency and its rate if you start holding one — **step 11**.
- [ ] Glance at **Settings → Imports** once a week — **step 12**.

---

## Step 10 — switching the reconciliation engine on (Phases 2–3)

The engine is deployed but **off**. Nothing routes through it until
`RECONCILE_ENABLED` is set on the Edge Functions, and unsetting it puts the
previous import path straight back — there is no data to migrate either way,
because every `transaction_events` row is additive and inert while the flag
is off.

### What changes when you turn it on

| | flag off (today) | flag on |
|---|---|---|
| Card payment | one expense | one expense **and** one event |
| ATM withdrawal | skipped | a transfer into your cash account, excluded from spend |
| Refund | skipped | a negative expense, reducing the total |
| Cancelled payment | skipped | reverses the original, mirroring its own euro amount |
| Cashback | skipped | a negative expense, kept distinct from a refund |
| Newsletters | skipped as not a transaction | unchanged |
| Duplicate email | refused by the ledger claim | refused by the claim **and** a unique index |

The skipped rows are **not** retroactively imported. Turning the flag on
changes what happens to mail that arrives *after* it, which is the point: no
historical transaction is touched.

### Before you switch it on

1. **Add your accounts** under Settings → Accounts & cards. An ATM withdrawal
   needs a `cash` account to move money into, and a credit card needs to name
   the account that settles it. Without them the import still works; the
   withdrawal simply records no counterpart.
2. **Check the review queue is reachable**: Settings → Imports. It should say
   nothing needs your attention.
3. **Write down today's total.** The next step compares against it.

```sql
-- The number to compare against afterwards.
select count(*)                                   as expenses,
       round(sum(amount_eur), 2)                  as total_eur,
       count(*) filter (where is_transfer)        as transfers
  from public.expenses;
```

### Switching it on

    Supabase Dashboard -> Project Settings -> Edge Functions -> Secrets
      RECONCILE_ENABLED = 1

Only `1` and `true` count. Anything else, including a typo and the variable
being absent, leaves the old path in charge — a flag that failed open would
make a misspelling a silent cutover.

Then redeploy the functions (or wait for the next deploy) so they pick the
secret up.

### The first hour

```sql
-- What the engine decided, newest first.
select source, confidence, kind, match_method, needs_review, review_reason,
       expense_id is not null as linked, occurred_at
  from public.transaction_events
 order by created_at desc
 limit 50;

-- The queue: observations it refused to decide on its own.
select * from public.transaction_review_queue order by created_at desc;

-- Nothing historical moved. Both numbers must match what you wrote down,
-- plus whatever genuinely arrived since.
select count(*) as expenses, round(sum(amount_eur), 2) as total_eur
  from public.expenses;

-- No expense may be left unattributed or unverified.
select count(*) filter (where account_id is null)  as no_account,
       count(*) filter (where verification is null) as no_verification
  from public.expenses;
```

With one source running (Wise email), expect every event to read
`match_method = 'new'`, `needs_review = false`, one expense each — the same
rows the old path produced, plus the kinds it used to skip. Cross-source
linking only begins once a second source exists, which is Phase 4 (Apple Pay)
and Phase 5 (statements).

### Rolling back

Delete the `RECONCILE_ENABLED` secret and redeploy. That is the whole
procedure. Events already written stay and are read by nothing while the flag
is off; expenses the engine created remain, because they are real
transactions — deleting them would lose money that genuinely moved.

If you want the engine's rows gone as well — only sensible immediately after
a switch-on you are abandoning:

```sql
-- Look first.
select e.id, e.spent_on, e.note, e.amount_eur, e.is_transfer
  from public.expenses e
  join public.transaction_events t on t.expense_id = e.id
 where t.created_at > '<the moment you switched it on>';

-- Then, only if that list is what you expect:
-- delete from public.expenses where id in (…ids from above…);
```

### If the queue fills up

A row in `transaction_review_queue` is an observation the engine would not
guess about. Settings → Imports shows each with its reason and, where there
is one, the transaction it might be. `review_reason` says why:

| reason | meaning | what to do |
|---|---|---|
| `fuzzy_candidate` | Looks like `suggested_expense_id` but the amount or merchant drifted — a pre-authorisation and its settlement, usually. | Link it, or say they are separate. |
| `ambiguous_candidates` | Several equally good matches that are not interchangeable. | Pick one. |
| `unknown_account` | A settled line naming an account that is not set up. | Add the account under Settings → Accounts & cards. |
| `unsupported_currency` | No rate for that currency. | Add the currency and a rate (below). |
| `missing_amount` | The source gave no usable amount. | Look at the source message. |
| `reversal_target_not_found` | A cancellation whose original purchase is not in your history. | Acknowledge it; the amount is in the shop's currency and cannot be entered alone. |
| `stale_observed` | An Apple Pay tap no bank ever confirmed. | Confirm it happened, or dismiss. |

**Nothing is lost while a row sits here.** The observation is recorded; it is
only the ledger entry that is waiting.

## Step 11 — adding a currency

Since Phase 3 this is two inserts and no code change. `household_rates` is
the source of truth for converting **new** transactions; every existing
expense keeps the `rate_used` it was written with, so adding a pair can never
restate history.

```sql
-- 1. The currency itself, if the registry does not have it yet.
insert into public.currencies (code, name, decimals, round_up_to)
values ('KES', 'Kenyan shilling', 2, 0.01)
on conflict (code) do nothing;

-- 2. Your household's rate for it.
insert into public.household_rates (household_id, currency, per_eur)
values ((select id from public.households limit 1), 'KES', 147.0)
on conflict (household_id, currency) do update set per_eur = excluded.per_eur;
```

Note that a Wise card payment abroad is charged to the account in **EUR** —
the foreign amount is metadata — so a trip to a new country usually needs no
rate at all. A rate is needed when an account is actually *held* in that
currency.

## Step 12 — checking the import is healthy

Settings → Imports lists what the email import did with every message,
grouped by outcome, with the newsletters marked as not needing attention. The
same thing in SQL:

```sql
select status, detail, message_count, actionable, last_seen
  from public.import_health
 order by actionable desc, message_count desc;
```

`actionable = true` is the list worth reading:
`parser_awaiting_samples` means a wording the parser has not met, and any
`failed` row means an import that errored and can be retried.

## What "done" looks like

* `gmail_cron_health()` → `ready: true`, one job, `0 * * * *`
* Gmail imports appear without pressing Sync now
* A late-evening purchase lands on the correct local calendar day
* `supabase/ledger_status.sql` shows no rows stuck at `received` / `failed`
* Three cron jobs total: `gmail-hourly-sync`, `purge-email-raw-content`,
  `purge-email-import-oauth-states`
* No message bodies left past expiry (the count in step 6b is 0)
* If there was an outage: nothing missing from the gap — step 9
* The reconciliation engine is deployed and OFF unless you turned it on — step 10
* Settings → Imports shows no actionable warnings — step 12
