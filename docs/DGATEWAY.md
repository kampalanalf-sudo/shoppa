# DGateway

One API for MTN, Airtel, M-Pesa, Tigo, Stripe cards and bank transfers. It
**replaced Zengapay and the MTN merchant-code rail** as the way money comes in.

- API: `https://dgatewayapi.desispay.com`
- Admin (keys, webhook secret, webhook URL): `https://dgatewayadmin.desispay.com`
- Reference: https://dgateway.desispay.com/llms.txt ← **this file is authoritative**

> Read `llms.txt` before changing anything here. The prose brief that started this
> integration disagreed with it in three places, and each one would have shipped a
> bug. They are listed at the bottom of this page.

---

## Where it lives

| Piece | Path |
|---|---|
| The client (one `fetch`, one key, 30s timeout) | `supabase/functions/_shared/dgateway.ts` |
| Collect / disburse / status / health routes | `supabase/functions/pay/index.ts` |
| Webhook handler (HMAC → re-fetch → credit) | `supabase/functions/webhooks-dgateway/index.ts` |
| Client helpers + 10s poller | `src/lib/payments.ts` |
| The top-up screen | `src/components/DGatewayTopUp.tsx` |
| Route map (`/api/...` → function) | `src/lib/backend.ts` |

The key **never** reaches a browser or the mobile bundle. The Capacitor app is a
webview of the same site, so it uses the same server routes — there is no
`API_URL` baked into it and no second integration to keep in step.

---

## Environment variables

Set these in **Supabase → Project Settings → Edge Functions → Secrets** (the
functions read them with `Deno.env.get`). They are not in `.env` and not in the
repo.

| Variable | Where the value comes from |
|---|---|
| `DGATEWAY_API_KEY` | Admin → My Apps → [app] → **API Keys** → Generate Key. `dgw_live_…` for real money, `dgw_test_…` for the sandbox. Server-side only. |
| `DGATEWAY_API_URL` | Leave unset. Defaults to `https://dgatewayapi.desispay.com`. |
| `DGATEWAY_WEBHOOK_SECRET` | Admin → My Apps → [app] → **Settings** → "Webhook Secret" → Show → Copy. Auto-generated; **do not invent one.** |
| `APP_URL` | `https://floatbet.space` |

There is no tunnel in this deployment: the webhook URL is the function's own
public address, passed per request as `callback_url` —

```
https://dtroufrfavmjldtlprpn.supabase.co/functions/v1/webhooks-dgateway
```

Because it is passed on every collect, a wrong value in the admin dashboard
cannot redirect the money. Registering it in the dashboard as well is harmless.

`STRIPE_PUBLISHABLE_KEY` is only needed for the card rail, and only in the
browser (`VITE_STRIPE_PUBLISHABLE_KEY`). It is public by design.

---

## How a payment runs

1. Browser calls `POST /api/collect` with `{ amount, currency, phone? }`.
2. The function picks the rail from the currency — UGX → iotec, KES/TZS/RWF →
   relworx, USD/EUR/GBP → Stripe — and sends it **explicitly** to
   `POST /v1/payments/collect` with `X-Api-Key`.
3. DGateway returns `{ reference, status: "pending" }`. The browser polls
   `GET /api/status?reference=…` **every 10 seconds, for 5 minutes**.
4. DGateway calls the webhook. The handler verifies the signature over the raw
   body, **re-fetches the transaction from DGateway**, compares the amount against
   our own order, and only then credits.
5. The wallet is credited through `apply_store_topup` — the same idempotent path
   the store uses. One crediting function, not two.

Mobile money shows **"Check your phone and approve the prompt"** while polling.
Cards show the Stripe confirmation.

---

## Testing against the sandbox

Use a `dgw_test_*` key. Test mode has no Relworx and cannot create withdrawals.

| What | Value |
|---|---|
| A payment that always succeeds | phone `256111777111` |
| A payment that always fails | any other number in test mode |
| Confirm you are in test mode | `GET /api/health` returns `{"mode":"test"}` and the top-up screen shows a blue "Test mode" banner |

```bash
npm run test:dgw     # client + webhook signature + amount rules (29 checks)
npm run test:wire    # real HTTP against a fake DGateway (wire format, e2e)
```

The wire test is the one to trust for payload shape: it starts a real socket,
points the real bundle at it, and prints exactly what went over the wire.

---

## The three places the docs beat the brief

Kept here because each is a silent bug if you follow the brief instead.

1. **Polling path.** The brief said `GET /v1/transactions/:reference/status`.
   That path does not exist. The read is
   `GET /v1/payments/transactions/:ref`; `POST /v1/webhooks/verify` also works but
   is a state-changing POST, so a status screen should not use it.
2. **Webhook shape.** The brief showed a flat `{ event, reference, status, … }`.
   A real delivery is `{ event: "transaction.completed", data: { … }, timestamp }`
   — the status is in the **event name** and repeated inside `data`. The handler
   reads both shapes so a change on their side does not stop credits.
3. **Amounts.** The brief said "minor units" for everything. Mobile money is
   **whole shillings** (5000 = UGX 5,000); only Stripe is in cents. Dividing UGX
   by 100 would credit one shilling where a hundred were paid.

Two more that are not bugs but decide correctness:

- **Commission.** DGateway keeps 8% of a collect (configurable per app). `amount`
  is what the customer paid, `net_amount` is what reaches the wallet. The player
  is credited the **gross** — the fee is the operator's cost, not theirs — and
  `net_amount` is shown so nobody is surprised by the wallet balance.
- **`provider` is always sent.** Smart-routing picks a provider from the currency,
  and a rail that silently fails over between providers is not something a shop
  can audit.

---

## What the live account actually said

Recorded because none of it is in `llms.txt`, and each one cost a round trip.

| Probe | Answer | Meaning |
|---|---|---|
| `GET /api/provider-health` | 200, MTN **up**, Airtel **up** | the rail itself is healthy |
| `GET /v1/wallets` | 200, `relworx` UGX **440** | the wallet is nearly empty |
| `GET /v1/payments/banks` | 200, 26 banks | bank payouts would work once funded |
| `POST /v1/payments/collect` | **402 `CONNECTION_FEE_UNPAID`** | the account is not activated |

### `CONNECTION_FEE_UNPAID` (402)

> "Live transactions are blocked until the platform connection fee is paid. You can
> still test the integration with a `dgw_test_*` API key — the connection fee only
> applies to live (real-money) calls."

A one-time **UGX 150,000** activation. Until it is paid, a valid `dgw_live_*` key
still cannot collect. This is *not* an auth failure — the key is fine — so it must
not be reported to a player as "payment failed"; nothing was attempted.

### `API_KEY_EXPIRED` (401)

Seen on a key that had been issued and then superseded. Worth knowing because it
looks exactly like a wrong key. Read endpoints (`/v1/wallets`,
`/v1/payments/banks`) distinguish the two: they answer 200 with a good key and 401
with an expired one.

### The wallet is per-provider, and empty is not zero-usage

`/v1/wallets` returns one row per provider. An absent provider means no wallet
there, not a zero balance. Disbursements draw from the wallet of the provider
selected in `railFor()`, which for UGX is **iotec** — so a `relworx` balance of
UGX 440 funds nothing. Top up the provider that actually pays out before promising
withdrawals.

### Webhook URL: ours, per request

The console's app-level Webhook URL must be
`https://<project-ref>.supabase.co/functions/v1/webhooks-dgateway`. A URL pointing
at any *other* Supabase project is a hard stop: the money events would arrive
somewhere this codebase does not control, and every one would be acked by a
stranger. The functions send `callback_url` per request as well, but the console
value should still be ours.

## Verifying the webhook without DGateway sending anything

`pg_net` can post a correctly signed delivery from the database, which is where the
real ones would land:

```sql
with b as (select '{"event":"transaction.completed","data":{"reference":"dgw_probe","status":"completed","amount":500,"currency":"UGX"},"timestamp":"..."}'::jsonb as j)
select net.http_post(
  url := 'https://<project-ref>.supabase.co/functions/v1/webhooks-dgateway',
  headers := jsonb_build_object(
    'Content-Type','application/json',
    -- Sign THE TEXT YOU SEND. jsonb reorders keys, so signing the pre-normalised
    -- string and sending ::jsonb produces a different body and a correct 401.
    'X-DGateway-Signature', encode(hmac(j::text, '<webhook secret>', 'sha256'), 'hex')),
  body := j
) from b;
select status_code, content from net._http_response order by id desc limit 1;
```

Expected: **200** `{"ok":true,"ignored":"unknown reference"}` for an unknown
reference, and **401** for a forged signature. Both were observed on this project.

## The credit path — the bug that nearly shipped

Worth recording in full, because it is the second time this project has had a
crediting path whose failure mode was silence.

The handler originally called `apply_store_topup`, believing — as a comment in the
handler claimed — that it could credit "by the user id already on the order". **It
has no user parameter.** It resolves the wallet only by matching `p_buyer_email`
against `auth.users`. We passed a null email, so it parked every row as
`no_checkout_email` and returned `{credited: false}`.

The handler then marked the order `completed` anyway.

Every deposit would have: left the phone, been marked settled in our records, and
credited nothing. Nothing on screen would have said so.

**The wire test passed.** Its Supabase stub returned `credited: true`
unconditionally — a stub that always says yes tests nothing.

### What the database enforces now (migration 0039)

`apply_store_topup_by_user(reference, user, settled_amount, expected_amount, …)`

| Guard | Why |
|---|---|
| `p_user` is explicit | no inference, no email to match. The order already names who paid. |
| `settled ≠ expected` ⇒ refuse | checked on the function's own arguments, so it does not depend on the handler being right. A genuinely-signed 1 UGX payment cannot buy a 50,000 UGX top-up. |
| refusals are data, not exceptions | an exception becomes a 502, and a 502 makes DGateway retry forever — wrong for an amount mismatch or a deleted account. |
| idempotent twice | the status write, and a unique ledger ref. A lost status write cannot become a double credit. |

The handler reads the answer. `credited: false` leaves the order unsettled so it
appears on the recovery screen, and the reason is logged.

### Two things the live database taught me

1. **`p_amount * 10` was wrong.** I wrote it still believing in the old 10 PX =
   1 UGX peg. **PX is gone** — `balance_px` is whole shillings, 1:1
   (`src/lib/currency.ts`). That would have *over*-credited every deposit tenfold:
   deposit 1,000, withdraw 10,000. Every historical money bug here came from a
   multiplier; there is none in this path and there must never be.
2. **`store_topups.matched_by` allows only `auto|claim|admin`.**
   `'provider_webhook'` would have thrown `23514` on the first real deposit.

Verified against the live database in a transaction that raises and rolls back:
+5,000 credited exactly once; replay credited nothing; settled 1 against ordered
5,000 refused with no row written; unknown user refused with reason `no_user`.
Residue: zero rows, balance unmoved.

## The claim rail — when the money moves but no webhook ever arrives

The store link (`https://dgatewayadmin.desispay.com/store/pay/floatbet-deposit-d049`)
is a **hosted checkout page**. We make no API call to create that payment, so:

- there is **no reference we choose**, and
- DGateway sends us **no webhook** for it.

The API rail cannot be reused here, and no event will ever arrive to tell us what
happened. So the payment is **pulled**, not pushed, and the player is the one who
knows it exists — they come back with the reference printed on their receipt.

That makes the reference **untrusted input** from an unauthenticated endpoint
(`GET /api/store/status/:reference`). The claim is therefore staged in the
database, with the comparison happening where the browser cannot reach it:

| Step | Who can call it | What it does |
| --- | --- | --- |
| `store_claim_open` | `authenticated` | Records what the player says they are paying, **before** the provider is asked. Re-opening the same reference is idempotent and allowed **only while pending**, so a figure cannot be raised after a cheap payment settles. |
| `store_claim_settle` | **`service_role` only** | Receives what the *provider* says settled. Refuses unless it is exactly the order's amount **and** currency. A refusal is recorded, and a refused claim is not creditable. |
| `claim_store_topup_verified` | `authenticated` | Checks the claim is the caller's and verified, then delegates the credit to `apply_store_topup_by_user` — the **same** primitive the webhook uses. |

The credit therefore goes to the **order's owner, by user id, at the order's
amount, exactly once**. A hostile caller's worst case is crediting themselves:
they cannot credit another account, cannot inflate an amount, and cannot reuse a
reference.

### Why the amount is written first

If the amount were taken from the request *after* the provider answered, a player
could pay 1,000 and then name 100,000. Writing it first, and freezing it the
moment the claim leaves `pending`, means the figure the database compares against
is the figure the player agreed to before any money moved.

### The three refusals that matter

1. **Unknown reference** — the provider has no such payment. Not a deposit.
2. **Amount mismatch** — a real, completed payment of the *wrong size* is not a
   deposit for this order. Credited nothing; support resolves it with the reference.
3. **Currency mismatch** — the same number in another currency is not shillings.
   This was missing until migration 0047 and is defence in depth, not a live hole:
   the product is invoiced in UGX.

### Cost of this rail

The store product is a **payment link: 10% commission**, against **8%** on the API
rail. The claim rail costs ~2% more per shilling deposited. That is the price of a
rail that works while `CONNECTION_FEE_UNPAID` (402) blocks `collect`.

### Configuration, not a constant

The link lives in `gaming_settings.deposit_link_url` and reaches the screen through
`merchant_pay_details()`. It is deliberately **not** hardcoded: an operator must be
able to retire a link without a release, and the Deposit page says "No payment link
is configured yet" rather than rendering a dead button. Same rule as the merchant
code.

### Status of the proof

The refusals and the happy path are proven **against the live database**, in
transactions that roll back:

- a foreign currency is refused and left uncreditable;
- a refused claim cannot be re-settled into a credit;
- 5,000 paid credits **exactly +5,000** (not +50,000);
- a replay credits nothing.

What is **not** proven is a real DGateway store payment end to end: that needs a
paid `dgw_test_*` or live reference. Until one exists, treat the rail as correct
in code and unexercised in production.

## The API rail is off the screen until the fee is paid

`collect` answers **402 `CONNECTION_FEE_UNPAID`** on this account, so the Instant
tab is **removed from the Deposit page entirely** — not hidden behind a flag, not
shown as "temporarily unavailable". A tab that fails on the first tap is worse than
a tab that is not there.

The rail is **not deleted**. `DGatewayTopUp`, `collect`, the webhook and the credit
path all remain in the codebase; restoring the tab is one entry in the tab strip.
`smoke/edge.ts` asserts both halves of that: that the screen does not offer it, and
that the capability still exists.

What players see now: **Card / link** (the claim rail, and the default), **Pay
<network> code**, **Float Me**. The claim rail is unaffected because it makes no API
call — it is verified by reference, not by a collect.

When the fee is settled, restore the tab and prove a real collect end to end before
telling anyone the prompt rail works.

## What was removed

- `functions/webhooks-zengapay`, `functions/webhooks-zengapay-store` — replaced by
  `webhooks-dgateway`. Delete them in Supabase once the last Zengapay transaction
  has settled.
- `POST ?op=checkout` and `GET ?op=session` — Zengapay hosted checkout. DGateway
  has no equivalent for API apps, so both now answer **410** naming `collect`.
  They are not silently gone: a bookmarked success link gets a sentence.
- The MTN merchant-code rail is no longer the default on the Deposit page. It
  remains, below the instant rail, for anyone the prompt rail does not reach.
