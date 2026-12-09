# Activation checklist

Everything that needs a person, in order. About 25 minutes in total, spread
over two sittings (the phones can wait).

Nothing here touches a historical transaction. Every step is reversible, and
step 3 is reversible by deleting one secret.

---

## 1. Accounts and cards — app, ~10 min

**Settings → Accounts & cards.** An account is what an imported payment gets
attributed to, so nothing downstream works properly until these exist.

| Add | Type | Currency | Owner | Then |
|---|---|---|---|---|
| Wise | E-wallet | EUR | Shared | Already exists as "Wise Email" from the Phase 1 backfill — rename it rather than adding a second. |
| ABN AMRO | Bank account | EUR | Shared | — |
| **Cash** | **Cash** | EUR | Shared | **Required.** See step 2. |
| ICS Mastercard | Credit card | EUR | whoever holds it | Set **Paid off from** — step 2. |
| American Express | Credit card | EUR | whoever holds it | Set **Paid off from** — step 2. |

Then **＋ Add card** under each account that has one:

- Name it (e.g. "Willem's debit card"), set **Belongs to** — this is what
  splits spending between the two of you.
- Last 4 digits are optional; they only help you tell two cards apart.
- **Apple Wallet name** — needed for step 4. It is the name Apple Pay shows
  for that card. You can come back and add it later.

---

## 2. Cash and settlement — the two that are easy to miss

**Cash account.** An ATM withdrawal is not spending: the money has left the
bank but has not been spent on anything yet. It moves to your Cash account,
and the spending is recorded when it actually happens. Without a Cash
account the withdrawal is still excluded from spend — it just records no
destination.

**Paid off from**, on each credit card. Set it to the ABN AMRO account. This
is what lets the monthly card bill be recognised as a transfer instead of
being counted as spending **a second time**, on top of the purchases it pays
for. It is the single most expensive thing to get wrong on this screen.

**Check:** each credit card should now show `↳ Paid off from ABN AMRO` under
its name.

---

## 3. Switch the reconciliation engine on — dashboard, ~2 min

**a.** Record today's numbers first. Supabase → SQL Editor:

```sql
select count(*)                            as expenses,
       round(sum(amount_eur), 2)           as total_eur,
       count(*) filter (where is_transfer) as transfers
  from public.expenses;
```

**b.** Supabase → **Project Settings → Edge Functions → Secrets**:

```
RECONCILE_ENABLED = 1
```

Only `1` and `true` count. A typo leaves the old path running.

**c.** Redeploy the functions, or wait for the next deploy.

**d.** Within the hour, check:

```sql
-- What the engine decided.
select source, kind, match_method, needs_review, review_reason,
       expense_id is not null as linked, occurred_at
  from public.transaction_events order by created_at desc limit 20;

-- Anything it would not decide alone.
select * from public.transaction_review_queue;

-- Nothing historical moved: same as (a), plus what genuinely arrived since.
select count(*) as expenses, round(sum(amount_eur), 2) as total_eur
  from public.expenses;
```

**What changes:** mail that was being *skipped* starts producing ledger rows
— ATM withdrawals as transfers, refunds and cashback as negative amounts,
cancellations as reversals, Wise fees as their own small expenses. Your
totals will move, correctly. Only mail arriving **after** the flag is set is
affected.

**Rollback:** delete the secret, redeploy. Nothing to migrate back.

---

## 4. Apple Pay — each phone, ~5 min

Do this on the phone itself: tap **📡** in the header → **Connect** →
**Apple Pay**, which shows the steps with the URL and body ready to copy.

1. **Set up Apple Pay on this phone** → copy the token. **Shown once.**
2. Shortcuts → Automation → New → **Create Personal Automation** →
   **Transaction**.
3. Pick the card. **Run Immediately** on, **Notify When Run** off.
4. **Get Contents of URL** → paste the address → **Method: POST**.
5. Header `Authorization` = `Bearer ` + your token.
6. **Request Body: JSON** —

```json
{ "amount": "12.50", "currency": "EUR", "card": "Wise Card", "merchant": "…" }
```

Use the automation's own values where it offers them. **Always send a
three-letter currency code**: a bare `$` could be dollars or pesos, and
OurSpending refuses it rather than guessing.

7. Back in the app: **Test the connection** while the token is still on
   screen. It records nothing.

Then repeat on the second phone, with that person's **own** token. The two
are independent — revoking one does not touch the other.

Detail and the real-device questions: `APPLE_PAY_SETUP.md`.

---

## 5. One real payment, and the duplicate check

This is the test that matters, because it is the only one that proves the
pieces work **together**.

1. Pay something small with Apple Pay on a Wise card.
2. **Within a minute:** the expense appears, and 📡 → **Status** shows Apple
   Pay as **Working**.
3. **Within the hour:** the Wise email arrives and is imported.
4. **Check there is still ONE expense for that payment**, not two.

```sql
-- Both observations, one expense. That is the whole system working.
select e.source, e.confidence, e.match_method, e.expense_id, x.note, x.amount_eur
  from public.transaction_events e
  left join public.expenses x on x.id = e.expense_id
 order by e.created_at desc limit 10;
```

Expect: two rows, **the same `expense_id`**, one `apple_pay` / `observed` and
one `wise_email` / `notified`, and `match_method = 'account_amount_window'`
on the second.

If you get two different `expense_id`s, the likely cause is the Wallet card
name not matching the card in Settings → Accounts & cards — the tap could
not be attributed to the account, so it had nothing to match against. 📡 →
**Checks** will show the pair under "Possibly recorded twice".

---

## Afterwards

Everything below now lives behind **📡** in the header, not in Settings.

- **Status** — all three integrations, their last SUCCESS (not their last
  attempt), and every account with its cards.
- **Activity** — what arrived, from which source, and how well confirmed.
- **Coverage** — which periods a bank has actually told you about, the gaps,
  and the statement upload right underneath them.
- **Checks** — the review queue (usually empty), observations a statement
  never confirmed, and anything that looks recorded twice. Nothing here acts
  on its own.
- **Recurring** — subscriptions: what is expected next, what did not
  arrive, and which prices went up. Everything on it is a forecast; nothing
  there is in any total and nothing there creates a transaction.
- **Breakdown** — spending by person, account, payment method and category,
  with refunds, cashback, fees and transfers kept apart.
- **Connect** — connecting the mailbox and setting up Apple Pay.

Step 3's SQL is no longer the only way to check on the engine: once the flag
is on, 📡 → Activity shows the same thing in the app.
- `RUNBOOK.md` step 11 — adding a currency.
- Anything stuck: the review queue explains each item and offers the two or
  three things you can do about it.
