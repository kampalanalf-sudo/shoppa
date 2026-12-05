# Payments — DGateway

One rail for every direction: mobile money in, cards in, mobile money out, bank
out. It replaced Zengapay and the MTN merchant-code rail.

The authoritative reference is **<https://dgateway.desispay.com/llms.txt>**. This
page is the shop's side of it: what the code does, why each guard exists, and the
places where following the integration brief instead of the docs ships a bug.

---

## Shape of it

```
browser ──POST /api/collect──▶ functions/pay          ──X-Api-Key──▶ dgatewayapi
        ◀── { reference } ──                    ◀── { reference, pending }
browser ──GET  /api/status──▶ functions/pay          ──▶ /v1/payments/transactions/:ref
                                   ▲
dgw ──POST /functions/v1/webhooks-dgateway──┘  (HMAC over raw body → re-fetch → credit)
```

| Route | Function | What it does |
|---|---|---|
| `POST /api/collect` | `pay?op=collect` | starts a mobile-money or card payment |
| `GET /api/status` | `pay?op=status` | polls one transaction |
| `POST /api/disburse` | `pay?op=disburse` | pays a cashout out |
| `GET /api/health` | `pay?op=health` | line health + readiness, cached 60s |
| `POST /api/claim` | `pay?op=claim` | claims an unassigned payment |
| *(none)* | `webhooks-dgateway` | DGateway calls this; never the browser |

The browser calls friendly paths; `src/lib/backend.ts` maps them onto the
functions. One mapping table, one place to keep honest.

---

## Two deposit rails, and only one of them is automatic

| | DGateway (instant) | Merchant code (MTN `19183723`) |
|---|---|---|
| Who confirms the money | the network, by webhook | a person, reading the statement |
| When the balance moves | on the webhook | when an operator releases it |
| Client can cause a credit | no | no |
| Covers cards and KES/TZS/RWF | yes | no |

**Instant is the default tab.** The merchant-code rail stays below it for anyone
the prompt rail does not reach. It is deliberately not a "claim your deposit"
form: `mark_merchant_deposit_paid` is executable by `service_role` alone, so the
only way a balance moves is an admin who has read the statement.

The auto-credit rule is unchanged: a payment is credited with **no
intervention**, so an operator who is asleep must not be able to stop a player
being paid.

---

## Currency decides the rail

| Currency | Provider | Method |
|---|---|---|
| UGX | `iotec` | mobile money (MTN, Airtel) |
| KES, TZS, RWF | `relworx` | mobile money (M-Pesa, Tigo, MTN, Airtel) |
| USD, EUR, GBP | `stripe` | card, via `client_secret` + Stripe.js |

`railFor(currency)` is the single source. `provider` is **always sent
explicitly**: a rail that silently fails over between providers is not something
a shop can audit.

---

## Environment

See `.env.example` and [GO-LIVE.md](GO-LIVE.md) §3. The short version:

| Key | Notes |
|---|---|
| `DGATEWAY_API_KEY` | `dgw_live_…` / `dgw_test_…`. Server only. The prefix is the mode. |
| `DGATEWAY_WEBHOOK_SECRET` | copied from the console. Never invented. |
| `DGATEWAY_WEBHOOK_URL` | reference only — sent per request as `callback_url` |
| `DGATEWAY_API_URL` | optional; defaults to `https://dgatewayapi.desispay.com` |
| `APP_URL` | `https://floatbet.space` |

**No secret ever gets a `VITE_` prefix.** A `VITE_` var is compiled into the
public bundle. `smoke/readiness.ts` asserts this against the template itself.

---

## The guards, and what each one is for

| Guard | Effect |
|---|---|
| `paymentReadiness()` | Missing key or webhook secret ⇒ `ready: false`, collect refuses with `NOT_CONFIGURED`. One helper, read by the payment functions **and** the admin health screen, so the screen cannot say "healthy" while `pay` refuses. |
| Signature first | The webhook verifies `X-DGateway-Signature` = HMAC-SHA256 hex **of the raw body** before `JSON.parse`. Unsigned or forged ⇒ 401. Verified before parsing, so a forged body never reaches the same code path a trusted one does. |
| Re-fetch | A valid signature only proves DGateway sent it. The handler then asks DGateway what the transaction actually was, and trusts **that** answer. |
| Amount + currency match | A completed transaction for a different amount than our own order is acknowledged and **not** credited. This is what stops a correctly-signed 1 UGX payment resolving a 50,000 UGX order. |
| Order first | The reference is looked up in `payment_orders` *before* the re-fetch. An unknown reference is acked and credits nothing, and never costs a provider call. |
| Direction from our row | Dispatch on `order.direction`, not on the provider's `direction` field. The order was written before the provider was called, so a collect can never be settled as a payout. |
| Idempotent | A `completed` order returns `{duplicate: true}` and calls no crediting function. DGateway retries; a retry is a no-op. |
| Terminal only | `pending` is the default state. Only `completed` fulfils; `failed` is final. |
| 502 on credit failure | If the money is real and the credit failed, answer 502 so DGateway retries rather than losing the payment. |
| Poll floor | The UI polls every **10s**, for **5 minutes**. Faster polling burns the per-IP rate limit (collect 60/min, disburse 30/min) and gains nothing. |

### The withdrawal floor: a deposit of at least UGX 2,000

A player may not withdraw until they have **deposited at least UGX 2,000 in total**.
The rule exists because a withdrawal costs real money in fees, and an account that
has only ever been given play credit could otherwise drain the float without ever
funding it.

It is enforced in `require_deposit_before_cashout` (migration 0048) on INSERT to
`cashouts`, and it **sums** three sources rather than existence-checking any one:

| Source | Column | Filter |
|---|---|---|
| `merchant_deposits` | `amount_ugx` | `status = 'credited'` |
| `sms_payments` | `amount_ugx` | `status = 'credited'` |
| `ledger` | `meta->>'amount'` | `kind = 'adjustment'` and `meta.kind in ('deposit', 'store_deposit')` |

Deposits across rails **add up**, so a player who paid 1,000 twice clears the floor.
That is what "at least 2,000" has to mean for anyone paying in instalments.

Play credit, bonuses, rain, free spins and admin adjustments are **not** deposits.
An account given only credit must not be able to cash out — that is the whole point.

Two things this fixed, both of which were live:

- the gate used to accept **any** deposit of **any** size, so a UGX 1 payment
  unlocked withdrawals while the screen told players there was a minimum;
- the gate's ledger branch matched only `meta.kind = 'deposit'`, so a **store claim**
  deposit — the newest rail, and the default on the Deposit page — did not satisfy
  it at all. A player who funded through the store link would have been refused and
  told they had never deposited.

The Cashout screen shows a **red band with white text** stating the floor to
every player, not only to blocked ones, and reports how much they have deposited so
far. The number on the band (`MIN_DEPOSIT_TO_WITHDRAW` in `src/pages/Cashout.tsx`)
is a quotation of the database's, and `smoke/edge.ts` fails if the two drift — a
banner promising something the trigger refuses is a lie one tap deep.

### What the player is credited

`apply_store_topup` is the existing, tested credit path — idempotent by
reference, writes the ledger row. Reusing it rather than writing a second
crediting function is the point: two functions that can credit a wallet is two
places for a double-credit bug to live.

The amount credited is the **order's gross**, not the provider's `net_amount`.
DGateway keeps 8% of an API collect; that is the operator's cost, not the
player's. Crediting net would shortchange every deposit by 8%. `net_amount` is
surfaced on the status response so the operator can see the margin without
guessing.

Payouts settle through `settle_cashout(p_cashout, p_status, p_reason)`, mapping
`completed → paid` because the enum is
`(requested, pending_provider, paid, failed, cancelled)`.

---

## Phone numbers

`07…`, `2567…` and `+2567…` are all acceptable, and **none of them is
rewritten**. DGateway normalises; a number this side "helpfully" mangled is a
charge to the wrong wallet. `isPayablePhone()` only answers yes or no.

The old rail required digits-only with no leading zero and no plus. That rule is
gone with the rail — do not reintroduce it.

---

## Test mode

| | |
|---|---|
| Key | `dgw_test_…` |
| A payment that always succeeds | phone `256111777111` |
| A payment that always fails | any other number in test mode |
| Confirm the mode | `GET /api/health` → `{"mode":"test"}`, and a blue banner in the top-up sheet |
| Limits | **no Relworx**, and **cannot create withdrawals** |

So a payout can only be proven with a live key and real money.

---

## Errors the shop acts on

| Code | HTTP | What to do |
|---|---|---|
| `PROVIDER_LINE_DOWN` | 503 | the vendor's line is down — tell the player to try the other network |
| `INSUFFICIENT_BALANCE` | 400 | the DGateway wallet is empty — top up the float |
| `INVALID_PHONE` | 400 | the number did not survive validation |
| `RATE_LIMIT` | 429 | per-IP; the 10s poll floor is what keeps this from happening |
| `TEST_MODE` | — | a real-money action was attempted with a `dgw_test_` key |
| `NOT_CONFIGURED` | 503 | no `DGATEWAY_API_KEY` |

---

## Where the docs beat the brief

Each of these is a silent bug if you follow the brief. They are also asserted in
`supabase/test/dgateway.test.mjs` so they cannot quietly regress.

1. **The status path.** The brief says `GET /v1/transactions/:reference/status`.
   That path does not exist. It is `GET /v1/payments/transactions/:ref`.
   (`POST /v1/webhooks/verify` also answers, but it mutates state — a status
   screen must not use it.)
2. **The webhook shape is nested.** `{event, data:{…}, timestamp}`, not flat. The
   status lives in the **event name** and is repeated in `data`. The handler reads
   both shapes so a change on their side does not stop credits.
3. **Amounts.** Mobile money is **whole shillings**; only Stripe is in minor
   units. Dividing UGX by 100 credits one shilling where a hundred were paid.

---

## What was removed, and why it is a 410 and not a 404

`?op=checkout` and `?op=session` were Zengapay's **hosted checkout**. DGateway has
no equivalent for API apps, so both now answer **410 Gone** with
`{ code: 'CHECKOUT_REMOVED', use: 'collect' }`.

A 404 would have been tidier and worse: a bookmarked success link would land on
nothing with no explanation. The 410 names the replacement.

The two `webhooks-zengapay*` functions and `_shared/zengapay.ts` are deleted. In
the Supabase project itself they must be removed once the last old transaction has
settled — a leftover public function that still looks like it credits wallets is
exactly the sort of thing that should not be left lying around.
