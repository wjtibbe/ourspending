# Multi-bank automation plan

Goal: every account imports **without manual action** — no CSV downloads, no
file uploads, no monthly ritual.

Target accounts:

| Account | Holder | Currency |
|---|---|---|
| Wise | me | multi |
| ABN AMRO payment account (debit card, NL) | me | EUR |
| Mastercard via International Card Services (ICS) | me | EUR |
| American Express NL | me | EUR |
| Bancolombia | partner (later) | COP |

---

## 1. The finding that shapes this plan

**No single mechanism reaches all five accounts.** This is not a limitation of
our code — it is where the Dutch market actually is:

* **PSD2 does not cover the credit cards.** Enable Banking's own Netherlands
  documentation states that credit card accounts, *explicitly including those
  issued by International Card Services B.V.*, are out of scope for PSD2 API
  access within ABN AMRO, and that as of June 2026 ABN AMRO has no concrete
  plans to expose card data via its PSD2 APIs. So the ICS Mastercard cannot be
  automated through the regulated route at all.
* **ABN AMRO's payment account is well covered** by PSD2 — Enable Banking lists
  a production `ABNAMRO` connector.
* **Amex is reachable only through non-regulated connectors.** Salt Edge lists
  an "American Express Web Banking" connector for NL credit cards, marked
  *non-regulated / direct* (i.e. not PSD2).
* **Colombia has no PSD2 at all.** Its Open Finance framework is voluntary
  (Decreto 1297 de 2022). Bancolombia publishes no personal-transaction API.

Therefore the plan builds **three ingest mechanisms behind one core**, and is
arranged so that adding a mechanism never touches the import core, the
categorizer, or the expense model.

| # | Mechanism | What makes it automated | Accounts |
|---|---|---|---|
| **A** | Notification email → deterministic parser | Existing hourly Gmail poll / inbound webhook | Wise, Amex*, Bancolombia* |
| **B** | PSD2 AIS aggregator pull | Scheduled fetch against a consented connection | ABN AMRO payment account |
| **C** | Non-PSD2 route (direct connector, statement email, or push bridge) | Varies — see §5 | ICS Mastercard, Amex if A fails |

\* conditional on verification in §7.

Mechanism A is already built and working. Mechanism B and C are new adapters.

---

## 2. The problem that is bigger than the connectors

The current model is **one email = one expense**. `expenses` has no account
dimension. The moment a second source is connected, the totals stop being
meaningful — and this has nothing to do with deduplication:

* Paying the **Amex bill** of €450 from ABN AMRO books €450 (the ABN debit)
  **plus** the 12 individual Amex purchases → €900 recorded, €450 spent.
* Same for the **ICS Mastercard** monthly collection.
* **Topping up Wise** from ABN AMRO looks like a €200 expense but is an
  internal transfer.

Three distinct problems, often conflated:

| Problem | Example | Current state |
|---|---|---|
| **Duplicate delivery** | The same Wise mail twice | Solved — four partial unique indexes on `(connection_id, …)` |
| **Cross-source duplicate** | Amex purchase arriving via both email *and* an aggregator connector | **Not** caught — the indexes are deliberately scoped per connection |
| **Internal transfer** | ABN → Wise top-up; ABN → Amex settlement | **No concept of it at all** |

Only the first is solved today. The other two need an account model, and
retrofitting one onto a populated `expenses` table is far more work than
putting it in before the connectors land. Hence phases 1–2 come first and
deliver no visible feature.

---

## 3. Target architecture

### 3.1 Accounts and transfers (new)

```sql
accounts (
  id, household_id, owner_user_id,
  institution,              -- 'wise' | 'abnamro' | 'ics' | 'amex' | 'bancolombia'
  kind,                     -- 'payment' | 'credit_card' | 'ewallet'
  label, currency,
  settles_to_account_id     -- credit cards point at the account that pays them
)

expenses.account_id
expenses.is_transfer              -- excluded from spend totals
expenses.counterpart_account_id   -- the other side, when internal
```

`settles_to_account_id` is what makes settlement detection deterministic
rather than heuristic: a debit from ABN AMRO whose amount and date match a
statement total on an account that declares ABN AMRO as its settlement account
is a transfer, not spend.

### 3.2 Generalise the ingest contract

`_shared/inbound-types.ts` already says the right thing:

> *"Nothing here mentions Resend, Gmail or Wise. An inbound provider implements
> `InboundAdapter`; a bank implements `TransactionEmailParser`."*

But the contract is not used polymorphically — `_shared/email-import-core.ts`
imports `wiseEmailParser` directly (lines 21, 219, 259, 348). And
`InboundAdapter` is email-shaped; an aggregator *pulls*. So add a second,
sibling contract:

```ts
export interface TransactionSource {
  readonly id: string;                      // 'wise_email' | 'abnamro_ais' | …
  readonly kind: "email" | "aggregator" | "statement";
  fetch(ctx: SourceContext): Promise<SourceBatch>;
}
```

A `SourceBatch` yields `NormalizedTransaction[]` plus the dedupe keys per item.
Everything downstream — claim, dedupe, retry state machine, categorization,
expense creation — stays exactly as it is.

### 3.3 Reuse the ledger, do not replace it

`email_import_messages` is email-shaped in its *columns* but its valuable parts
are generic: the four dedupe keys and the retry state machine with its test
suite. It already carries `source text not null default 'resend'`.

Widen it additively (`provider_message_id` = the aggregator's transaction id,
`external_ref` = the bank's end-to-end reference, `rfc_message_id` = NULL for
non-email sources — the partial indexes already tolerate that). Keeping the
table keeps ~1200 passing assertions meaningful.

### 3.4 Remove the three hard locks

| Lock | File |
|---|---|
| `provider in ('wise','revolut','paypal','stripe')` | `20260803034033_provider_connections.sql` |
| `provider in ('wise_email')` | `20260804002220_email_import.sql` |
| `buildWiseQuery()`, `INBOUND_ALIAS_PREFIX = "wise"` | `_shared/gmail.ts`, `inbound-email/index.ts` |

---

## 4. The limits of "fully automated" — state these up front

Two things cannot be engineered away. Better to design for them than to
discover them in production:

1. **SCA renewal, roughly twice a year, per PSD2 connection.** The EBA's
   amended RTS raised the renewal interval from 90 to 180 days and introduced
   a *mandatory* SCA exemption for AISP account access, applicable from
   25 July 2023. So ABN AMRO will require one re-authentication with your
   identifier about every 180 days. One tap, twice a year — not quarterly, and
   not avoidable.
2. **Bank-side fetch limits.** Unattended background access is commonly capped
   around four fetches per day. The current `0 * * * *` hourly cron is wrong
   for mechanism B and must become per-source scheduling.

Mitigation: `sync-health.js` already models seven connection states and
distinguishes "delayed" from "reconnect needed" — measured from last *success*,
not last attempt. Extend it with a `consent_expires_at` warning so the app
tells you a week in advance instead of silently going stale.

Non-regulated connectors (mechanism C) additionally break whenever the bank
changes its web login. Treat any C-route account as needing a monitored health
state, not as fire-and-forget.

---

## 5. The ICS Mastercard — the genuinely hard one

PSD2 is closed (§1). Three automated routes, in the order I would try them:

**C1 — Monthly statement email, parsed automatically.** ICS emails a statement
notification on a schedule. If the statement itself arrives as an attachment,
the existing email pipeline already delivers it; only attachment/PDF parsing is
new. Fully automated with zero recurring human action. Trade-off: monthly
granularity, so a purchase appears up to ~30 days late. Note that
`20260804002220_email_import.sql` currently guarantees *"attachments and binary
content never stored at all"* — extending this means revisiting that promise
deliberately, not by accident.

**C2 — Non-regulated aggregator connector.** Salt Edge's model includes direct
(non-PSD2) connectors and already lists one for Amex NL. Whether an ICS
connector exists is unverified — `saltedge.com` is blocked by this session's
network policy, so I could not read their coverage page. Real-time, but depends
on a third party scraping a bank portal, and on their pricing for a
two-person household.

**C3 — Push-notification bridge.** The ICS app sends push notifications. An
Android notification-listener forwarding them to the existing inbound webhook
gives real-time, third-party-free automation. Fragile, and limited to whatever
detail the push text carries — which may lack the merchant name.

C1 is the only one of the three I can promise will work. Recommend starting
there, and treating C2 as an upgrade if real-time matters.

---

## 6. Phases

Each phase ends with tests passing and nothing deployed. Phases 1–2 are the
foundation; 3–6 are independent of each other and can be reordered by whatever
§7 verification comes back first.

| Phase | Work | Visible result |
|---|---|---|
| **0** | Google OAuth consent screen → *In production* | Fixes today's weekly breakage. No code. |
| **1** | `accounts` table, `expenses.account_id`, `is_transfer`, `counterpart_account_id`, settlement detection + tests | None yet — the foundation |
| **2** | `TransactionSource` contract, parser registry (drop the hardcoded `wiseEmailParser`), widen the three CHECK constraints, widen the ledger | None yet — Wise still works identically |
| **3** | Amex email parser | Amex imports automatically |
| **4** | Bancolombia email parser (Spanish templates, COP) | Partner's account imports |
| **5** | PSD2 aggregator adapter + ABN AMRO connection, per-source scheduling, consent-expiry warning | ABN AMRO imports automatically |
| **6** | ICS Mastercard via the C-route that verifies | Last account automated |
| **7** | Resilience: re-activate the Resend inbound path as a Google-independent fallback; retention purge actually scheduled | Fewer silent failures |

Phase 2's registry change is what makes phases 3, 4 and 6 small. Done in the
wrong order, each parser means touching the import core again.

### A note on phase 7

Every email route currently depends on **one** Gmail OAuth grant. If it breaks,
Wise, Amex and Bancolombia stop together. `inbound-email/index.ts` is marked
INACTIVE but is fully written and tested:

> *"It is kept, unbroken and still tested, because it is the only adapter that
> works for a mailbox the app cannot poll — and because rollback should be a
> redeploy rather than a rewrite."*

A Gmail filter forwarding to `<token>@inbound.<domain>` has **no token that can
expire**, and it lets the partner's Bancolombia mail arrive without granting
this app OAuth access to her mailbox — she sets one forwarding rule. With
multiple mailboxes and five banks, the cost/benefit that pointed at Gmail
polling in August points the other way.

Cost: an inbound domain, MX records, Resend.

---

## 7. Verify before building

Each of these changes a phase from days to weeks, or decides which route to
take. None can be answered from this container.

| # | Question | Where | Decides |
|---|---|---|---|
| 1 | Does Amex NL offer **per-transaction email** alerts? | Amex account → Alerts / Meldingen | Phase 3 is mechanism A (1 day) or C (1 week) |
| 2 | Does Enable Banking's **restricted mode** actually work for a private person, and is ABN AMRO live? | Enable Banking sandbox | Phase 5 feasibility. A third-party tracker listed the ABN AMRO connector as *unavailable* on 19 Oct 2026 while Enable Banking's own changelog lists it — unresolved contradiction |
| 3 | Does ICS **email the statement as an attachment**, or only a "log in to view" notice? | Last ICS statement mail | Whether C1 works at all |
| 4 | Does any aggregator have a working **ICS** connector? | Salt Edge / other coverage pages | Whether C2 beats C1 |
| 5 | What does Bancolombia's **purchase notification** mail look like? | Partner's mailbox, one real example | Phase 4 parser |

Questions 1, 3 and 5 need one screenshot each. Question 5 can wait.

---

## 8. What this plan deliberately does not do

* **No scraping of ABN AMRO's own portal.** App-based authentication with a
  hardware identifier makes it impractical, and it would breach their terms.
* **No becoming our own TPP.** An AISP licence plus eIDAS certificates is not
  proportionate to one household.
* **No AI parsing of notification mails.** The parsers stay deterministic, as
  `TransactionEmailParser` requires: no network, no model. A misread amount is
  worse than an unparsed mail, and `unparsed` is already a retryable state.

---

## 9. Sources

Claims above that came from outside this repository:

* Enable Banking — [Netherlands market specifics](https://enablebanking.com/docs/markets/nl/) (ICS/credit cards out of PSD2 scope at ABN AMRO), [core docs](https://enablebanking.com/docs/core/latest) (production NL connectors), [March 2026 changelog](https://enablebanking.com/blog/2026/04/08/enable-banking-changelogmarch-2026) (card access still being negotiated), [June 2026 changelog](https://enablebanking.com/blog/2026/07/08/enable-banking-changelog-june-2026)
* EBA — [final report on the amended RTS on SCA & CSC](https://www.eba.europa.eu/sites/default/files/document_library/Publications/Draft%20Technical%20Standards/2022/EBA-RTS-2022-03%20RTS%20on%20SCA&CSC/1029858/Final%20Report%20on%20the%20amendment%20of%20the%20RTS%20on%20SCA&CSC.pdf) (90 → 180 days, mandatory AISP exemption); [Projective Group summary](https://www.projectivegroup.com/psd2-alert-authentication-period-for-account-information-services-extended-to-180-days/) (25 July 2023 implementation date)
* [Fintable coverage, ABN AMRO via Enable Banking](https://fintable.io/coverage/banks/Netherlands/31443004_abn-amro-business-and-personal) — listed unavailable 19 Oct 2026
* GoCardless Bank Account Data closed to new signups since July 2025 — [Actual Budget](https://actualbudget.org/docs/advanced/bank-sync/gocardless/), [Firefly III](https://docs.firefly-iii.org/how-to/data-importer/import/gocardless/)
* [ICS Card Alerts](https://nl.app.icscards.nl/abnamrogb/abnamrogb-customer-service/your-data/card-alerts-notifications-about-your-transactions) — SMS only, paid, large/online transactions
* [ABN AMRO payment alerts](https://www.abnamro.nl/nl/prive/betalen/betaalalerts/index.html) — app push, not email
* Amex transaction alerts in other markets: [Australia](https://www.americanexpress.com/en-au/customer-service/account-management/faq.card-alerts.html), [Canada](https://www.americanexpress.com/ca/en/security/alerts-and-notifications); [NL page](https://www.americanexpress.com/nl/cards/informatie/push-notificatie.html) mentions push only
* [Belvo — Colombia banking aggregation](https://developers.belvo.com/docs/banking) (Bancolombia transactions)
* [Open Banking Tracker — Colombia](https://www.openbankingtracker.com/country/colombia), [Bancolombia APIs](https://www.openbankingtracker.com/provider/bancolombia/apis)
* Wise retired SCA request signing for personal accounts — [we-promise/sure#3944](https://github.com/we-promise/sure/issues/3944)

Two sources could not be read directly: `saltedge.com` and
`openbankingtracker.com` are outside this session's allowed network domains, so
the Salt Edge connector claims (Amex NL direct connector, possible ICS
coverage) and the Colombia regulatory status come from search results rather
than the pages themselves. Both are flagged as unverified where they matter.
