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

## What was removed

- `functions/webhooks-zengapay`, `functions/webhooks-zengapay-store` — replaced by
  `webhooks-dgateway`. Delete them in Supabase once the last Zengapay transaction
  has settled.
- `POST ?op=checkout` and `GET ?op=session` — Zengapay hosted checkout. DGateway
  has no equivalent for API apps, so both now answer **410** naming `collect`.
  They are not silently gone: a bookmarked success link gets a sentence.
- The MTN merchant-code rail is no longer the default on the Deposit page. It
  remains, below the instant rail, for anyone the prompt rail does not reach.
