# Tests

No build step and no dependencies: these run the exact `.ts` modules the Edge
Functions import, using Node's native type stripping (Node 22.6+).

    node --experimental-strip-types tests/categories.test.ts
    node --experimental-strip-types tests/import-core.test.ts
    node --experimental-strip-types tests/inbound-email.test.ts
    node --experimental-strip-types tests/gmail-import.test.ts
    node --experimental-strip-types tests/gmail-cors.test.ts
    node --experimental-strip-types tests/merchant-categorization.test.ts
    node --experimental-strip-types tests/import-retry.test.ts
    node --experimental-strip-types tests/gmail-discovery.test.ts
    node --experimental-strip-types tests/wise-templates.test.ts
    node --experimental-strip-types tests/transaction-time.test.ts
    node --experimental-strip-types tests/reconciliation.test.ts
    node --experimental-strip-types tests/reconcile-import.test.ts
    node --experimental-strip-types tests/wise-phase3-templates.test.ts
    node --experimental-strip-types tests/phase3-import-paths.test.ts
    node --experimental-strip-types tests/apple-pay.test.ts
    node --experimental-strip-types tests/statement-parsing.test.ts
    node --experimental-strip-types tests/statement-import.test.ts
    node tests/expense-display.test.js
    node tests/control-dashboard.test.js
    node tests/recurrence.test.js
    node tests/security-audit.test.js          # needs PostgreSQL — see below
    node --experimental-strip-types tests/recurring-match.test.ts
    node tests/control-dashboard-schema.test.js # needs PostgreSQL — see below
    node tests/recurrence-schema.test.js        # needs PostgreSQL — see below
    node tests/accounts.test.js
    node tests/i18n.test.js
    node tests/sync-health.test.js
    node tests/retention-jobs.test.js
    node tests/migration-replay.test.js     # needs PostgreSQL — see below
    node tests/accounts-backfill.test.js    # needs PostgreSQL — see below
    node tests/reconciliation-schema.test.js # needs PostgreSQL — see below

`categories.test.ts` covers the mapping layer: multilingual aliases, MCC codes,
resolution priority, deactivated household categories, and the guarantee that
an unknown value always lands on an existing app category rather than inventing
one.

`import-core.test.ts` drives `_shared/import-core.ts` — the provider-neutral
importer shared by every input method. It proves the rules that must hold no
matter where a transaction came from: household and payer slot resolved from
the database (never a payload, never defaulted), shared expenses with the
owner as payer, EUR conversion identical to `app.js`, EUR/USD/COP enforced,
declined/reversed/refund/incoming never imported, disabled household
categories not resurrected, and per-user isolation.

It also covers the authoritative-amount/merchant-metadata rules for
converted-currency imports (the Éxito Express example: deducted 19.76 EUR,
merchant charged 71,362 COP): the deducted amount is always what is stored as
`amount_orig`/`currency`, the merchant amount is retained separately in
`merchant_amount`/`merchant_currency` and flagged via
`had_currency_conversion` only when the two currencies genuinely differ, a
later household rate change never rewrites either stored figure, a
direct-currency payment (or one with no merchant amount at all) never
invents a conversion, and `createExpense` still creates exactly one expense
per transaction. `amount_authority` is asserted to be set unconditionally —
it records a fact of the `NormalizedTransaction` contract itself, not
something a caller opts into — while `source_provider`/`conversion_source`
are asserted to default to `null` when a caller (like every pre-existing
test in this file) does not pass them.

`inbound-email.test.ts` covers the inbound plumbing that does not depend on
any bank's template: Svix signature verification (tampering, wrong secret,
missing headers, replay via old and future timestamps, multi-signature key
rotation), alias resolution, sender authenticity including lookalike domains,
locale-aware money parsing (`45.000` → 45000, the Colombian 1000x trap), HTML
reduction, and fingerprint dedupe bucketing. It also covers the 7-day
retention layer: sanitisation removing scripts/styles/images/remote URLs and
redacting emails, card numbers and IBANs while KEEPING amounts, merchants and
references (the parse targets), the size cap, the exact 7-day expiry, and that
a non-matching message is recorded as `unparsed` without ever creating an
expense.

It also covers the one template implemented so far — the completed
card-payment email ("You spent 71,362 COP at Éxito Express." / "This used
19.76 EUR from your account.") — against both a plain-text and an
HTML-reduced fixture built from the same real anonymised sample: the deducted
account amount becomes the expense amount, the merchant amount is kept only
as metadata, no reference or date is invented, and mail that does not match
this exact template (declined/reversed/refunds, anything else) still falls
through to `unparsed` / `parser_awaiting_samples` rather than being guessed
at. An end-to-end case then runs that extracted transaction through
`import-core.ts` and asserts the resulting expense row: one expense created,
the deducted EUR amount stored as `amount_orig`, the merchant COP amount
stored separately, and `had_currency_conversion` true.

`gmail-import.test.ts` covers the Gmail half of the import path: base64url
decoding (including the multi-byte UTF-8 trap that turns "Éxito" into
"Ãxito" if the bytes skip TextDecoder), MIME walking across flat,
multipart/alternative and nested multipart/mixed structures with attachments
skipped, RFC 2047 encoded-word headers, the deliberately narrow Gmail search
(`from:(wise.com OR transferwise.com) newer_than:8d`, plus an optional
label — see `gmail-discovery.test.ts` for why it is domains, not one address),
message-list pagination, OAuth state/PKCE generation and the consent URL
(gmail.readonly only, `access_type=offline`, S256, consent forced on first
connect but not on reconnect), the token-endpoint error taxonomy — with
`invalid_grant` mapped to its own `reconnect_required` code rather than being
collapsed into a generic failure — and end to end: one completed Wise email
becomes exactly one shared expense with the connected user as payer, the
daily lookback overlap creates no duplicate, the same mail under two Gmail
ids still dedupes on `Message-ID`, an unparsed email creates no expense, one
malformed message does not stop the ones after it, one failing connection
does not stop other users, an expired access token is refreshed and a rotated
refresh token is honoured, and no token ever reaches the ledger.

It also has dedicated regression coverage for a real production incident: 14
production-shaped Gmail messages all reaching `email_import_messages` (not
zero — the exact symptom when the ledger-claim insert cannot match its unique
index; see `supabase/migrations/20260806211500_email_import_ledger_fix.sql`), a repeat run over the
same messages producing zero new expenses and all 14 counted as duplicates,
and — using a FakeDb that reproduces the exact failure mode being fixed — that
a broken claim path logs `stage=ledger_claim` plus a sanitised reason for
every one of the 14 (never the merchant, amount, subject, a token or
ciphertext), that the connection is not wrongly reported as failed for a
per-message problem, and that one failing message never stops the ones after
it.

The Wise parsing and expense rules are deliberately NOT re-tested there: both
adapters run the same `_shared/email-import-core.ts`, so those rules are
covered once, by `inbound-email.test.ts` and `import-core.test.ts`.

`gmail-cors.test.ts` drives the actual `Deno.serve` handler in
`gmail-oauth-start`, `gmail-sync` and `gmail-disconnect` — not a
reimplementation, the real callback each file passes to `Deno.serve()`,
captured via a stubbed `Deno.serve` — against a simulated CORS preflight and
real POST requests. It is regression coverage for a real bug: their
`Access-Control-Allow-Headers` omitted `apikey` and `x-client-info`, which
supabase-js's `functions.invoke()` always sends, so the browser silently
refused to send the POST after an OPTIONS that returned 200. It proves the
preflight response covers every header a real `functions.invoke()` call
sends, that a POST response carries the identical CORS headers (success,
missing-auth and wrong-secret cases alike), that a request with no
Authorization header — and one with a bearer token Supabase rejects — both
still get a 401 rather than silently proceeding, and that a genuinely
signed-in POST to `gmail-oauth-start` still returns a usable Google consent
URL with no secret in the response. Checked out against the pre-fix code, 33
of these assertions fail; against the fix, all pass.

`merchant-categorization.test.ts` drives `_shared/merchant-categorization.ts`
— the five-layer categoriser (household rule → existing global/keyword
mapping via `resolveCategory` → AI → `other`) that `email-import-core.ts`
calls for every Wise Gmail import. It proves priority order end to end: a
household's own learned rule beats every other source (and a rule pointing
at a category the household has since disabled is not resurrected — it falls
through to the keyword layer instead); `normalizeMerchant()` collapses
`UBER *TRIP` / `Uber BV` / `UBER COLOMBIA` onto the same normalized form
without merging genuinely different merchants like `Uber Eats`; the EN/ES/NL
keyword groups (transport, groceries, dining, subscriptions, entertainment)
each map every listed word to the same canonical category; an unrecognised
merchant reaches the AI classifier with exactly `{merchant, subject,
categories}` and nothing amount/currency/email-shaped; a low-confidence
(<0.85) or invalid AI reply is discarded in favour of `other`, at an exact
boundary check on `AI_CONFIDENCE_THRESHOLD`; a throwing, disabled, or hung AI
classifier never blocks categorisation, and `createAiClassifier`'s own
10-second `AbortController` timeout resolves to `null` rather than hanging;
a manually-taught household rule is picked up by later imports for the same
merchant without rewriting any historical expense already stored under the
old category; one household's rule never leaks into another's; and a broken
rule lookup still falls through to the keyword layer rather than failing the
import.

`import-retry.test.ts` is regression coverage for a real production incident:
a manual sync reported `messagesSeen: 39, duplicatesSkipped: 39,
expensesImported: 0` on a day the user had definitely made purchases.
`claimMessage()` treated ANY existing `(connection_id, provider_message_id)`
row as a duplicate without reading that row's status, so a row left at
`received` (a run that died mid-batch), `failed`, or `unparsed` blocked its
message from ever importing again. It pins the replacement rule — a message is
skipped only when a previous run genuinely imported it or deliberately and
terminally skipped it — across: the full retryable/terminal state table
(including that an unknown or future status is treated as terminal, never
retryable); first import; repeat import as a duplicate; failure before expense
creation; retry after that failure actually creating the expense; retrying
again being a duplicate with still exactly one expense; a row stuck at
`received` being recovered; an `unparsed` message importing once the parser
supports it; a declined transaction staying terminally skipped; an `imported`
row never re-importing even when `expense_id` is null (a deliberately deleted
expense is not resurrected); one bad message not blocking the ones after it;
the 39-message incident reproduced at scale and then becoming a clean no-op;
retry still working when the diagnostics migration has not been applied; and
an unreadable ledger failing closed rather than double-importing. Gmail ids are
production-shaped 16-character hex, and each message is a distinct amount so
the fingerprint dedupe layer is not what is being measured.

`gmail-discovery.test.ts` covers the layer before everything else: which
messages Gmail is even asked for. It is regression coverage for the third act
of a real incident — after the ledger-claim fix and the retry fix, a sync still
reported 39 seen / 39 duplicates / 0 imported on a day with real purchases,
with nothing stuck in the ledger. Nothing was failing because nothing was being
found: discovery asked for the single literal address `from:noreply@wise.com`
while the sender gate that runs afterwards (`isWiseSender`) has always accepted
any `wise.com`/`transferwise.com` address including subdomains, so a notice
from any other Wise address passed every check in the importer but was never
listed — leaving no ledger row, no failure and no counter.

It pins: the query covers exactly the domains `WISE_SENDER_DOMAINS` trusts (a
loop over that constant, so discovery can never again be narrower than
validation), stays sender-scoped and time-bounded, uses one `from:(a OR b)`
term rather than two ANDed terms that would match nothing, and never reaches
into Spam or Trash (a From header is trivially spoofable, so Gmail's own spam
classification is load-bearing). Then end to end against a fake Gmail that
actually honours the `from:` term: `noreply@wise.com` still imports; the same
notice from `no-reply@`, `notifications@`, `e.wise.com` and `transferwise.com`
now imports; **the same message under the old narrow query lists nothing and
reports zero failures, zero skips and zero duplicates** — proving the test is
meaningful and that the symptom was silent absence; Wise marketing mail is
discovered but rejected at the template gate with a ledger row rather than
vanishing; a lookalike domain is never listed and is independently refused by
the sender gate; today's message imports on the very next sync; a message
outside the lookback is excluded; and duplicate safety is intact — including
that the same transaction arriving from two different Wise addresses still
creates only one expense.

It also pins the PAGINATION contract, with more messages in flight than fit on
one page. Gmail returns at most `maxResults` ids per call plus a
`nextPageToken`; a loop that reads only the first page silently loses
everything after it, and because Gmail lists newest-first what it loses is the
oldest tail — which looks like "nothing new" rather than like a bug. Covered:
38 messages on a single page (the shape production is in), 250 across several
pages with every one listed and imported, the 101-over-a-100-page boundary, an
exact page boundary, and a deliberately low page cap that truncates — asserting
that truncation is REPORTED via `gmailMoreAvailable` rather than being
indistinguishable from a complete run. A final case pins the diagnostic that
separates the two failure modes: `gmailResultSizeEstimate === gmailMessagesListed`
means discovery is complete and the query is what is wrong, while
`estimate > listed` is the signature of a truncated fetch.

Finally it covers the read-only discovery diagnostic (`diagnoseDiscovery`):
the probe query is the exact literal `from:noreply@wise.com newer_than:2d`; a
healthy mailbox reports profile address, estimate, listed count, pages and ISO
newest/oldest dates; an empty result is reported plainly rather than as an
error, because an empty answer IS the finding; a token belonging to a different
mailbox reports `accountMatchesProfile: false` while case and whitespace
differences do not; an unknown stored address reports `null` rather than a
misleading `false`; and a dead token or missing credential is reported, never
thrown. The privacy contract is asserted directly: a body snippet planted in
the Gmail response cannot appear in the report, no message id or token leaks,
the field set is exactly the agreed list, `format=minimal` is used and
`format=full` never is, and the probe writes no ledger row and creates no
expense.

`wise-templates.test.ts` pins the real Wise card-payment template variants and
the accounting invariant, from four messages transcribed verbatim from the
reported mailbox (Uber, Tiendas D1, Golden Padel - Bold, DiDi). Wise sends at
least two wordings for the same transaction — `"from your account"` and
`"from your Wise account"` — and two subject shapes, with and without a
`Card payment:` prefix. The parser required the literal `"from your account"`,
so every message using the newer wording matched the `"You spent ..."` sentence
and was then discarded on the second one.

It covers each variant in plain text and as HTML-only mail; that the subject is
metadata only (an absent or even deliberately misleading subject does not change
the result); that the account qualifier is optional and not tied to the word
"Wise", while `"This used up your monthly allowance."` is still not mistaken for
a deduction; and that a message with no `"This used ..."` sentence is `unparsed`
rather than having an amount guessed. End to end it asserts all four import with
the deducted EUR as the authoritative amount and the COP kept as metadata.

It also pins two defects that only surfaced together with the template gap: a
retried row must not deduplicate against **itself** (the previous attempt's own
`rfc_message_id`, which used to turn a retryable row terminal on its first
retry) while a genuine cross-row duplicate is still caught; and the accounting
invariant — every message that reaches processing lands in exactly one of
imported / duplicatesAlreadyImported / terminalSkipped / dedupedAfterClaim /
unparsed / skipped / failed, with `unaccountedFor` proven able to *fail* on a
rigged 31-messages-no-outcome run, so the invariant is not vacuous.

`transaction-time.test.ts` pins which day an imported expense lands on, and
the hourly cron contract. `spent_on` used to be the UTC day of the SYNC clock,
because the Wise parser never produced an `occurredAt` and Gmail's
`internalDate` — already carried by the message adapter — was dropped before
reaching the importer. Two errors compounded: the expense landed on the day the
sync ran (which hourly syncing makes worse, and which a retry could move), and
it was the UTC day, so 23:40 in America/Bogota was filed under tomorrow.

It covers the precedence (`wise_explicit` > `gmail_internal_date` >
`sync_fallback`, with unparseable values falling through rather than winning);
that the calendar day is rendered in the household's zone, with the worked
Bogota example and the mirror-image Amsterdam case; that an unknown zone or an
invalid instant degrades to the UTC day instead of failing an import; that an
unconfigured household is byte-for-byte unchanged; that a retry weeks later
reproduces the ORIGINAL day and provenance; and that twelve consecutive hourly
runs produce exactly one expense whose date never drifts.

It also reads `20260824100100_gmail_hourly_cron.sql` directly and asserts the
schedule is exactly `0 * * * *` and appears once, that the installer
unschedules before scheduling (checked inside the function body, not the header
comment), that it no-ops rather than failing when pg_cron or the vault entries
are absent, that no secret is committed, that only `service_role` may reinstall
it — and that `config.toml` keeps `gmail-sync` at `verify_jwt = false` while
`scan-receipt` stays `true`.

`sync-health.test.js` drives `sync-health.js` — the pure module `app.js` uses
for the Gmail card's status badge and the Settings timezone field. Two rules
carry the weight: a dead OAuth grant is never reported as merely "delayed"
(waiting does not fix it), and "delayed" is measured from the last SUCCESS
rather than the last ATTEMPT, so an hourly job that fails silently every hour
cannot look healthy forever. It covers all four health states plus none /
disabled / awaiting, their priority order, the exact 2-hour boundary, and that
"next expected sync" is the top of the next hour (matching the cron) rather
than "last sync + 1h", including the day rollover at 23:40.

For timezones it covers IANA validation against `Intl` itself — so a zone the
field accepts is by construction one the importer can use — rejecting bare
offset syntax (`UTC+2`, `+05:00`) while still accepting the genuinely-IANA
`Etc/GMT+5`; and the rule that protects an established household: a stored
timezone always wins over the browser's, so opening Settings while travelling
never silently repoints an existing household's calendar days.

`expense-display.test.js` drives `expense-display.js` — the pure function
`app.js` uses to decide what an expense row's large/small amounts show. It
proves: a display currency matching the deducted amount shows that amount
exactly with the merchant amount as the secondary line; a display currency
matching the merchant amount shows *that* exactly instead, with the deducted
amount as secondary; a genuine third currency is the only case that calls the
app's normal EUR-based conversion; a stale/updated rate cannot affect the two
exact-match branches, because they never call the conversion function at all;
a direct (unconverted) payment and a plain manual expense both behave exactly
as they did before this module existed, with no secondary line when the
currencies already match.

`migration-replay.test.js` is the only test here that **executes** the schema
instead of reading it. It applies every migration to a throwaway PostgreSQL
database, applies them all a second time to prove idempotence, then asserts the
resulting schema holds what the app uses and that a household works end to end
through `create_household()`.

It needs a database: set `DATABASE_URL`, or run as root with a local cluster
(`pg_ctlcluster 16 main start`). With neither it SKIPS loudly — except when
`REQUIRE_DB=1`, which CI sets, so the one test that can catch a broken
migration can never become a silent vacuous pass.

Writing it found four things nothing else could: thirteen of sixteen
migrations could not be applied to an empty database at all (the base schema
was never committed); `groceries.sql` and `calendar.sql` were not idempotent;
and `create_household()` calls `gen_random_bytes` under a `search_path` that
cannot resolve it.

It also checks both directions of the PostgREST column hazard against that
live schema: every `select=` in `app.js` (the generalised regression test for
the `budgets.id` defect) **and** every column the Accounts screen writes.
`accounts.js` builds those rows in one place so this test can read their keys,
confirm each is a real column, and confirm an insert supplies every mandatory
one — a write has no `select=` for the first check to look at, and PostgREST
rejects the whole request either way.

`accounts-backfill.test.js` covers Phase 1. The backfill in
`20261209120000` runs once, at migration time, against data that is already
there, so replaying onto an empty database proves nothing about it. This test
applies every migration EXCEPT that one, seeds a household with a realistic
mix of imported and hand-typed expenses, and only then applies it — the order
production saw. It proves every expense ends up attributed, that imported rows
are `notified` rather than `settled`, that a second application is a no-op,
that a card can name the account that settles it but not one in another
household, and that adding a currency is a single INSERT. The strongest
assertion is a hash of every user-visible column of every row before and
after: this migration must not move a cent or a date. It then applies the
migrations that come *after* it — `20261209140000`, which adds cards and
per-household rates — onto that already-backfilled database, which is the
order production will meet, and checks that nothing moved and that two cards
on one account can belong to different people.

`accounts.test.js` drives `accounts.js`, the pure half of the Settings →
Accounts screen: validation, grouping, settlement candidates, and the rows the
screen writes. The rule carrying the most weight is that an unknown currency
produces `null`, never `1` — `app.js`'s old `perEur()` returned `copPerEur`
for anything that was not EUR or USD, so a code it had never heard of was
silently converted at the peso rate. It also pins what an archive is: a patch
containing `active: false` and nothing else, so no screen can quietly turn it
into a delete.

`i18n.test.js` ties the dictionaries to the code that reads them. `t()` falls
back to English and then to the raw key, so a missing Spanish string shows an
English sentence and a typo'd key shows `acc_err_label_length` on screen —
neither throws, so nothing else catches it. It asserts that every language has
exactly the same key set, that every literal `t("…")` in the browser scripts
resolves, and that every key the app *builds* at runtime resolves for every
value the source can produce: the account and card kinds come from
`accounts.js`'s own lists, and the error keys from the `errors.x = "y"`
assignments inside `validateAccount`/`validateCard`. Adding a validation code
without translating it fails here.

`reconciliation.test.ts` is the heaviest file here, and the two errors it
exists to prevent pull in opposite directions. **One** purchase seen by three
sources must become **one** expense — fail that and every total is inflated.
**Two** identical purchases must stay **two** expenses — fail that and the
ledger quietly loses money, which is worse, because nothing on screen looks
wrong. Two coffees bought a minute apart at the same café for the same amount
are the case that decides the design: the cross-source matching layer is
restricted to OTHER sources precisely because two identical events from one
source are two purchases, and that source already said so by giving them
distinct ids.

It asserts ordering independence by running every permutation of the inputs
through the same simulator and requiring an identical ledger — 6 orders for a
three-source purchase, 24 for the two-taps-two-emails case. A reconciliation
that depends on the order rows came back from the database is not
reconciliation; it is a race. It also pins the confidence ladder (a
notification must never reopen a settled row), the per-source fingerprint
policy of ROADMAP §2.4, transfer classification, the fuzzy layer going to
review rather than to a merge, and household isolation on every matching
layer including `external_ref`.

`reconcile-import.test.ts` covers the half that touches the database, against
a fake PostgREST that is deliberately strict about two real failure modes: it
enforces the `(source, source_event_id)` unique index, so the race it exists
to lose can actually be driven, and it rejects an unknown column on insert the
way PostgREST does. The case worth reading is crash recovery: the event row is
written BEFORE the expense, unlinked, so a crash between the two leaves
evidence the next attempt recognises as its own unfinished work and finishes —
rather than skipping the import (money lost) or repeating it (money doubled).
Resuming someone else's half-written event would double it too, so an unlinked
event is only adopted once it is older than `resumeAfterMinutes`, unless the
caller holds a per-observation lock and says so. The email importer does, via
its ledger claim.

`wise-phase3-templates.test.ts` covers the four templates Phase 3 added:
ATM withdrawal, refund, cancelled payment and cashback. Every wording in it
was read from the live mailbox before a line of parser was written — the
parser's own header forbids inventing a template, on the grounds that one
which looks finished and passes tests written against the same invention is
worse than one that admits it cannot read something. The *structure* is real;
the merchants and amounts are not, because nothing in this repository should
carry a record of what someone actually bought.

Two cases in it are worth knowing about. The cashback template reads a list
of amounts that sits directly above a list of percentages — `* 0.82 EUR`
then `* EUR: 1.2%` — so the section boundary is the whole safety of it;
reading one line further imports 1.20 EUR that nobody was paid. And the
cancellation states the merchant's amount only ("1,565 KES") and never says
what returned to the account, so it is emitted as a reversal for the engine
to match rather than converted at a rate that did not apply at the time.

`phase3-import-paths.test.ts` runs every one of those messages through
`importClaimedMessage` **twice**, with `RECONCILE_ENABLED` off and on, and
asserts both answers. The riskiest property of Phase 3 is not that the engine
works — it is that the old path still behaves exactly as it did, because that
is what production is running and the new templates changed what the parser
hands it. With the flag off, a kind the legacy expense row cannot represent
is skipped with a reason rather than flattened into spend; an ATM withdrawal
booked as consumption would be precisely the error the kinds exist to
prevent. The file also pins what each path's duplicate protection actually
is: the ledger claim on both, plus a unique index on the engine, which is
what makes a future source with no claim table safe.

`apple-pay.test.ts` covers everything a real device cannot be asked about
yet. Apple publishes no field contract for the Shortcuts Transaction trigger,
so the module accepts the shapes a Shortcut can plausibly produce and refuses
what it cannot read; the tests pin both halves of that, including a reason
for every refusal.

The assertions with the most weight are the currency ones. A Shortcut may
send `$45.000` with no code: read as USD that is forty-five thousand dollars,
read as COP it is about ten euros. Several tests exist only to stop someone
later "improving" the refusal into a locale lookup — the phone's region says
where its owner lives, not what they just paid in. The idempotency tests pin
the other half: the derived event id must be stable across a retry an hour
later, and must still differ for two identical taps a minute apart.

`statement-parsing.test.ts` covers the two published formats and the generic
delimited reader. The CAMT.053 and MT940 assertions are written from the ISO
20022 and SWIFT record structures, which is the whole reason those two are
implemented at all and no bank's CSV layout is: a parser invented from memory
looks finished and misreads real money. Several tests exist to stop that line
being crossed later — `NTRF` and `NMSC` must NOT be read as transfers (they
are SWIFT's generic codes, and Dutch banks stamp `NTRF` on ordinary card
payments, so reading them as a between-your-own-accounts transfer would
quietly remove real spending from every total), and `01/02/2026` must parse to
**nothing** rather than to either of the two dates it could be.

The delimited tests pin the half that is detection rather than knowledge: the
delimiter, a suggested mapping from header names, a separate debit column,
`1.234,56` against `1,234.56`, and a trailing minus. The mapping is a
suggestion the preview makes a person confirm, so the tests assert what is
suggested, not that any particular bank's header is understood.

`statement-import.test.ts` drives the function's two modes against a stubbed
database. The assertions that matter are the ones about money arriving twice:
a statement line matching an existing Apple Pay tap **upgrades that one
expense** to `settled` rather than becoming a second copy of it; a re-upload
of an overlapping period reports its repeated lines as duplicates and writes
nothing; and a line a person already corrected keeps the correction, because
`manual_overrides` outranks the bank's confidence — the bank is authoritative
about what it booked, not about what it meant. It also pins that the preview's
counts are the commit's behaviour (the commit writes back the transactions the
preview returned, so what lands is what was approved, not a re-parse of a file
nobody saw) and that nothing is ever written to storage, a table or a log.

`control-dashboard.test.js` covers the control centre's verdicts. Almost
every assertion in it is about honesty rather than arithmetic, because the
failure this screen can actually cause is not a wrong number — it is a green
light over missing data. So each absent fact is asserted to SAY it is absent
(`not_configured`, `never_used`, `unknown`) and never to quietly become
`healthy`; a state the SQL view does not define becomes `unknown` rather than
passing through; and a row that records no verification returns `null`, not
`manual`, because those are the difference between "nobody has checked this"
and "a person did".

It also pins the one-ladder rule. Email health is sync-health.js's answer
renamed, and a test runs every input through both to prove they cannot drift;
Apple Pay is the `apple_pay_health` view's own `state`, mapped. The only
ladder defined in the module is the statement one, because nothing else
defines it.

The breakdown tests exist for a single sentence: a card repayment must never
reach a spending total. The fixture is a household's real mix — purchases, a
refund, cashback, a Wise fee, a €500 Amex bill and a typed row with no
account — and the assertion with the most weight is that €500 appears in the
transfer line and nowhere near the net figure, because counting it would
count the purchases it pays for a second time.

`recurrence.test.js` covers subscription detection and the forecast. Three
things carry the weight, and only one of them is arithmetic.

The first is that **an expectation is not an expense**. The forecast objects
are asserted to have no `id`, no `amount_eur` and no `spent_on`, and then —
belt and braces — a list of forecasts is run through `netTotalEUR`, the same
function the dashboard totals real expenses with, and asserted to come back
zero. Concatenating forecasts onto real expenses must leave the total
unchanged. Double counting a subscription is therefore not something that has
to be remembered; it is something the data shape does not permit.

The second is that **false positives are the real failure**. A subscription
list containing the weekly groceries is a list nobody opens, so most of the
detection tests are about what is NOT detected: weekly groceries at the same
shop (regular, but the amounts wander), a repeated amount at no particular
interval, two occurrences rather than three, a run with one irregular gap in
it, two charges on the same day, and a credit-card bill — whose amount is
whatever happened to be spent, so an expected figure for it would be invented.

The third is **month arithmetic**. A subscription billed on the 31st is billed
on the 28th in February and on the **31st again** in March. `setMonth` gives
2 March, and a rule that drifts a day every cycle ends up expecting a charge
in the wrong month and crying wolf when it does not come. There are tests for
leap years and for the clamp coming back.

A price rise is tested as a thing that must be **surfaced**, not absorbed: a
run of 9.99 followed by a run of 13.99 is still one subscription, the expected
amount becomes the new price, and the old one is kept so the change can be
named rather than merely flagged. And a cancelled subscription is tested to
stop being a problem after three silent periods, because a list of real
problems that never empties is a list nobody reads.

`security-audit.test.js` is the only test here that checks the schema as a
WHOLE rather than one feature's guarantees, and it is written as a sweep
rather than a list of known names — so a table or function added next month
is covered the day it appears. A hand-kept list is a list that gets
forgotten.

It asserts that every table in `public` has RLS, that every view is
`security_invoker` (one that is not runs with its owner's rights and
silently bypasses the RLS beneath it — a cross-household leak), that every
function pins `search_path`, and that no function returning `trigger` is
executable by `anon` or `authenticated`. That last sweep is what found five
trigger functions the database linter had not named, including
`touch_updated_at` and `record_manual_expense_edits`.

It then does the end-to-end version: inserts a real expense, switches to
`anon`, and reads fifteen tables. Not "is the grant right" but "does an
unauthenticated client get anything", which is the only question that
matters — and it checks the row really is there for an authorised reader, so
the sweep cannot pass because the tables were empty.

`recurring-match.test.ts` covers the one question the reconciliation engine
asks about subscriptions: a charge it is about to record as new looks very
much like the payment an active rule is waiting for, except the merchant is
not the one the rule knows. Almost every assertion is about keeping that
queue QUIET — a review queue full of coincidences is one nobody opens, and
then the real ambiguity in it is missed too. The one that matters most is
that the rule's own charge is never ambiguous: if it were, every
subscription payment would be queued every month.

It also holds `recurrence.js`'s merchant key to the engine's TypeScript over
a corpus of accents, terminal numbers, smart quotes and punctuation. The SQL
copy is held to the JavaScript in `recurrence-schema.test.js`, so
transitively all three agree — which matters because two NEARLY identical
normalisers would mean the app held two different ideas of "the same
merchant", and a subscription could match an event the engine thought was a
different shop.

`recurrence-schema.test.js` proves what the comments in the migration only
claim. "Advisory only — no expense is created automatically from a rule" is
worth nothing as prose, so the test enumerates the table's triggers, searches
every recurrence-named function for a write to `public.expenses`, and checks
that no table of expected payments exists at all. It ends by asserting that
after creating, updating and dismissing rules throughout the file, the
expenses table is still empty. Those checks keep holding if somebody adds a
convenience trigger later.

It also covers the unique index's `coalesce`: a plain unique index treats
NULLs as distinct, so without it a household gets two rules for the same
account-less merchant and two alarms for one charge. And a month-based
cadence is rejected without a billing day, because a forecast with nothing to
anchor to is a guess.

`control-dashboard-schema.test.js` covers the half that lives in the
database. `statement_imports` has SELECT, INSERT and DELETE policies and
deliberately **no UPDATE**: a period either was imported or was not, and
editing the record afterwards would let coverage claim something that never
happened. DELETE is allowed because the opposite failure is worse — a
misread period would otherwise assert forever that a month had been checked.
The table is also asserted to carry no filename and no content-shaped column,
since bank exports are named after the account and storing one would write an
IBAN into a row that exists only to hold a date range.

The coverage tests turn on the distinction the table exists for: an import
that found **nothing** still counts as covered, while an account with no
import is absent from the view entirely rather than present with zeros. Gaps
are interior only (the span before the first statement is not a gap, and
reporting it would put a permanent unfixable warning on every account), and
an overlapping re-import — which is normal, statements repeat days — must
produce none.

`possible_duplicate_expenses` is tested mostly for what it does NOT say. Two
typed rows for the same amount on the same day are not flagged, because
identical purchases are real and ROADMAP §2.4 forbids merging them; the pair
that is flagged is one typed and one imported, which is the duplicate this
app actually produces. Because provenance must differ, the view is silent on
the 1230 historical rows — a duplicate list that cries wolf on launch is
never opened again.

`recent_imported_transactions` has a test for the 232 production rows that
predate the engine: they carry `source_provider` and `verification` and no
`transaction_events` at all, so an inner join would have reported that
nothing had ever been imported. And `expenses.card_id` is tested to refuse a
card belonging to another account — without that, a Wallet name matching the
wrong card would attribute spending to the wrong person's card and nobody
would notice.

`reconciliation-schema.test.js` covers what only PostgreSQL can promise: that
source-level idempotency is a unique index rather than a hopeful check, that
an event can never point at another household's expense (a foreign key cannot
express that, so it is a trigger, and an untested trigger is a comment), and
that `expenses.manual_overrides` is appended for a person's edit and NOT for
the importer's. It switches roles with `set role` to prove that distinction,
which is the entire mechanism behind "manual corrections are preserved". The
shim gives `service_role` BYPASSRLS to match production, verified against the
live project — without it the importer would look more restricted locally than
it is live, and a policy gap would pass here and fail there.

`retention-jobs.test.js` reads SQL rather than running it, the same way
`transaction-time.test.ts` asserts the hourly cron contract — there is no
Postgres here, and the shape of the file is exactly where the bug was. Both
purge functions shipped months ago and were correct; what was missing was any
live `cron.schedule()` for either of them, so the seven-day retention
`email_import.sql` promises was never enforced. The tests strip comments before
asserting, because a schedule that exists only inside a comment is the precise
failure being prevented. They also pin the two job names, their commands, the
staggered daily schedules, unschedule-before-schedule idempotence, that
`pg_net` and Vault are *not* required (unlike the Gmail job these make no HTTP
call, so demanding either would leave them uninstalled), that the installer
stays `security definer` with a pinned `search_path` and `service_role` as its
only grantee, and that the migration remains additive — no `drop`, no
`truncate`, no `alter table`, and no live statement touching
`gmail-hourly-sync`.

## Database-level verification

Run in the Supabase SQL editor. Each wraps itself in a transaction that ends in
`ROLLBACK`, so production data is never modified.

    supabase/verify_rls.sql                        -> VERIFICATION PASSED
    supabase/verify_provider_connections.sql       -> PROVIDER VERIFICATION PASSED
    supabase/verify_wise_transactions.sql          -> WISE LEDGER VERIFICATION PASSED
    supabase/verify_email_import.sql               -> EMAIL IMPORT VERIFICATION PASSED
    supabase/verify_expense_conversion_fields.sql  -> EXPENSE CONVERSION FIELDS VERIFICATION PASSED
    supabase/verify_gmail_import.sql               -> GMAIL IMPORT VERIFICATION PASSED
    supabase/verify_email_import_ledger_fix.sql    -> LEDGER CLAIM FIX VERIFICATION PASSED
    supabase/verify_merchant_category_rules.sql    -> MERCHANT CATEGORY RULES VERIFICATION PASSED

`verify_email_import.sql` additionally proves the retention contract: the
default expiry is seven days, the purge leaves unexpired content alone, an
expired purge clears the body while preserving ids, hashes, status, metadata
and the linked expense, the purge is idempotent, and neither the owner nor any
other user can read `raw_text`/`raw_html` or execute the purge.

`verify_expense_conversion_fields.sql` proves the six new `expenses` columns
exist and stay optional (a pre-existing plain expense gets
`had_currency_conversion = false` and no invented merchant amount), that a
Wise-style conversion row stores both exact amounts and the right flags, that
a simulated later household rate change leaves an already-stored row
untouched, and that exactly one expense exists per import (no double
counting). Verified on real PostgreSQL 16.

`verify_gmail_import.sql` proves the Gmail-specific database contract: an
OAuth state is single-use (a replay resolves to no user), expires, and is
bound to the user who started the flow; refresh tokens and PKCE verifiers are
unreadable by every client role including the row's own owner; the
`alias_token` shape constraint keeps a forwarding connection from existing
without an alias and a Gmail one from carrying a stray alias; Gmail message
ids dedupe per connection but not across users; and disconnecting takes the
credential and the ledger rows with it. Verified on real PostgreSQL 16.

`verify_email_import_ledger_fix.sql` proves the fix for a real production
incident where every inbound message failed at the very first ledger insert.
It reproduces the exact statement PostgREST issues for
`claimMessage()`'s `on_conflict=connection_id,provider_message_id` target —
confirmed, checked out against the pre-fix schema, to fail with "there is no
unique or exclusion constraint matching the ON CONFLICT specification" on
every attempt — and proves that with the fix applied: the claim lands a row,
re-claiming the same id no-ops rather than duplicating, the same id under a
different connection is still claimable, multiple `NULL` `provider_message_id`
rows still never collide with each other, and the other three dedupe indexes
(which are never targeted by an `on_conflict` upsert) are untouched and still
partial. Verified on real PostgreSQL 16, both against a fresh database and
after `email_import.sql`/`gmail_import.sql` have already been applied.

`verify_merchant_category_rules.sql` proves the household-learned-rule table:
a household can create and read its own rule; re-teaching the same merchant
updates the existing row in place rather than duplicating it; another
household can neither read, update, nor insert into the first household's
rows, but can freely create its own rule for the same normalized merchant
because the unique constraint is per-household; a second rule for the same
household+merchant is rejected as a `unique_violation`; the `anon` role has
no privilege on the table at all; and a blank or whitespace-only
`normalized_merchant` is rejected by a CHECK constraint. Verified on real
PostgreSQL 16, including a clean idempotent re-run of the migration and a
re-run of every pre-existing verify script above with no regression.
