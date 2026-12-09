# Where OurSpending actually stands

End of the eight-phase roadmap, 2026-12-09. Written to be read before the
first real month of use, and to be honest about the difference between
"built and tested", "built and switched off" and "built and never run
against a real device".

Verified against production (`cleeaaqyhmevacsfjawi`) on the date above, not
recalled from the code.

---

## The one number that has not moved

**1230 expenses, €35,401.19**, unchanged through all eight phases and every
deployment. No migration has rewritten a historical row, and none of them
could: every schema change has been additive.

---

## 1. Deployed and running

| | Evidence |
|---|---|
| **Gmail import, hourly** | 19 cron runs in the last 24h, 0 failures. Last success 19:00 today. Token live. 208 messages imported. |
| **Retention jobs** | Both ran on schedule this morning, 0 failures. Raw email content is deleted after 7 days; OAuth states after their expiry. |
| **The app itself** | Expenses, budgets, groceries, calendar, categories, currencies, accounts and cards. In daily use. |
| **The control centre** | 📡 in the header. Reads live data from six views. |
| **Statement parsing** | CAMT.053, MT940 and a generic delimited reader, deployed as the `statement-import` function. |

---

## 2. Deployed but switched OFF

**The reconciliation engine.** `RECONCILE_ENABLED` is not set, so imports
still take the pre-engine path. `transaction_events` has **0 rows**.

This is deliberate and was your decision at the end of Phase 2. It is also
the single switch that activates the most:

* ATM withdrawals as transfers rather than skipped mail
* refunds, cashback and cancellations as negative amounts and reversals
* cross-source matching, so one payment seen by two sources is one expense
* **statement import** — the commit path refuses to run without it
* ambiguous recurring matches reaching the review queue

Until it is on, Apple Pay taps are refused by the webhook and statement
commits return `reconcile_disabled`. Step 4 of `ACTIVATION.md`.

---

## 3. Built, but never run against the real thing

These work in tests and have never met the real world. They are not
"probably fine"; they are untested in the only way that counts.

| | What is unverified |
|---|---|
| **Apple Pay Shortcuts** | Apple publishes no field contract for the Transaction trigger. The parser accepts several plausible shapes and refuses what it cannot read, but **which fields a real iPhone actually sends is unknown**. `APPLE_PAY_SETUP.md` separates documented behaviour from assumption. Needs one real tap on each phone. |
| **The webhook over the wire** | Deployed with `--no-verify-jwt` (confirmed in the deploy log), but never called from outside this environment — the egress proxy here blocks the project's own domain. The in-app **Test the connection** button is the first real call. |
| **Statement imports from your banks** | The two published formats are implemented from their specifications and tested against fixtures built from those specifications. No real ABN AMRO, ICS, Amex or Wise file has ever been through them. |
| **Cross-source reconciliation on real data** | Proven in tests end to end. Never run on a real tap meeting a real email, because the engine is off. |

---

## 4. Known limitations

**Provider CSV layouts are not implemented.** ABN AMRO, ICS Mastercard,
American Express and Wise all import through the generic delimited reader,
which asks you to confirm the column mapping once per file. Dedicated
profiles need one real anonymised sample each — `STATEMENT_FORMATS.md` has
the recipe. ABN AMRO needs nothing at all if you download CAMT.053 or MT940.

**68 historical emails read as "awaiting samples".** They are Wise
newsletters from `info.wise.com`. The classifier was corrected in Phase 3
and newly-arriving newsletters are marked `wise_marketing` correctly (2 so
far), but the old rows keep the reason they were given at the time. They sit
in 📡 → Checks looking actionable and are not. Cosmetic; left alone because
you asked that historical rows not be investigated or rewritten.

**`:86:` in MT940 is not decoded into subfields.** Dutch banks pack
structured data in there in their own undocumented ways, so it is kept as a
description rather than taken apart by guesswork.

**The forecast is not converted between currencies.** A subscription billed
in USD is forecast in USD and shown alongside the EUR total rather than
added to it. Converting a future amount at today's rate would state a figure
you have never been charged.

**Expenses before Phase 7 have no `card_id`.** The column is new and null
for all 1230 historical rows, which is the honest value — those payments
really do predate any record of which card made them. "By payment method"
counts them and says how many it could not attribute.

**The inbound-email function is dormant.** It is deployed, type-checked and
tested, and nothing routes to it. Kept at your request; not activated.

**`pg_net` lives in the `public` schema.** Supabase's own default. Moving it
would break every cron job that calls an Edge Function over HTTP, which is
the hourly Gmail sync. Left where it is.

---

## 5. Known bugs

**None outstanding.**

Everything found during the eight phases was fixed in the phase that found
it; the list is in `ROADMAP.md`'s per-phase sections. The two found by the
closing audit — trigger functions callable over the REST API, and four
functions with a mutable `search_path` — are fixed in
`20261209280000_audit_hardening.sql` and now have a sweeping test that fails
if either class of mistake reappears.

---

## 6. Security review

Run against production on 2026-12-09.

| Check | Result |
|---|---|
| Row level security | **On for all 27 tables.** No exceptions. |
| Unauthenticated access | `anon` is **DENIED on every table** — not "returns zero rows", denied. It cannot even call `my_household()`. |
| Views | All 9 are `security_invoker`, so none bypasses the RLS beneath it. |
| `SECURITY DEFINER` functions | All 18 pin `search_path`. |
| Trigger functions | No longer executable by `anon` or `authenticated` (9 of them were). |
| Credential tables | 5 tables hold tokens, PKCE verifiers and OAuth state with RLS on and **no policies** — deny-all to every client role. Only `service_role` reads them. |
| Secrets on screen | The Apple Pay token is shown once, by the call that mints it; only its SHA-256 is stored. No view exposes a token, digest, hint or alias. |
| Duplicate prevention | Source identity and per-source fingerprints are **unique indexes**, not application checks. One recurring rule per merchant+currency+account, with a `coalesce` so a NULL account cannot produce two. |

Outstanding, and it needs you: **leaked-password protection is disabled** in
Supabase Auth. Step 3 of `ACTIVATION.md`.

---

## 7. Tests

**2502 assertions, 0 failures**, across 31 files. Zero dependencies, no
build step: Node's native type stripping runs the Edge Functions' own `.ts`
modules directly, and the browser's classic scripts are `require`d by the
same tests that the browser loads.

| Kind | What it covers |
|---|---|
| Pure logic | Matching, parsing, categorisation, recurrence, dashboards |
| Against real PostgreSQL | Every migration applied twice; RLS; triggers; views; the security sweep |
| End to end | A tap meeting an email meeting a statement, producing one expense |
| Browser | 171 checks in headless Chromium against the real `index.html`, with zero console errors |

Three tests exist specifically to stop a future change undoing a decision
that cost money to get right: `netTotalEUR` reading zero from a list of
forecasts, the three merchant normalisers being held to one another, and the
sweep that fails if any new table lacks RLS or any new view bypasses it.

---

## 8. Outstanding decisions

1. **Statement samples.** Worth sending anonymised ICS, Amex and Wise CSVs?
   ABN AMRO is better served by its own CAMT.053 download.
2. **Subscriptions and the split.** A confirmed rule carries its own
   shared/private setting now. Should a detected one inherit the split from
   the charges it was learned from, rather than defaulting to shared?
3. **Detection threshold.** Three occurrences. For a yearly renewal that
   means three years — lower it to two for yearly only?
4. **The 68 historical newsletters.** Leave them, or reclassify them in one
   statement so the Checks pane is clean? It touches no financial data.
5. **The dormant inbound-email path.** Keep, or remove? It is dead weight
   that still has to be type-checked and tested on every change.
