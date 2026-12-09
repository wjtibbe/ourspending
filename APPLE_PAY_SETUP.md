# Apple Pay via iPhone Shortcuts

This is the only source that knows about a purchase **as it happens** — before
the bank emails, and long before a statement. It is also the least reliable,
because the phone saw a tap and not a settlement. So it enters the
reconciliation engine at `observed`, the bottom of the confidence ladder, and
a later Wise email or statement line **upgrades the same expense** rather
than creating a second one.

Each person gets their own token, revocable independently. The household
shares a ledger; it does not share credentials.

---

## Verified vs assumed

This distinction matters more here than anywhere else in the project, because
Apple publishes no field contract for the Transaction trigger. A parser built
on an assumed field looks finished and fails on the first real tap.

### Verified — documented Shortcuts behaviour

* A **personal automation** can be triggered by **Transaction** on iOS 17 and
  later, for a chosen card, and can be set to **Run Immediately** without
  asking first.
* **Get Contents of URL** can POST a JSON body with custom headers. That is
  the whole transport this needs.
* Shortcuts provides **Current Date** and dictionary/text actions to build a
  body.

### Assumed — must be confirmed on a real device

These are the open questions. Nothing in the code depends on a particular
answer; the parser accepts several shapes and **refuses** anything it cannot
read, with a reason it sends back for the Shortcut to display.

1. **Which fields the Transaction trigger exposes**, and under what names.
   Reports vary between iOS versions.
2. **Whether a merchant name is available at all**, or only the card. The
   webhook accepts a payment with no merchant — the card still identifies the
   account — so this is a quality question, not a blocker.
3. **How the amount arrives**: a formatted string (`€12,50`, `COP 45.000`) or
   a number, and whether a currency ever comes with it.
4. **Whether the automation fires for every payment type** — in-store taps,
   in-app purchases, Safari, Apple Watch. Treat only what you have actually
   seen arrive as supported.

> The project deliberately does **not** claim that Apple Pay captures physical
> card payments, online purchases or Watch transactions. Confirm each on the
> device before relying on it.

---

## Before you start

In OurSpending: **Settings → Accounts & cards**, give each card its **Apple
Wallet name** — the name Apple Pay shows for it. This is the entire mapping
from a tap to an account. Without it a payment still arrives and is still
recorded, but it cannot be attributed, and the engine holds it for review.

The name must be unique across the whole project, which is enforced by the
database: two accounts claiming the same Wallet card would make the mapping
ambiguous.

---

## Setting it up on the phone

**📡 (header) → Connect → Apple Pay** in OurSpending shows these steps on the device
itself, with the URL and body ready to copy. Do it there rather than from
this file — typing a 64-character token by hand is how setup goes wrong.

1. Tap **Set up Apple Pay on this phone**. The token appears **once**. Copy
   it now; only its SHA-256 is stored, so it can never be shown again.
2. In **Shortcuts → Automation → New**, choose **Create Personal
   Automation**, then **Transaction**.
3. Pick the card, set **Run Immediately**, turn **Notify When Run** off.
4. Add **Get Contents of URL**, paste the address, set **Method: POST**.
5. Add a header `Authorization` with value `Bearer ` followed by the token.
6. Set **Request Body** to **JSON** and build:

```json
{
  "amount": "12.50",
  "currency": "EUR",
  "card": "Wise Card",
  "merchant": "Shortcut Input"
}
```

Use the automation's own values wherever it offers them. Where it does not,
fixed text is fine — a card name that is always the same is still correct,
because the automation is per card.

7. Back in OurSpending, tap **Test the connection** while the token is still
   on screen. It proves the token and the URL work and records nothing.

### Alternatives to the Authorization header

If the header is awkward to set up, the token is also accepted as
`X-OurSpending-Token`, or as `?token=…` on the URL. A setup step people get
wrong is a setup step that does not happen.

---

## The currency rule

**Always send a three-letter currency code.**

A `$` on its own means USD, COP, CAD, AUD, MXN and more. Read as USD, a
Colombian `$45.000` is forty-five thousand dollars; read as COP it is about
ten euros. The webhook **refuses** an ambiguous symbol and tells the Shortcut
why, rather than guessing — and it does not look at the phone's region
either, because that says where its owner lives, not what they just paid in.

Unambiguous symbols (`€`, `£`, `₹`, …) are accepted on their own.

---

## What the webhook answers

| Code | Meaning | Does retrying help? |
|---|---|---|
| 200 | Recorded. | — |
| 400 | The payload cannot be read (`missing_amount`, `ambiguous_currency`, `missing_card`, `bad_timestamp`). Each carries a `hint`. | No — fix the Shortcut. |
| 401 | No token, or an unknown one. | No. |
| 403 | The connection is switched off. | No. |
| 409 | The account is not set up in a household. | No. |
| 503 | Temporary: the engine is off, or a write failed. | **Yes.** |

A retry is safe. The device's event id — or a deterministic digest of the
payload when it sends none — is the idempotency key, so a retried POST
completes an unfinished import rather than creating a second expense.

---

## Health

**📡 → Connect → Apple Pay** shows one of:

| State | Means |
|---|---|
| Working | A payment arrived recently and nothing failed. |
| Not finished | A token exists but **no payment has ever arrived** — the Shortcut was probably never completed. |
| The last attempts failed | Something is wrong; the error is shown. |
| Nothing for a while | No payment for 30 days. Could be fine. |
| Switched off | Disabled in the app. |

"Not finished" is the state worth naming: a token nobody ever used looks
exactly like a healthy one unless you say so.

---

## Revoking

**Issue a new token** replaces the old one in the same statement, so the old
one stops working immediately. Use it if a phone is lost. The Shortcut on the
remaining phone needs the new token.

**Switch off** keeps the token but stops accepting payments — useful for
pausing without redoing the Shortcut.

Neither affects the other person's connection, and neither deletes any
history.

---

## Real-device checklist

Nothing below can be settled without an iPhone. Work through it once and
record what you see.

- [ ] The Transaction trigger exists and offers the right card (iOS 17+).
- [ ] **Test the connection** returns success from the app.
- [ ] One real tap arrives: the Apple Pay state becomes **Working**.
- [ ] The expense appears with the right amount and currency.
- [ ] It is attributed to the right account (the Wallet name matched).
- [ ] When the Wise email for the same payment arrives later, the expense is
      **upgraded** and no second expense appears.
- [ ] A foreign-currency payment arrives with the right currency, not the
      phone's.
- [ ] Which payment types actually fire: in-store, in-app, Safari, Watch.
- [ ] Which fields the trigger really exposes — update the body if the
      merchant or amount can come from the automation itself.
