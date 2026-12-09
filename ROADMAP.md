# OurSpending — multi-source financial integration roadmap

**Status: Phases 0–4 are COMPLETE. Phase 5 (statement import) is next.**
The reconciliation engine is deployed but switched OFF behind
`RECONCILE_ENABLED`; see "Phase 3 progress" in the status log and RUNBOOK.md
step 10 for the switch-on procedure and the rollback.

This file is the persistent plan. It exists so a future Claude Code session can
pick up development without re-deriving context. Read it first, then
`RUNBOOK.md` (production setup) and `MULTIBANK_PLAN.md` (the connector research
behind the decisions here).

**Working agreement:** one phase at a time. After each phase, run the tests,
record the result in the Status Log at the bottom of this file, and wait for
the owner's approval before starting the next.

---

## 1. Verified state of the repository

Every claim below was checked against the code on 2026-12-08, not assumed.

| Fact | Evidence |
|---|---|
| 16 migrations, newest `20261130120000_retention_jobs` | `supabase/migrations/` |
| 16 test files, **1236 assertions, 0 failures** | full suite run |
| **No base schema in the repo** | no migration creates `households`, `profiles`, `expenses` or `budgets`; `20260713231102_groceries.sql:6` references `public.households(id)` against a table defined nowhere in git |
| No payment-method concept | no `payment_method`, `card_name` or `payment_source` anywhere in `app.js`, migrations or functions |
| Currencies hard-limited to EUR/USD/COP in 4 places | `20260729012421_multiuser.sql:25`, `app.js:137`, `app.js:181,185`, `import-core.ts:78` |
| Expense row shape written by the importer | `import-core.ts:405-433` — 20 columns incl. `amount_orig`, `currency`, `amount_eur`, `rate_used`, `occurred_at`, `occurred_at_source`, `source_provider` |
| Four-layer dedupe, scoped per connection | `email_import_messages` partial unique indexes |
| Fingerprint = `userScope\|merchant\|amount\|currency\|minute` | `parse-wise-email.ts:180-204` |
| Revocable-token model already exists | `issue_email_import_alias()` — 20 bytes pgcrypto CSPRNG, hex, `SECURITY DEFINER`, `p_rotate` |
| Webhook-without-JWT pattern already exists | `inbound-email/index.ts`, with trust rules documented in its header |
| Frontend invokes only 4 functions | `scan-receipt`, `gmail-oauth-start`, `gmail-sync`, `gmail-disconnect` |
| ~1,900 lines of retired Wise API code still present | `_shared/wise.ts` (422), `wise_transactions.sql` (511), `provider-connect` (284), `wise-sync` (159), 2 test files (380) |
| `app.js` is 5,216 lines, single file | `wc -l` |
| `20260713231102_groceries.sql` is not idempotent | four bare `create policy` statements |

### The finding that reshapes Phase 0

**The base schema is not in version control.** The tables every migration builds
on — `households`, `profiles`, `expenses`, `budgets` — were created by hand in
the Supabase project and never committed.

This is not cosmetic. It means:

* no phase below can be tested against a real PostgreSQL instance built from the repo;
* **no phase has a real rollback story**, because there is no known-good state to rebuild;
* a staging project cannot be created, so every change is tested only in production;
* today's tests are all either structural (reading SQL as text) or driven against a fake PostgREST — correct as far as they go, but none has ever executed this schema.

Adding seven phases of schema change on top of an unversioned foundation is the
single largest risk in this plan. Phase 0 fixes it first.

---

## 2. Revised architecture

### 2.1 The central idea: events and expenses are different things

The requirements — multiple sources per account, no duplicates across sources,
statements authoritative, Apple Pay provisional, history preserved — all resolve
cleanly with one separation:

```
transaction_events     every raw observation, from every source, never edited
        │  (many)
        ▼  reconciliation
expenses               the household's ledger — unchanged in shape, still editable
        │  (one)
```

* An **event** is "source X told us about a payment". A Wise email, an Apple Pay
  tap and a statement line describing the same purchase are **three events**.
* An **expense** is the household's single record of that purchase.
* The reconciliation engine links events to each other and to one expense.

Why this rather than a redesign of `expenses`: it preserves every historical
expense untouched, it needs no double-entry bookkeeping, and "prevent duplicates
across all sources" becomes a property of one component instead of a rule
duplicated in every importer.

### 2.2 Confidence ladder

Each event carries a confidence, and the highest-confidence event that matches an
expense sets that expense's `verification`:

| Confidence | Sources | Meaning |
|---|---|---|
| `settled` | bank/card statement import | Booked by the institution. Authoritative. |
| `notified` | Wise email, Amex alert | The institution said it happened, but not that it settled. |
| `observed` | Apple Pay Shortcut | The device saw a tap. May never settle; may lack currency. |

Rules: a higher-confidence event **upgrades and corrects** a matching expense
rather than creating a second one. A lower-confidence event never downgrades
one. An `observed` event with no match after a grace window is surfaced for
review, never silently trusted.

### 2.3 Matching

Deterministic, in order, scoped to one household:

1. Same `external_ref` → same transaction.
2. Same `payment_method_id` + amount equal in the **original** currency + within a configurable window (default ±48h) → same transaction.
3. Amount within tolerance (card pre-auth vs final settlement differ) + merchant string similarity above a threshold + same window → same transaction, flagged `matched_fuzzy` for review.
4. Otherwise → a new transaction.

No AI in the matching path. The same rule applied twice must give the same
answer, or reconciliation is not reproducible.

### 2.4 The fingerprint problem

`fingerprint()` hashes merchant+amount+currency+minute. For email notifications
this is a sound last resort. For Apple Pay it is wrong: two identical purchases
in the same minute are a real scenario and the Shortcut supplies an authoritative
event id, so layer 4 must be **disabled per source**, not widened. This is an
explicit requirement ("repeated legitimate purchases … not incorrectly deleted as
duplicates") and is handled in Phase 2.

### 2.5 Currency

Replace four hardcoded lists with one table-driven registry: supported codes,
decimal places, rounding rule and rate-plausibility band in a `currencies` table,
read by both the frontend and the import core. Adding KES then becomes one row
plus a rate-source field, not a four-file change.

---

## 3. Phases

Recommended models are a guide, not a rule: schema and reconciliation design
reward the strongest model; pattern-following UI and mechanical migration work do
not. Model names may change — read them as "strongest available" / "mid-tier".

---

### Phase 0 — Stabilization

**Scope.** Put the foundation under version control and clear known defects
before building on top.

1. Capture the live base schema (`households`, `profiles`, `expenses`, `budgets`, and anything else not in git) into `supabase/migrations/00000000000000_base_schema.sql`, marked as already-applied so it never re-runs in production.
2. Stand up a disposable PostgreSQL instance, replay all 17 migrations from empty, and fix what breaks.
3. Make `20260713231102_groceries.sql` idempotent (`drop policy if exists` before each `create policy`).
4. Merge PR #11 (retention jobs, backfill procedure).
5. Set the household timezone to `America/Bogota` — currently NULL, which files roughly a third of transactions on the wrong calendar day.
6. Decide the fate of the ~1,900 lines of retired Wise API code (code deletion is free; dropping the tables is a separate, explicit decision).

**Dependencies.** None. Everything else depends on this.

**Database changes.** One new migration containing existing DDL only; no
production object is created, altered or dropped. The `groceries` policy fix is
additive.

**Files affected.** `supabase/migrations/00000000000000_base_schema.sql` (new),
`20260713231102_groceries.sql`, `ROADMAP.md`.

**Acceptance criteria.**
* `supabase db push` against an empty database produces a schema byte-identical in structure to production (verified by dumping both and diffing).
* All 17 migrations replay from empty twice in a row with no error.
* Existing suite still 1236+ assertions, 0 failures.
* `gmail_cron_health()` returns `ready: true` in production.

**Required tests.** A new `tests/migration-replay.test.js` that replays every
migration against a real throwaway Postgres and asserts: the replay is clean, a
second replay is a no-op, and every table the app writes to exists afterwards.
This is the first test in the repo that executes the schema.

**Migration & rollback.** Nothing changes in production except the groceries
policies and the PR #11 cron jobs. Rollback: `select cron.unschedule(...)` for
the jobs; the base-schema migration is inert by construction.

**Model.** Opus — the base-schema capture has to be exactly right, and getting it
wrong poisons every later rollback.

---

### Phase 1 — Financial accounts and payment methods

**Scope.** Introduce the account/payment-method dimension the app has never had.
Backfill every historical expense to a default account so nothing becomes
orphaned.

**Dependencies.** Phase 0.

**Database changes.**
```sql
financial_accounts(id, household_id, owner_user_id, institution, kind,
                   label, currency, settles_to_account_id, active)
payment_methods(id, account_id, label, wallet_card_name, last4, active)
expenses.payment_method_id          -- nullable; backfilled
expenses.verification               -- 'settled'|'notified'|'observed'|'manual'
currencies(code, decimals, rounding, min_per_eur, max_per_eur, active)
```
`settles_to_account_id` is what makes settlement detection deterministic: a
credit card points at the account that pays it, so the monthly collection is
recognisable as a transfer rather than guessed at.

**Files affected.** New migration; `import-core.ts` (accept and persist
`payment_method_id`, read currencies from the table); `app.js` (Settings →
Accounts, currency list); `i18n.js` (`en` and `es` — the only two that exist).

**Acceptance criteria.**
* Every existing expense has a `payment_method_id` after backfill; none is deleted or re-dated.
* Totals shown in the app are identical before and after the migration.
* A card can declare the account that settles it.
* Adding a currency is one row, with no code change.

**Required tests.** Backfill correctness on a seeded dataset; totals-unchanged
assertion; currency registry replacing the hardcoded lists; settlement-link
constraint.

**Migration & rollback.** Purely additive — new tables plus nullable columns.
Rollback is dropping the new columns and tables; no existing data is modified
other than the backfill, which writes only to the new nullable column.

**Model.** Opus for the schema and backfill; Sonnet for the Settings UI.

---

### Phase 2 — Central Transaction Reconciliation Engine

**Scope.** The core. `transaction_events`, the matching rules of §2.3, the
confidence ladder of §2.2, source-aware dedupe, and the transfer/settlement
exclusion that stops a credit-card payment being counted twice.

**Dependencies.** Phase 1.

**Database changes.**
```sql
transaction_events(id, household_id, account_id, card_id, source,
                   source_event_id, confidence, kind, direction, amount_value,
                   amount_currency, merchant_raw, merchant_norm, occurred_at,
                   external_ref, fingerprint, expense_id, match_method,
                   needs_review, review_reason, suggested_expense_id,
                   reviewed_at, reviewed_by, payload, created_at, updated_at)
expenses.is_transfer, expenses.counterpart_account_id, expenses.manual_overrides
```
Partial unique index on `(source, source_event_id)`. Dedupe layers become
per-source policy rather than one global rule.

**Files affected.** New migration; `_shared/reconciliation.ts` (new, pure);
`_shared/reconcile-import.ts` (new, the database half); `_shared/email-import-core.ts` (route through the engine behind the flag).

**Acceptance criteria.**
* Three events for one purchase (Apple Pay + Wise email + statement line) produce exactly **one** expense, at `settled`.
* Two genuinely separate identical purchases in the same minute produce **two** expenses.
* A credit-card settlement debit is marked `is_transfer` and excluded from spend totals.
* A lower-confidence event never overwrites a higher-confidence one.
* Reconciliation is deterministic: the same inputs in any order give the same result.

**Required tests.** The heaviest suite in the plan. Every pair and triple of
sources; ordering independence (events arriving out of order); the
identical-purchases case; pre-auth vs settlement amount drift; transfer
detection; fuzzy-match threshold boundaries.

**Migration & rollback.** Additive. The engine runs **alongside** the existing
path behind a flag and is compared against it before taking over, so rollback is
flipping the flag — not a data migration.

**Model.** Opus. This is the hardest correctness problem in the roadmap.

---

### Phase 3 — Migrate Wise and Gmail onto the engine

**Scope.** Move the working Wise/Gmail import to emit `transaction_events`
instead of writing expenses directly. Backfill historical
`email_import_messages` rows into events. Add the three unparsed templates
observed in the live mailbox: **ATM withdrawal**, **refund**, **cashback**.

**Dependencies.** Phase 2.

**Database changes.** Backfill only; `email_import_messages` is retained
read-only as history.

**Files affected.** `_shared/email-import-core.ts` (replace the hardcoded
`wiseEmailParser` import with a registry), `_shared/parse-wise-email.ts`,
`_shared/gmail-sync.ts`, new migration for the backfill.

**Acceptance criteria.**
* **Wise import keeps working with no interruption at any point.**
* Historical ledger rows appear as events linked to their existing expenses.
* A refund reduces the balance instead of being silently skipped.
* ATM withdrawals and cashback are classified explicitly, not as `unparsed`.
* No duplicate expense is created during or after the migration.

**Required tests.** Existing Wise tests must pass unchanged. New template tests
built from the real messages now in the mailbox. A migration test proving old
ledger rows map 1:1 to events.

**Migration & rollback.** Run both paths in parallel and diff for one week
before cutting over. Rollback: revert the registry to the direct Wise parser;
events already written are inert.

**Model.** Opus for the cutover strategy; Sonnet for the individual parsers.

---

### Phase 4 — Apple Pay Shortcuts webhook

**Scope.** `apple-pay-webhook` Edge Function, token issue/revoke, Wallet-card →
payment-method mapping, Shortcut setup instructions.

**Dependencies.** Phases 1, 2. **Also blocked on one real captured payload** —
see Open Questions.

**Database changes.**
```sql
apple_pay_connections(id, user_id, token_sha256, enabled, status,
                      last_event_at, last_error, created_at)
```
Store the SHA-256 of the token, never the token. The alias model stores
plaintext because the token lives in an email address; a bearer token has no such
constraint and the iPhone holds the only copy.

**Files affected.** `supabase/functions/apple-pay-webhook/index.ts` (new),
`_shared/apple-pay.ts` (new, pure parsing), new migration, `app.js` Settings,
`i18n.js`, `supabase/APPLE_PAY_SETUP.md` (new).

**Acceptance criteria.**
* Valid token → event accepted; invalid, revoked or missing token → 401, nothing written.
* The same event id twice → one event.
* Missing currency → `needs_review`, **never** a guessed currency.
* Unknown Wallet card → event stored, flagged, never dropped.
* Invalid amount → rejected with a clear reason, logged without the amount.
* No service-role key ever reaches the device.
* Repeated identical purchases are not collapsed.

**Required tests.** Authentication (valid/invalid/revoked/absent); duplicate
event ids; missing and malformed currency; unknown card; invalid amounts;
oversized payloads; and the existing expense suite unchanged.

**Migration & rollback.** Additive. Rollback: revoke the token — the Shortcut
then fails closed and the payment experience is unaffected.

**Model.** Sonnet — it follows `inbound-email`'s established pattern closely.
Opus for the currency-resolution rules.

---

### Phase 5 — Statement import

**Scope.** Upload CSV/MT940/CAMT.053 from ABN AMRO and ICS. Statements are the
authoritative `settled` source, so this is what finally confirms everything else.
This is the only phase requiring a manual action per cycle, and it is the
unavoidable consequence of declining banking APIs — ICS is unreachable by PSD2 in
any case (see `MULTIBANK_PLAN.md` §1).

**Dependencies.** Phases 1, 2.

**Database changes.** `statement_imports(id, household_id, account_id, filename,
period_start, period_end, row_count, imported_by, created_at)`.

**Files affected.** `_shared/parse-statement-*.ts` (new, one per format),
`statement-import` function or a client-side parse + authenticated insert,
`app.js` upload UI, new migration.

**Acceptance criteria.**
* Re-importing an overlapping period creates no duplicates.
* Statement lines upgrade matching provisional events to `settled`.
* Lines with no provisional match become new expenses.
* Unmatched provisional events older than the statement period are surfaced for review.

**Required tests.** Each format against real anonymised samples; overlapping
re-import; matching against existing provisional events; malformed files.

**Migration & rollback.** Additive. An import is reversible as a unit via
`statement_imports.id`.

**Model.** Sonnet; Opus if MT940/CAMT parsing proves awkward.

---

### Phase 6 — Recurring expenses and subscriptions

**Scope.** Detect recurring patterns across events, flag an expected charge that
did not arrive, and reconcile subscriptions against their expected amount.

**Dependencies.** Phases 2, 5 — needs reliable settled history to learn from.

**Database changes.** As built: `recurring_rules` only, and it holds no
`next_expected_on` — the next date is derived from the last real charge, so a
stored one could only ever be stale.

**Files affected.** `recurrence.js` (new, pure, shared by the browser and the
tests rather than an Edge Function module: every part of this phase runs in
the browser), `app.js`, `i18n.js`, one migration.

**Acceptance criteria.** A monthly subscription is detected after three
occurrences; a missed charge is flagged; a price change is surfaced rather than
silently accepted.

**Required tests.** `tests/recurrence.test.js` for the cadences, the
false-positive refusals, price-change detection and the proof that a forecast
cannot reach a total; `tests/recurrence-schema.test.js` for the table and for
the absence of anything that could write an expense.

**Migration & rollback.** Additive, advisory only — no expense is created
automatically from a rule.

**Model.** Sonnet.

---

### Phase 7 — Financial control and import dashboard

**Scope.** One screen: per-account coverage, last successful import per source,
the review queue, unmatched provisional events, failed imports, reconciliation
rate.

**Dependencies.** All previous phases.

**Database changes.** As built: one small table (`statement_imports`), one
column (`expenses.card_id`) and five read-only views. The plan said "none",
and the table is the deviation — see "Phase 7 progress" for why coverage
cannot be derived from the transactions themselves.

**Files affected.** `app.js`, `control-dashboard.js` (new; `sync-health.js`
is delegated to rather than extended, so there is one ladder and not two),
`i18n.js`, one migration.

**Acceptance criteria.** Every source's health visible in one place; the review
queue is actionable (approve/merge/discard); consistent with the existing design
system; works on mobile.

**Required tests.** `tests/control-dashboard.test.js` for the verdicts and the
breakdown, `tests/control-dashboard-schema.test.js` for the table's policies
and the five views.

**Model.** Sonnet.

> **Order note.** Built before Phase 6, at the owner's instruction
> (2026-12-09): a central place to operate and monitor the system before
> adding another kind of transaction to it.

---

## 4. Cross-cutting rules

* **Wise must keep working at every point.** No phase may leave it broken between commits.
* **Additive migrations only.** No existing table, column, policy, grant or row is dropped or rewritten without a separate, explicitly approved decision.
* **No AI in matching or parsing.** Deterministic, reproducible, testable. AI categorisation stays behind its existing flag.
* **Privacy-conscious logging.** No merchant, amount, token or address in logs — the rule already stated in `inbound-email/index.ts`.
* **Nothing deploys without approval.** CI deploys from `main`; phases land on a branch.

## 5. Open questions

| # | Question | Blocks |
|---|---|---|
| 1 | One real Apple Pay payload captured to a throwaway endpoint. Reports conflict on whether Amount arrives as a number or as region-formatted text with a symbol, and no source confirms a currency code field exists. | Phase 4 |
| 2 | Is KES needed now, or is the registry (Phase 1) enough for later? | Phase 1 scope |
| 3 | Delete the retired Wise API code in Phase 0, or leave it? | Phase 0 scope |
| 4 | Did the EUR 1 Amex spending-alert test produce a per-transaction email? | Phase 3 scope |
| 5 | Can a staging Supabase project be created for Phase 0 replay testing, or should a local container be used? | Phase 0 method |

## 6. Status log

Future sessions: append one row per completed phase. Do not edit earlier rows.

| Phase | Status | Date | Tests | Notes |
|---|---|---|---|---|
| — | Roadmap written, awaiting approval | 2026-12-08 | 1236 passed, 0 failed (pre-existing suite) | No phase started |
| 0 | Code complete; 2 owner actions outstanding | 2026-12-08 | 1323 passed, 0 failed (+87 from migration replay) | See below |
| 0 | **COMPLETE** | 2026-12-09 | 1237 passed, 0 failed | PRs #11–#14. All migrations applied, 6 functions deployed, hourly cron installed and `ready: true`. First scheduled run pending — not a blocker |
| 1 | Schema + backfill done; UI pending | 2026-12-09 | **1278 passed, 0 failed** (+37 accounts backfill, +4 replay) | See "Phase 1 progress" |
| 1 | **COMPLETE** | 2026-12-09 | **1402 passed, 0 failed** (+124 on the previous row) | `account_cards`, the currency/rate registry and the Settings → Accounts UI. New: `tests/i18n.test.js`. See "Phase 1 progress" |
| 2 | **COMPLETE** | 2026-12-09 | **1629 passed, 0 failed** (+227) | `transaction_events`, the matching engine and the review queue. Deployed OFF behind `RECONCILE_ENABLED`. New: `tests/reconciliation.test.ts`, `tests/reconcile-import.test.ts`, `tests/reconciliation-schema.test.js`. See "Phase 2 progress" |
| 3 | **COMPLETE** | 2026-12-09 | **1791 passed, 0 failed** (+162) | Wise/Gmail on the engine, four new templates read from real mail, the review-queue screen, import health, dynamic rate pairs. Still OFF. New: `tests/wise-phase3-templates.test.ts`, `tests/phase3-import-paths.test.ts`. See "Phase 3 progress" |
| 4 | **COMPLETE** pending real-device tests | 2026-12-09 | **1929 passed, 0 failed** (+138) | Apple Pay webhook, per-person revocable tokens, Wallet-card mapping, in-app setup guide and health. Plus the four Phase-3 follow-up decisions. New: `tests/apple-pay.test.ts`, `APPLE_PAY_SETUP.md`. See "Phase 4 progress" |
| 5 | **COMPLETE** for the published formats; 4 provider CSVs need real samples | 2026-12-09 | **2077 passed, 0 failed** (+148) | CAMT.053 and MT940 from their specifications, a generic delimited reader with a confirmed mapping, preview-then-commit with new/matched/duplicate/review counts, no raw file retained. New: `tests/statement-parsing.test.ts`, `tests/statement-import.test.ts`, `STATEMENT_FORMATS.md`, `ACTIVATION.md`. See "Phase 5 progress" |
| 7 | **COMPLETE** | 2026-12-09 | **2266 passed, 0 failed** (+189) | The control centre: integration health, activity with source and verification, statement coverage and gaps, unconfirmed transactions, possible duplicates, spending breakdown. `statement_imports` plus five read-only views, `expenses.card_id`. New: `tests/control-dashboard.test.js`, `tests/control-dashboard-schema.test.js`, `control-dashboard.js`. **Taken before Phase 6 at the owner's instruction.** See "Phase 7 progress" |
| 6 | **COMPLETE** | 2026-12-09 | **2383 passed, 0 failed** (+117) | Recurring payments and subscriptions. Detection after three occurrences at one cadence and one price, a forecast that is structurally not an expense, missed charges and price rises surfaced. `recurring_rules` only. New: `tests/recurrence.test.js`, `tests/recurrence-schema.test.js`, `recurrence.js` |
| 6b | **COMPLETE** | 2026-12-09 | **2482 passed, 0 failed** (+99) | The rest of the owner's Phase 6 requirements: create/edit/pause/archive, custom intervals, fixed vs variable amounts, category/account/card/member/split on the rule, expected monthly spending, and ambiguous recurring matches routed to the review queue. New: `tests/recurring-match.test.ts`, `_shared/recurring-match.ts`. See "Phase 6b progress" |
| — | **ROADMAP COMPLETE.** Closing audit done | 2026-12-09 | **2502 passed, 0 failed** (+20) | Security sweep across all 27 tables, 9 views and every function; two findings fixed in `20261209280000_audit_hardening.sql`. New: `tests/security-audit.test.js`, `STATUS.md`. `ACTIVATION.md` consolidated to one checklist of eight steps |

### Phase 1 progress

**Done — `20261209120000_accounts_and_currencies.sql`:**

* `accounts` — one row per place money leaves from, with
  `settles_to_account_id` (a card names the account that pays it, which is
  what lets Phase 2 call a settlement a transfer rather than spend) and
  `wallet_card_names text[]` for Phase 4's Apple Pay matching — dropped
  again by `20261209140000`, see below.
* `currencies` — the registry. `expenses.currency` and
  `profiles.preferred_currency` are now foreign keys to it instead of
  hard-coded CHECKs, so adding KES is one INSERT. Seeded with EUR/USD/COP
  only; KES is deliberately absent until there is a KES account.
* `expenses.account_id` and `expenses.verification`
  (`settled`/`notified`/`observed`/`manual`).
* Backfill, driven by data already on the row rather than a guess: expenses
  with a `source_provider` go to that importer's account at `notified`,
  the rest to an "Unspecified" account at `manual`.
* `import-core.ts` + `email-import-core.ts`: new imports resolve their
  account and land attributed, so the model does not start accumulating
  unattributed rows the day it ships.

**Done — `20261209140000_account_cards_and_rates.sql`:**

* `account_cards` — the instruments that draw on an account. One shared
  current account carries one card per person, each with its own owner,
  `last4` and Apple Pay name. `wallet_card_name` is unique **project-wide**
  (a partial unique index on `lower(wallet_card_name)`), because Phase 4 looks
  a Wallet event up by that name alone and two accounts claiming the same card
  would make the mapping ambiguous.
* `accounts.wallet_card_names text[]` is dropped: per-card rows replace it.
* `household_rates(household_id, currency, per_eur)` — where the
  `{usdPerEur, copPerEur}` pair will move. **Not yet wired up**: see "Carried
  into Phase 2" below.
* `currencies.symbol` and `currencies.sort_order`, so the picker and every
  formatted amount are driven by the registry rather than by a `SYMBOL` map
  and a `CURRENCIES` array in `app.js`.

**An earlier deviation, now reversed.** `20261209120000` built **one** table,
`accounts`, with `wallet_card_names` as an array, on the reasoning that a
second table bought a join and a second Settings screen for no gain at this
size. The requirement that followed — multiple cards on one underlying
account, each belonging to a different person — is exactly the case a `text[]`
cannot carry: an array holds names, not owners. `20261209140000` therefore
adds `account_cards` and drops the array. The one-table version was never
populated, so nothing had to be migrated out of it.

**One non-additive step**, called out in the migration with its rollback:
dropping the two hard-coded currency CHECKs in favour of the registry keys.
Safe because the registry is seeded with exactly the three values those
CHECKs allowed, so the swap only ever widens what is accepted.

**Done — the Settings → Accounts UI (`accounts.js`, `app.js`, `i18n.js`):**

* `accounts.js` holds the decisions — validation, grouping, which accounts a
  card may settle to, the rows each save writes, and what "archive" means —
  as a classic script the browser loads and `tests/accounts.test.js`
  `require`s. The React component only renders those answers.
* Create, edit, archive and restore, for accounts and for cards. Archive is
  `active = false` and nothing else; no screen can turn it into a delete, and
  `tests/accounts.test.js` pins the patch's shape.
* Owner per account *and* per card: shared, Willem or Steffie, so a shared
  ABN AMRO account can carry one card each.
* Currency per account, from the registry; settlement target for a credit
  card; Apple Wallet name per card, lowercased on write.
* Two languages, `en` and `es` — the plan above said three, which was wrong:
  `i18n.js` has only ever had two. `tests/i18n.test.js` now holds them to the
  same key set and resolves every key the app builds at runtime.

**Carried into Phase 2 — a scoped judgement call.** The `{usdPerEur,
copPerEur}` shape is woven through the money-writing path: it computes
`amount_eur` on every expense write, in `app.js` and in `import-core.ts`.
The registry now drives the currency picker, symbols, formatting and rounding,
but **not** the rate lookup. `household_rates` exists and is empty, waiting to
receive it. Until that move happens, adding a currency is one INSERT for
everything except its exchange rate, which still needs the pair in
`households`. Phase 2 touches that write path anyway, which is where this
belongs.

### Phase 6 progress

**An expectation is not an expense, and that is enforced by shape rather than
by discipline.** Netflix will probably charge €13.99 on the 4th; that is a
forecast, not money that has left an account. There is therefore no table of
expected payments, no trigger that materialises one, and no function that
turns a rule into a ledger row. The forecast is computed in `recurrence.js`
at read time, and the objects it returns deliberately have no `id`, no
`amount_eur` and no `spent_on` — so anything that totals expenses reads
nothing from them. A test runs a list of forecasts through `netTotalEUR`,
the app's own totalling function, and asserts zero; another asserts that
concatenating forecasts onto real expenses leaves the total unchanged.
"Without double counting" is not a rule anyone has to remember.

`tests/recurrence-schema.test.js` turns the migration's "advisory only" from
prose into a fact: it enumerates the table's triggers, searches every
recurrence-named function for a write to `public.expenses`, checks that no
table of expected payments exists, and ends by asserting the expenses table
is still empty after a file full of rule changes.

**Detection is a claim about the past; only a person's confirmation makes it
a claim about the future.** A pattern needs three occurrences, one consistent
cadence across every gap, and a stable amount. A detected pattern appears as
a *suggestion*; it expects nothing, and nothing can go missing, until
someone confirms it. A guess that raises an alarm is worse than no guess.

**The refusals are the feature.** Weekly groceries at the same shop are
regular as clockwork and are not a subscription, because the amounts wander.
Nor is a repeated amount at no particular interval, nor a run with one
irregular gap in it, nor two charges on the same day. And a credit-card bill
is excluded on principle: its amount is whatever happened to be spent, so an
"expected amount" for it would be a figure nobody can justify — exactly what
the control centre was built not to show.

**Month arithmetic is done in months.** A subscription billed on the 31st is
billed on the 28th in February and on the 31st **again** in March. `setMonth`
gives 2 March, and a rule that drifts a day each cycle ends up expecting a
charge in the wrong month and crying wolf when it does not come.

**A price rise is surfaced, not absorbed.** A run of 9.99 followed by a run
of 13.99 is still one subscription; the expected amount becomes the new
price and the old one is kept, so the change can be named ("9.99 → 13.99")
rather than merely flagged. A rise absorbed in silence is the commonest way
a subscription costs more than anyone realises.

**And a cancelled subscription stops being a problem.** Three silent periods
and it reads as `ended` rather than `missed`. Deliberately generous at both
ends: one or two missed charges is the moment the warning is useful — an
expired card, a failed payment — and a list of real problems that never
empties is a list nobody reads.

**Deviation from the plan.** The roadmap put the logic in
`_shared/recurrence.ts`, an Edge Function module. It is `recurrence.js`
instead, a classic script shared by the browser and Node, because every part
of this phase runs in the browser against data the app already holds. No
cron, no function, no server work — and the same file the UI uses is the one
the tests drive.

### Phase 6b progress

Phase 6 shipped detection, forecasting and the no-double-count guarantee.
The owner's requirements asked for a good deal more, and this is it.

**A person can now own a subscription rather than only accept what the app
noticed.** Create one from nothing (including before its first charge ever
arrives, which is what `starts_on` is for and which no amount of history
could do), edit it, pause it, archive it. `paused` and `archived` are
different states on purpose: a paused subscription is coming back and should
stop raising alarms meanwhile, an archived one is over and should leave the
screen without taking its history with it. Paused rules are still LISTED --
a paused subscription nobody remembers pausing is how a charge comes back as
a surprise.

**Custom intervals** are `interval_count` multiplying the cadence, so "every
six weeks" and "every two years" needed no new vocabulary and no second piece
of date arithmetic.

**Fixed versus variable amounts** is the distinction that keeps the attention
list usable. On a fixed rule a different amount is a price change and is
surfaced. On a variable one -- an energy bill, a usage charge -- a different
figure every month IS the amount, and calling it a price rise every month
would be noise. The timing is still watched either way: a variable bill that
never arrives is every bit as wrong as a fixed one that never arrives.

**Expected monthly spending** is normalised through the YEAR, not by calling
a month four weeks: a weekly charge is 52/12 a month, and four weeks a month
undercounts by most of a payment a year. It is grouped by currency rather
than converted, because converting a future amount at today's rate would
state a figure the household has never been charged and will not be. And it
is rendered in a muted card with "≈", never in the hero style the real Net
spending figure uses -- two big numbers in the same place is how a forecast
gets read as a fact.

**Ambiguous matches now reach the existing review queue.** The realistic
case: a subscription is known to the household by the name on its Wise email
("NETFLIX.COM"), while the bank's own statement descriptor is "NETFLIX INTL
BV AMSTERDAM". Same account, same amount, same day -- and nothing in the
engine knows they are the same thing. Creating it silently is how one
subscription ends up recorded twice under two names; linking it silently is
a guess about money, which §2.4 forbids. So it is held with
`review_reason = 'recurring_candidate'`, no expense is created, and the
observation is kept so the decision is auditable.

Every condition in `_shared/recurring-match.ts` exists to keep that queue
quiet, and the one that matters most is that the rule's OWN charge is never
ambiguous. If it were, every subscription payment would be queued every
month and the queue would be abandoned.

**One merchant key, not three.** Phase 6 had written its own normaliser,
which differed from the engine's -- two different ideas of "the same
merchant" in one app. All three implementations (the engine's TypeScript,
`recurrence.js`, and `public.normalize_merchant`) are now the engine's, and
two tests hold them together over one corpus: JS against TS in
`recurring-match.test.ts`, SQL against JS in `recurrence-schema.test.js`.
Transitively, all three agree.

**And the month arithmetic has the same treatment.** The engine needs the
next expected date and runs in Deno; rather than a second hand-written copy
of the clamping rules, it reads `public.recurring_expectations`, a view
built on `public.next_recurrence()`. A test drives that function and
`advance()` over a grid of month ends, leap years and interval counts and
fails if they ever part company.

### Phase 7 progress

**Order changed.** Phase 7 was taken before Phase 6 at the owner's
instruction: a central place to operate and monitor the system is worth more
than another source of transactions, and recurring expenses will be easier to
judge once their actual arrivals are visible.

**One screen, reached from the header.** Six panes — Status, Activity,
Coverage, Checks, Breakdown, Connect. The everyday spending screens are
untouched; this is deliberately a separate destination rather than a sixth
item in the tab bar competing with Add and Overview.

The imports, statements, Apple Pay and email sections **moved out of
Settings** into it. Operating the imports and monitoring them are the same
job, and splitting them across two screens meant seeing a problem on one and
going to look for the control on the other. The statement upload now sits
directly under the list of coverage gaps it fills. Settings keeps what an
everyday settings page is for: who you are, your accounts and cards,
categories and rates.

**Nothing on this screen is invented.** Every verdict comes from
`control-dashboard.js`, which is pure and unit-tested, or from a view. Where
a fact is missing it is RENDERED as missing — `not_configured`,
`never_used`, `cannot tell`, "no source recorded" — and never falls back to
the reassuring answer. A dashboard that shows green because it has no data is
worse than no dashboard: it is a reason not to look. A failed read says which
panel failed, so an empty panel is never mistaken for an all-clear.

**One ladder per question.** Gmail's health ladder already existed in
`sync-health.js` and Apple Pay's in the `apple_pay_health` view, both tested.
The module delegates to each and only renames the states onto a shared
vocabulary; a test runs every input through both paths to prove they cannot
drift. The only ladder defined in Phase 7 is the statement one, because
nothing else defines it — and statements have no schedule, so there is no
"late", only "a cycle has certainly closed and nothing was uploaded" at 45
days.

**`statement_imports` was built after all,** reversing the Phase 5 decision,
because Phase 7 gave it a job nothing else can do: "imported and empty"
cannot be told apart from "never imported" by looking at transactions. The
min/max of the lines that arrived understates coverage at both ends, and a
quiet month looks identical to a month nobody checked. It stays small — no
filename (bank exports are named after the account, so storing one would
write an IBAN into a row that exists only to hold a date range), no contents.
No UPDATE policy: a period either was imported or was not. DELETE is allowed,
because a misread period would otherwise claim forever that a month had been
checked.

Statement parsing now also reports **who said so**: CAMT.053's `FrToDt` and
MT940's `:60F:`/`:62F:` balance dates are the file's own declared period,
while a CSV can only offer the span of its rows. Coverage from an inferred
period is the weaker claim and the screen says which it has.

**`expenses.card_id` was added** so "spending by payment method" is real
rather than partial. `transaction_events` has carried the card since Phase 2;
it simply never reached the ledger row the app reads. A trigger refuses a
card belonging to a different account — without it, a Wallet name matching
the wrong card would attribute spending to the wrong person's card and nobody
would notice — and the column joins those a person's edit is remembered for.

**Two things are surfaced and neither acts.** *Unconfirmed transactions* are
provisional observations inside a period a statement covers that no settled
event confirmed; the last three days of a covered period are excluded because
banks book late, and anything already in the review queue is left out rather
than listed twice. *Possible duplicates* require DIFFERENT provenance — one
typed, one imported — because two rows of the same provenance are not
evidence of anything: identical purchases are real, and §2.4 forbids merging
them. On today's data that rule makes the view silent, which is the point: a
duplicate list that cries wolf on launch is never opened again.

**Five classes of money, never summed.** Spending, refunds, cashback, fees and
transfers are kept apart, with a sixth honest class — `credit` — for money
back whose kind nothing recorded. Calling that a refund or cashback would be
a guess, and a guess here moves a number on a dashboard.

### Phase 5 progress

**What was implemented, and the line that was not crossed.** Two formats are
implemented from their **published** specifications: CAMT.053 (ISO 20022) and
MT940 (SWIFT). No bank's CSV layout is implemented, because none is published.
Writing ABN AMRO's or Amex's column order from memory produces a parser that
looks finished, passes tests written against the same invention, and misreads
real money — so the four provider CSVs are named in `STATEMENT_FORMATS.md` as
needing real anonymised samples, with the anonymisation recipe.

They are not blocked in the meantime: a generic delimited reader detects the
delimiter and columns, **suggests** a mapping from the header names, and has a
person confirm it against the live file in the preview. ABN AMRO also offers
CAMT.053 and MT940 downloads, which need nothing at all.

`:86:` is deliberately not decoded into subfields. Dutch banks pack structured
data in there in their own undocumented ways; it is kept as a description
rather than taken apart by guesswork.

**The classifier's one deliberate omission.** `NTRF` and `NMSC` are absent
from the kind map. They are SWIFT's generic "transfer" and "miscellaneous"
codes and Dutch banks stamp `NTRF` on ordinary card payments — reading them as
a between-your-own-accounts transfer would quietly remove real spending from
every total. Only unambiguous codes (`NCHG`, `…-FEES`, `…-CHRG`, `CCRD-CWDL`)
plus the bank's own wording ("geldautomaat", "incasso creditcard") classify.
An ambiguous date is treated the same way: `01/02/2026` parses to **nothing**,
not to whichever of the two dates looked more likely.

**Preview, then commit — and the file is never stored.** The upload is read in
the browser, sent once, parsed in memory and dry-run through `reconcile()`.
What comes back is the counts (new / matched / duplicate / review / skipped)
and the normalised transactions. Confirming sends **those** back, so what is
written is exactly what was approved, not a re-parse of a file nobody saw. The
raw file is never written to storage, a table or a log, and nothing historical
is touched: an import only ever adds, upgrades a match, or holds for review.

**Statements are the only `settled` source**, which is the point of the whole
phase: a statement line matching an Apple Pay tap and a Wise email upgrades
that **one** expense instead of becoming a third copy of it. It still does not
overwrite a person's edit — `manual_overrides` outranks any source's
confidence, because the bank is authoritative about what it booked, not about
what it meant.

**Deviation from the plan.** No `statement_imports` table was created. The
plan wanted one for per-import reversibility, but storing a filename and
period alongside financial data earns its keep only if imports need undoing as
a unit — and with duplicate detection working, the failure it guards against
is a preview the person approved. Per-line reversal already exists through
`transaction_events`. Left out rather than built speculatively; it is additive
if Phase 7 wants it.

### Phase 4 progress

**The webhook.** `apple-pay-webhook`, deployed without JWT verification
because a Shortcut cannot present one. Authenticity is a per-person bearer
token, matched against a stored SHA-256 digest in constant time. The token is
32 bytes of pgcrypto CSPRNG, returned **once** by the function that mints it
and never stored in plaintext — a leak of `apple_pay_connections` must not
hand anyone a working credential.

One row per person, so Willem revoking his does not disturb Steffie's. There
is deliberately **no INSERT policy** on the table: rows are only ever created
by the SECURITY DEFINER function, which is what guarantees the token is
server-generated and never chosen by a client.

**Apple Pay enters at `observed`.** A tap is not a settlement. The headline
test is the one that proves the point end to end: a tap, then the Wise email
for the same payment an hour later, produce **one** expense, upgraded from
`observed` to `notified`, with both observations kept and linked to it.

**Verified vs assumed, kept explicit.** Apple publishes no field contract for
the Transaction trigger, so `apple-pay-core.ts` and `APPLE_PAY_SETUP.md` both
separate what Shortcuts documents from what has to be confirmed on a device.
The parser accepts several field names for each value and **refuses** what it
cannot read, with a reason the Shortcut displays — rather than assuming one
shape and failing on the first real tap.

**The currency rule has teeth here.** A Shortcut may hand over `$45.000` with
no code. Read as USD that is forty-five thousand dollars; read as COP it is
about ten euros. An ambiguous symbol is refused with a hint, and the phone's
region is deliberately never consulted: it says where its owner lives, not
what they just paid in, and a holiday is exactly when that gap appears.

**Idempotency without a device id.** When the Shortcut sends no id, one is
derived from a digest of (user, card, merchant, amount, second). Deterministic
on purpose: a retried POST reproduces it and completes the unfinished import
instead of creating a second expense. Two identical taps a minute apart still
differ, because the second is in the key.

**The four follow-up decisions, all implemented:**

* **`inbound-email` type error fixed**, and the real gap closed: CI now
  type-checks **every** `supabase/functions/*/index.ts` by glob rather than a
  hand-kept list. That file was left off the old list because it is not
  deployed, and duly drifted — a file nobody checks is a file that breaks
  quietly.
* **"Transfer sent" is parsed as a transfer**, with the transfer number as an
  external reference (the one Wise template that can be matched with no
  window and no tolerance). The recipient is matched against the household's
  own account labels; when it matches nothing, the event goes to the review
  queue rather than being guessed at, because calling it a transfer hides
  real money leaving and calling it spending counts a move between your own
  accounts as consumption.
* **Multi-currency cashback** becomes one transaction per currency, each
  keeping its own amount and currency, each with its own derived event id.
  `ParseOutcome` gained an optional `additional` list; every existing parser
  and caller is unaffected.
* **Manual creation from the review queue**, with three-part duplicate
  prevention: the button only appears while the event has no expense; the
  event is **claimed first** with a filter that only matches a row still
  waiting; and the expense is created only after that claim succeeded. The
  claim comes first deliberately — an expense created before it could be
  orphaned by losing the race, and an orphaned expense is money on the ledger
  nobody can trace. It is not offered for a reversal, whose amount is the
  shop's rather than the account's.

**Two migration hazards found and fixed**, both of the same shape: a
`create or replace view` cannot reorder columns, and a `drop constraint` /
`add constraint` pair in an older migration silently narrows a vocabulary a
newer one widened. Both only appear when migrations are re-run, which is
exactly what the replay test's second pass does. The view is now dropped and
recreated; the schema test replays **in order** from a given migration rather
than re-applying one in isolation.

**Still OFF.** `RECONCILE_ENABLED` is unset. The webhook refuses with a clear
message while it is, because Apple Pay has no legacy path: an `observed` tap
written by the old importer would look settled and the Wise email would
duplicate it.

**Not done, and cannot be here:** every real-device question in
`APPLE_PAY_SETUP.md`'s checklist. RUNBOOK's new top section consolidates every
remaining manual action into one list.

### Phase 3 progress

**The parser, written against real mail.** The file's own header forbids
inventing a template, so the four new ones were read from the live mailbox on
2026-12-09 before a line was written:

| template | wording | becomes |
|---|---|---|
| ATM withdrawal | "You withdrew 1,034,900 COP at …" / "And you used 277.33 EUR from your account." | `atm_withdrawal`, a transfer to cash |
| Refund | "OVpay refunded you 27.30 EUR." | `refund`, a negative expense |
| Cancelled payment | "Uber cancelled your payment of 1,565 KES." | a **reversal** — see below |
| Cashback | "You've received cashback for November." + the paid list | `cashback`, kept distinct from a refund |

`tests/wise-phase3-templates.test.ts` records the structure and invents the
merchants and amounts: nothing in this repository should carry a record of
what someone actually bought.

**Marketing is no longer a parser failure.** Wise sends newsletters from
`info.wise.com`, which `isWiseSender` accepts because it genuinely is Wise.
They were landing as `unparsed`, which is how "72 messages the parser could
not read" came to mean almost nothing. They are now `not_a_transaction`, and
`import_health` separates what needs a person from what does not.

**The cancellation is the one with teeth.** It states the MERCHANT's amount
("1,565 KES") and never says what returned to the account. Converting that at
today's rate would reverse a different number from the one that was taken, so
the engine finds the original purchase — matched on the merchant amount, the
only thing both mails agree on — and mirrors its own euro figure, negated.
The pair nets to exactly zero, the original row is untouched, and no
historical rate is recomputed. With no match it goes to the review queue
rather than being guessed at, and a purchase already reversed is never
offered twice.

**The decisions taken in this phase:**

* **ATM withdrawals are transfers to cash**, not consumption. This reverses
  what Phase 2 documented. The money has left the bank but has not been spent
  on anything yet; it is spent later, in shops that send no notification.
  Counting the withdrawal as consumption gets the running total right only by
  accident and gets every category wrong.
* **Cashback has its own spend effect.** It reduces the net total like a
  refund, but it is not a refund of anything — it is earned on a balance and
  belongs to no shop. Folding the two together would make "how much did that
  shop give back" unanswerable.
* **Refunds are negative expenses.** `expenses.amount_orig` has no positivity
  constraint, so every existing total, filter and chart subtracts them with
  no special case.

**Both paths are tested on the same messages.** The riskiest property of this
phase is not that the engine works; it is that the OLD path still behaves
exactly as it did, because that is what is running in production and the new
templates changed what the parser hands it.
`tests/phase3-import-paths.test.ts` runs every case twice, flag off and flag
on, and asserts both answers. With the flag off, a kind the legacy row cannot
represent is SKIPPED with a reason rather than flattened into spend — an ATM
withdrawal booked as consumption would be exactly the error the kinds exist
to prevent.

**The app.** Transfers are excluded from every total (dashboard, split,
budgets) and still shown in the list with a badge, because hiding money that
moved is worse than showing it. Negative rows render in green. Settings →
Imports holds the review queue and the import health list; the queue is
designed to be empty, and renders as a single reassuring line when it is.

**Dynamic rate pairs.** `household_rates` is now seeded from the two legacy
columns and is the source of truth for converting NEW transactions. Adding a
currency is two INSERTs (RUNBOOK step 11). Historical immutability does not
depend on this at all: every expense stores the `rate_used` that applied when
it was written, and nothing recomputes it.

**Still OFF.** `RECONCILE_ENABLED` is unset. RUNBOOK step 10 now has the full
switch-on procedure, a before/after table, the first-hour queries and the
rollback.

**Known, not fixed:** `supabase/functions/inbound-email/index.ts` fails
`deno check` on an unrelated `crypto.subtle.importKey` overload. It predates
this phase, is not in CI's check list and is not deployed — the Resend
webhook path is dormant. Left alone rather than touched in a phase that is
about something else.

### Phase 2 progress

**Done — `20261209160000_transaction_events.sql`:**

* `transaction_events` — every raw observation from every source. A Wise
  email, an Apple Pay tap and a statement line describing one purchase are
  three rows here and one row in `expenses`.
* `expenses.is_transfer` and `counterpart_account_id` — a credit-card
  repayment is excluded from spend, having already been counted when the card
  was used.
* `expenses.manual_overrides` plus the trigger that fills it. See below.
* `transaction_review_queue`, a `security_invoker` view over the events a
  decision was refused on.
* `confidence_rank()` in SQL, mirroring the TypeScript, so a hand-written
  repair cannot invert the ladder by accident. `migration-replay.test.js`
  asserts the two agree value by value.

**Done — `_shared/reconciliation.ts`, the pure engine.** The ladder of §2.3,
in order, first answer wins: source identity → `external_ref` → account +
amount + window **across sources only** → fuzzy → new. No AI, no clock it was
not handed, no database. 97 assertions drive it directly.

**Three decisions worth recording, because they are not obvious:**

1. **Cross-source matching is restricted to other sources.** Two identical
   events from ONE source are two purchases: that source already said so by
   giving them distinct ids, and nothing in matching should overrule it. This
   is the coffee case — two coffees a minute apart, same shop, same price —
   and getting it wrong deletes money from the ledger silently, which is
   worse than inflating it.

2. **The fuzzy layer never merges.** ROADMAP §2.3 originally had it link and
   flag; the requirement that followed was explicit that ambiguous matches go
   to a review queue *instead of* being merged. So a pre-authorisation that
   drifts from its settlement is stored, flagged `fuzzy_candidate`, and its
   candidate recorded in `suggested_expense_id`. Nothing is lost while it
   waits: the observation is recorded, only the ledger entry is pending.

3. **Where several candidates match equally**, the engine asks only when the
   answer matters. Candidates that are indistinguishable on everything that
   would be copied produce the same ledger whichever is chosen, so it chooses
   — deterministically, earliest first in a total order. Candidates that
   differ go to review.

**Manual corrections.** `expenses.manual_overrides` lists the columns a
PERSON has edited, appended by a database trigger rather than by a call site,
so the protection cannot be forgotten at a new one. The trigger tells a
person from the engine by `current_user`: PostgREST sets the role per request,
the engine runs as `service_role`, and anything else is treated as a person —
which errs the safe way, since a hand-written repair IS a manual correction.
The engine then refuses to write any column named there, whatever the
confidence of the event. A statement can still raise `verification` and fix
the columns nobody touched.

**Refunds.** `expenses.amount_orig` carries no positivity constraint
(verified against production), so a refund is a negative expense and every
existing total, filter and chart subtracts it with no special case. Phase 3
adds the parser templates that actually produce them.

**Deployed OFF.** `RECONCILE_ENABLED` is unset, so the Wise/Gmail import runs
exactly the path it ran before and every existing test passes unchanged.
Rollback is unsetting a variable; there is nothing to migrate back, because
every event row is additive and inert while the flag is off. RUNBOOK.md
step 10 has the switch-on procedure and the first-hour queries.

**Not in this phase, deliberately:** the review queue has no screen. That is
Phase 7's "the review queue is actionable (approve/merge/discard)", and
building a second one here would be work thrown away. Until then, acting on a
row is SQL — documented in RUNBOOK step 10.

**Carried from Phase 1, still open.** The `{usdPerEur, copPerEur}` pair still
computes `amount_eur` on every write. `household_rates` is still empty. Phase
2 touched the write path but behind a flag, so moving the rate lookup now
would have changed the OLD path's behaviour too — exactly what "Wise must
keep working at every point" forbids. It belongs with Phase 3's cutover.

### Phase 0 closure

**Live in production as of `f8ac4a4`:**

* All 19 migrations applied. `00000000000000_base_schema` was marked applied
  by hand and never executed, as intended.
* All six Edge Functions deployed.
* Retention jobs installed — the 7-day purge now actually runs.
* `create_household()` search_path fixed; invite codes now 128-bit.
* Steffie & WJ timezone set to `America/Bogota`. Future imports file on the
  correct local day.
* The obsolete Jim & Melissa household removed; no auth account deleted;
  Steffie & WJ's 1,229 expenses unchanged.

**Two deploy failures on the way, both benign and both the same cause.** The
workflow installs the Supabase CLI with `version: latest`, and an upstream
release added an interactive confirmation to `db push` and to
`functions deploy`. A GitHub runner has no terminal, so both exited 1
reporting "Nothing was changed" — and nothing was. Fixed with `--yes` in
PRs #12 and #13. **The CLI is still unpinned, so this class of break can
recur**; pinning it is a one-line change nobody has approved yet.

**THE ONE THING NOT DONE: the hourly Gmail sync is still not installed.**
`gmail_cron_health()` will still report `ready: false`. pg_cron and pg_net
are present, but both Vault entries are missing, so
`ensure_gmail_hourly_sync()` no-ops. It cannot be automated from a session:
it needs the plaintext `SYNC_CRON_SECRET`, which exists only as an Edge
Function secret and is not readable through any tool here. Until it is done,
every import is still a manual "Sync now" press.

**Known and accepted, not defects to re-investigate:**

* 54 historical expenses carry a `spent_on` one day later than the Bogota
  date of their Gmail receipt timestamp. Left unchanged by decision. The
  timestamps are delivery times, not transaction times, so a correction
  would swap one approximation for another.
* 72 unparsed messages; their raw bodies are now being purged on the
  intended 7-day policy. Phase 3 builds the refund / ATM / cashback parsers
  from new samples.
* `touch_updated_at()`, `gmail_sync_cron_schedule()` and
  `wise_transactions_default_transaction_id()` pin no `search_path`. All
  SECURITY INVOKER; low risk; not Phase 0 scope.
* The local replay runs PostgreSQL 16 in a cloud session while production
  and CI run 17. CI is authoritative.

### Phase 0 detail

Done:

* `00000000000000_base_schema.sql` — `households`, `profiles`, `expenses`, `budgets`. Creates **no policies** and **no blanket grants** on `profiles`/`households`: `20260729012421_multiuser.sql` drops every policy on those tables and owns the access model, so reconstructed policies would be OR'd with the real ones in production and widen access to financial data on the strength of a guess.
* `tests/fixtures/supabase-shim.sql` — the platform objects Supabase provides (roles, `auth` schema and `auth.uid()`, `extensions` + pgcrypto, the `supabase_realtime` publication). Test scaffolding; never applied to production.
* `tests/migration-replay.test.js` — 87 assertions. Applies all 18 migrations to a throwaway PostgreSQL, applies them again to prove idempotence, checks the schema against what the app uses, and drives `create_household()` end to end. CI sets `REQUIRE_DB=1` so it cannot silently skip.
* `.github/workflows/pr-checks.yml` — a `postgres:16` service plus `psql`.
* `20260713231102_groceries.sql` — four bare `create policy` and an unguarded `alter publication` made idempotent.
* `20260727214607_calendar.sql` — unguarded `alter publication` guarded.
* `20261208120000_create_household_search_path.sql` — see below.

Found by the replay, none of it previously visible:

1. **13 of 16 migrations could not be applied to an empty database.** Only the three cron migrations survived, and only by no-opping without `pg_cron`.
2. **Two migrations were not idempotent** — `groceries.sql` (bare `create policy`) and `calendar.sql` (unguarded `alter publication`). Both are repeatedly claimed idempotent in headers across this repo; nothing had ever tested it.
3. **`create_household()` is latently broken.** It calls `gen_random_bytes(6)` unqualified under `set search_path = public, pg_temp`, but `gen_random_bytes` is pgcrypto-only and Supabase installs pgcrypto into `extensions`. `20260804002220_email_import.sql` documents this exact trap, having hit it later; `multiuser.sql` predates the lesson. Latent because nothing calls it again until a **second** household is created. Fixed by widening the path rather than hardcoding `extensions.`, which would break the opposite layout.
4. **`guard_household_assignment()` blocks the `profiles.household_id` FK's own cascade.** Deleting a household that still has members raises `household_assignment_forbidden` whatever `on delete` action is set. Unobservable today — nothing in the app deletes a household — so it is documented, not "fixed".

**Production verification — done 2026-12-08.** The base schema was compared
against the live project with `supabase/inspect_schema.sql`. The
reconstruction was wrong in ten places and has been corrected; the repo now
produces a schema **identical to production** in all 41 columns (types,
nullability, defaults), every constraint, and all 19 tables. The only
remaining difference is the ordinal position of `profiles.color` versus
`preferred_currency`, which affects nothing. 22 assertions now pin these
facts so they cannot drift unnoticed.

What the reconstruction got wrong:

| | Reconstruction | Production |
|---|---|---|
| `budgets` | `id` + `created_at`, PK on `id` | **neither column**, PK is `(household_id, category)` |
| `expenses.rate_used/kind/payer/category` | nullable | all NOT NULL |
| `expenses.payer` | `smallint` | `integer` |
| `expenses.note` | no default | `DEFAULT ''` |
| `expenses.created_by` | `ON DELETE SET NULL` | **no action** (RESTRICT in effect) |
| `expenses` CHECKs | none | currency, kind and payer all checked |
| `households` name/invite_code/rates/source | nullable | NOT NULL with defaults |
| `profiles.display_name` | nullable | NOT NULL `DEFAULT 'Ik'` |
| `profiles.slot` | `smallint`, no check | `integer` with a 0/1 check |

One guess was right: `profiles.household_id` really is `ON DELETE SET NULL`.

#### Two defects the verification exposed

**A. Household invite codes are weak, and the code meant to fix that never
runs.** `households.invite_code` defaults to
`substr(md5(random()::text), 1, 8)` — 8 hex characters, 32 bits, from
`random()`, which is not a cryptographic generator. `create_household()` was
written to replace it with `encode(gen_random_bytes(6), 'hex')`, but only
`where invite_code is null or btrim(invite_code) = ''`. Because the default is
NOT NULL, that condition is never true and the strong value is never written.
The migration's own comment — *"Works whether or not the column has a
default"* — is exactly backwards.

The invite code is the only thing between a stranger and a household's
complete financial history.

This also explains why the Phase 0 `gen_random_bytes` search_path bug was
invisible in production: that call is never reached, so its absence never
raised. **The two defects were hiding each other.**

**B. Removing a custom category is broken.** `app.js:2896` runs
`db.from("budgets").select("id", { count: "exact", head: true })` inside
`removeCategory()`, but production `budgets` has no `id` column. PostgREST
rejects an entire request whose `select=` names a column that does not exist,
so `bud.error` is set and the function throws. Found by the schema diff;
confirmed by reading the call site, not by executing it against PostgREST.

Neither is fixed — both are behaviour changes needing a decision, not schema
capture.

#### Production facts, read directly via the Supabase MCP connector 2026-12-08

The connector gives read access to `cleeaaqyhmevacsfjawi` ("Project WJ"),
`ACTIVE_HEALTHY`, **PostgreSQL 17.11**. Note the version: the replay runs
16.15, so the function-body md5 comparison in `inspect_schema_deep.sql` may
differ for formatting reasons alone. The column and constraint comparison is
unaffected -- it reads `information_schema`, which is stable across versions.

| Fact | Value |
|---|---|
| Tables | 19, RLS enabled on every one -- matches the replay exactly |
| Expenses | 1,229 |
| Email ledger | 279 messages: 207 imported, **72 unparsed** |
| Households | **2**, not 1 |
| Profiles | 4 |

**The hourly Gmail sync has never existed.** `gmail_cron_health()` returns
`ready: false` with `cron_extension_installed: true`,
`net_extension_installed: true`, but `vault_url_configured: false`,
`vault_secret_configured: false` and `job_installed: false`. The extensions
were installed; the Vault bootstrap (RUNBOOK steps 3-5) never was. Every
import to date has been a manual "Sync now".

**The Gmail OAuth connection is healthy** -- enabled, active, no
`last_error`. The November breakage is resolved. `sync-health.js` reports
DELAYED only because no cron job exists to run it.

**72 of 279 messages (26%) are `unparsed`**, reason
`parser_awaiting_samples`, spanning 2026-08-17 to 2026-12-07, 14 of them in
the last 30 days. All RETRYABLE. These are the ATM-withdrawal, refund and
cashback templates seen in the live mailbox -- Phase 3 work, and a real gap
in the expense record today.

**There are two households, and the second changes two plans:**

| Household | Members | Expenses | Timezone | Invite code |
|---|---|---|---|---|
| Steffie & WJ | 2 | 1,229 | not set | 8 chars (weak) |
| Jim & Melissa | 1 | 0 | not set | 8 chars (weak) |

Both carry the weak 32-bit code. Jim & Melissa has **one open slot**, so an
invite may still be outstanding -- rotating that code could break someone
mid-signup, which is exactly the case `rotate_invite_codes.sql` step 1 flags.
And RUNBOOK step 7's warning now applies literally: with more than one
household, the timezone is not a single decision.

**Date discrepancy, assessed and NOT modified.** 54 of the 155 expenses
that carry `occurred_at` -- 35% of judgeable rows -- have a `spent_on` that
differs from the Bogota-local date of their timestamp. Every one is
`day_offset = -1`; none is `+1`, so the difference is uniform rather than
scattered. The span is 2026-08-26 to 2026-12-08 and all 54 came from
`source=wise`, `occurred_at_source=gmail_internal_date`. The other 1,074
expenses have no `occurred_at` (manual entries, and imports predating
`20260824100000`), so there is nothing to compare them against and they are
not counted.

READ THE SIGN CAREFULLY. The measure is
`(occurred_at at time zone 'America/Bogota')::date - spent_on`, so `-1`
means the Bogota-local date is one day EARLIER than the stored date -- i.e.
the stored date is one day LATE. An earlier revision of this file said
"filed one day early", which is backwards.

AND DO NOT TREAT THIS AS 54 KNOWN-WRONG ROWS. For all 54,
`occurred_at_source` is `gmail_internal_date`: the instant Gmail received
the notification, not the instant the card was used. Delivery lag means that
timestamp is itself an upper bound on the transaction time, so a "correction"
derived from it would be a second approximation replacing the first, not a
move from wrong to right. Only `wise_explicit` timestamps would be
authoritative, and none of these are. This is a reason to leave history
alone, not a backlog of repairs.

#### Deep schema inspection, completed 2026-12-08

Policies, grants, indexes, triggers, functions, publications and extensions
compared against a replay. **Triggers (12) and RLS policies (34) match
exactly.** Seven differences were found in indexes and publications; all are
now fixed in `00000000000000_base_schema.sql`, and a re-run shows indexes and
publications **identical**.

| Difference | Resolution |
|---|---|
| Repo invented `expenses_household_idx`, `expenses_spent_on_idx` (DESC), `profiles_household_idx` | Removed — production has none of them |
| Production has `expenses_household_date_idx (household_id, spent_on)` | Added |
| Production publishes `budgets`, `expenses`, `households` on `supabase_realtime`; no migration did | Added, guarded |

That last one was material: a rebuilt database would have had live sync on
calendar, groceries and categories but **not on expenses** — two phones
would have silently stopped seeing each other's spending.

Functions match on security type, volatility and pinned `search_path`,
except for the three not yet deployed (`generate_invite_code`,
`ensure_retention_jobs`, `retention_job_schedules`) and `create_household`,
whose `search_path` fix is in this branch. Noted but not changed:
`touch_updated_at()`, `gmail_sync_cron_schedule()` and
`wise_transactions_default_transaction_id()` pin no `search_path` in either
environment. All three are SECURITY INVOKER, so the risk is low; hardening
them is not Phase 0 scope.

**PostgreSQL version:** production runs 17.11. CI now pins `postgres:17` (was
16). The local replay in a cloud session stays on 16 — neither PGDG nor
Docker is reachable from that container — so the test prints a warning when
the major differs, and a local-only pass is weaker evidence than CI.

#### Retention jobs: exactly what they remove (Phase 0 item 5)

**`purge_expired_email_raw_content(p_limit integer default 5000)`**

Deletes **no rows**. Sets `raw_text`, `raw_html` and `raw_content_expires_at`
to NULL where `raw_content_expires_at <= now()`. Batched 5,000 per call with
`for update skip locked`.

* **Retention:** 7 days from receipt (`retentionExpiry()`,
  `email-import-core.ts:232`), and cleared **early** on a successful import
  (lines 373–375) — a message that parsed needs no diagnosis.
* **Import idempotency: NOT affected.** All four dedupe keys
  (`provider_message_id`, `rfc_message_id`, `external_ref`, `fingerprint`),
  plus `expense_id`, `status` and every extracted field, are untouched. A
  purged message still cannot be re-imported: layer 1 claims it by id.
* **Reconciliation: affected in one specific way.** Once a body is gone, an
  old message can no longer be re-parsed from the ledger. It would have to
  be re-fetched from Gmail, and the import window is 8 days.

**`purge_email_import_oauth_states()`**

Deletes rows: `where expires_at < now() - interval '1 day' or consumed_at is
not null`. These are single-use OAuth CSRF state tokens, not ledger records.
No effect on reconciliation or idempotency. One row in production.

#### THE 72 UNPARSED MESSAGES — Phase 3 priority, and a merge blocker

72 of 279 ledger messages (26%) are `unparsed` with reason
`parser_awaiting_samples`, spanning 2026-08-17 to 2026-12-07, 14 in the last
30 days. **None has a merchant or a currency extracted** — the parser bailed
before reading anything, which is consistent with a template it does not
recognise rather than a parsing error.

From the live mailbox these are the ATM-withdrawal, refund and cashback
notifications. **They must not be converted into expenses by default:**

* a **refund** is money returning — booking it as spend doubles the error;
* a **cashback** credit is not a purchase;
* an **ATM withdrawal** moves money between the account and cash in hand. It
  is a transfer, not consumption, and booking it as an expense double-counts
  everything later bought with that cash.

Each needs a deliberate `direction`/`status` decision in the Phase 2
confidence model, not a parser that merely extracts an amount.

**RESOLVED 2026-12-08 — no longer a blocker.** The owner decided not to
preserve the historical bodies: the priority is reliable processing going
forward, not recovering past emails. The retention job is therefore allowed
to purge on its intended 7-day policy, and the 58 already-expired bodies
will go on its first run. No fixtures are to be built from historical
personal financial data.

What that costs, stated plainly so a future session does not go looking:
the three missing templates cannot be reconstructed from the ledger after
that run. Phase 3 builds them from **new** samples captured as they arrive,
with fixtures written from those. The 72 ledger rows themselves survive --
only the bodies are cleared -- so their ids, dedupe keys, status and
retryability are all intact, and a future parser can still pick them up if
the message is inside Gmail's 8-day window at the time.

Outstanding, owner only:

* **Decide on defects A and B above.**
* **Merge PR #11**, and set the household timezone to `America/Bogota`.
* Open question #3: the retired Wise API code.
