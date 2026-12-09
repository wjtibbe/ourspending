# Statement formats

What is implemented, what is not, and exactly what is needed to close the
gap. The short version: **two published standards are implemented from their
specifications; no bank's CSV layout is implemented, because none is
published and inventing one misreads real money.**

---

## Implemented

| Format | Source of truth | Status |
|---|---|---|
| **CAMT.053** (XML) | ISO 20022 published schema | Implemented. Element names (`Ntry`, `Amt`, `CdtDbtInd`, `BookgDt`, `ValDt`, `AcctSvcrRef`, `AmtDtls/CcyXchg`, `BkTxCd`) are the standard's own. |
| **MT940** (text) | SWIFT published record structure | Implemented. `:20: :25: :28C: :60F: :61: :86: :62F:`, including the `D`/`C`/`RD`/`RC` marks and the `//` reference split. |
| **Delimited** (CSV/TSV/semicolon) | — | Read generically: the delimiter and columns are **detected**, a mapping is **suggested** from the header names, and a person **confirms** it against a live sample in the preview. |

**`:86:` is not decoded into subfields.** Dutch banks pack structured data in
there in their own ways, none standardised, so it is kept as a description
rather than taken apart by guesswork.

### Why MT940's generic codes are ignored

`NTRF` and `NMSC` are SWIFT's generic "transfer" and "miscellaneous" codes,
and Dutch banks stamp `NTRF` on ordinary card payments. Reading them as
"a transfer between your own accounts" would quietly remove real spending
from every total — so the classifier ignores them and relies on the bank's
own wording ("geldautomaat", "incasso creditcard", "eigen rekening") plus the
unambiguous ISO codes.

---

## Not implemented — and what each needs

Each of these has its own column order, date format, decimal convention and
description packing. **None is published.** Writing one from memory produces
a parser that looks finished, passes tests written against the same
invention, and misreads real money.

They all work **today** through the delimited reader: upload the file, check
the suggested column mapping in the preview, confirm. A dedicated profile
only removes that one confirmation step.

| Provider | What is needed | Effort once it exists |
|---|---|---|
| **ABN AMRO** | One real `.TAB`/`.TXT`/CSV export, anonymised. ABN AMRO also offers **CAMT.053** and **MT940** downloads — **use those instead and nothing is needed at all.** | ~1 hour |
| **ICS Mastercard** | One real CSV export, anonymised. | ~1 hour |
| **American Express** | One real CSV export, anonymised. Amex's layout differs by country. | ~1 hour |
| **Wise** | One real CSV statement, anonymised. Wise's CSV carries the exchange rate and fee in their own columns, which is worth mapping properly. | ~1-2 hours |

### How to anonymise a sample

Keep the **structure**, change the **content**:

* Keep the header row **exactly** as the bank writes it — that is the part
  being read.
* Keep 5–20 data rows, including at least one of each: a card payment, a
  direct debit, an incoming amount, and (if the account has them) a foreign-
  currency payment and a cash withdrawal.
* Replace account numbers and IBANs with obvious fakes (`NL00BANK0123456789`).
* Replace merchant names with made-up ones, but **keep the shape** (same
  length pattern, same punctuation, same prefixes like `BEA, Betaalpas`).
* **Keep the amounts' formatting** (`1.234,56` vs `1,234.56`) and the dates'
  format exactly — those are the two things most likely to be misread.
* Amounts themselves can be changed, but keep at least one that distinguishes
  thousands from decimals (e.g. a four-figure amount).

Attach it to a message and I will add the profile. Nothing from a sample is
committed to the repository: tests are written with invented merchants and
amounts in the real structure.

---

## Where the upload is

**📡 (header) → Coverage.** It sits directly under the list of periods no
statement has covered, so the gap and the control that closes it are on the
same screen.

## The two things worth knowing before uploading

**Overlapping periods are normal.** Statements routinely repeat the previous
few days. Every line gets an idempotency key — the bank's own reference when
there is one, otherwise a digest of the facts — so a repeated line is
recognised and skipped. The preview counts them so you can see it happening.

**Nothing is stored.** The file is read on your device, sent once to be
parsed in memory, and never written to storage, a table or a log. The preview
hands back the normalised transactions; confirming sends those back, so what
gets written is exactly what you approved, not a re-parse of something you
never saw.

What *is* recorded, since Phase 7, is a single row saying which account was
imported, which period it covered, and how many lines did what — no filename,
no contents. That exists so the Coverage screen can tell "imported and
happened to be empty" apart from "never imported", which no transaction can
express. CAMT.053 and MT940 state their own period in their headers; a CSV
cannot, so its coverage is the span of its rows and the screen says so.

---

## Where a statement sits

Statements are the only `settled` source: the bank has **booked** these. That
places them at the top of the confidence ladder, so a statement line matching
an Apple Pay tap and a Wise email **upgrades that one expense** rather than
becoming a third copy of it.

It does not, however, overwrite anything a person edited. `manual_overrides`
protects those columns whatever the source's confidence — the bank is
authoritative about what it booked, not about what it meant.
