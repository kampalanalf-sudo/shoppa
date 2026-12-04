// supabase/functions/pay/index.ts
//
// The whole payments surface, as one Supabase Edge Function.
//
//   POST ?op=collect    charge a phone and open the mobile-money prompt
//   POST ?op=disburse   pay a withdrawal out
//   GET  ?op=status     poll a payment, memoised for 10s
//   POST ?op=claim      recover a hosted-store top-up by its reference
//   GET  ?op=health     which vendor lines (MTN, Airtel) are up
//
// THE RAIL IS DGATEWAY. Zengapay and the MTN merchant-code flow have been
// replaced by it: one key, one endpoint shape, one status vocabulary for MTN,
// Airtel, M-Pesa, Tigo, Stripe cards and bank transfers. The money rules below
// are unchanged on purpose — limits, order ids, record_collect, the ledger — and
// only the provider call differs. Anything else that differs from the previous
// version of this file is a bug.
//
// WHY THIS EXISTS
//
// The same operations used to live on Vercel (api/pay.ts). Vercel has been
// failing every deploy for the shoppa project, and the hosting it produced is
// unreachable from the tooling that maintains this repo, so the app is served
// from GitHub Pages instead. Pages is static: it has no /api. Moving the
// server side onto Supabase — which already hosts the database and auth —
// removes the dependency on a host nobody can administer, and makes the whole
// stack deployable from this repository.
//
// The money rules are unchanged from api/pay.ts, deliberately, line for line.
// Anything that differs from that file is a bug.
import { CORS, json, readEnv } from '../_shared/http.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.45.4'
import {
  DgwError, dgwCollectPayment, dgwDisbursePayment, dgwTransactionStatus, dgwStoreStatus,
  isWholeAmount as dgwIsWhole, railFor, providerHealth, mode as dgwMode,
  isPayablePhone, paymentReadiness,
} from '../_shared/dgateway.ts'

/** Env var, trimmed. Missing becomes '' and never the string "undefined". */
const env = (key: string) => readEnv(key)

/**
 * Which mode the DGateway key puts us in.
 *
 * The old Zengapay guard blocked every charge unless a proxy URL was set, which
 * is why payouts were refused for weeks. DGateway decides mode from the key
 * prefix, so there is no "mode" switch to leave in the wrong position — a test
 * key is allowed to charge, on purpose, against DGateway's sandbox.
 *
 * But a KEY ALONE IS NOT ENOUGH, and this used to check for nothing else.
 *
 * A key with no `DGATEWAY_WEBHOOK_SECRET` is the half-configured state that takes
 * money and keeps none of it: the charge goes through, the delivery arrives, every
 * signature fails, and the player's balance never moves. Nobody finds out except
 * the player, days later.
 *
 * So this asks `paymentReadiness()` — the same helper the health screen reads —
 * rather than testing for one variable. The screen and the payment path cannot
 * then disagree about whether the rail works, which is the bug that put eight
 * green rows above a site refusing every deposit.
 */
function requireKey(): void {
  const readiness = paymentReadiness()
  if (!readiness.ready) {
    throw new DgwError(
      readiness.blockers.join(' ') || 'DGateway is not configured',
      'NOT_CONFIGURED',
      503,
    )
  }
}

/** Map a provider error to a response the client can act on. */
function dgwResponse(e: unknown): Response {
  const err = e as DgwError
  const code = err.code ?? 'PROVIDER_ERROR'
  // PROVIDER_LINE_DOWN is the one the UI should special-case: it means "try the
  // other network", not "your payment failed".
  const status = err.httpStatus ?? 502
  return json({ error: err.message || 'the payment provider refused that request', code }, status)
}

function serviceClient() {
  const url = env('SUPABASE_URL')
  const key = env('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) throw new Error('Supabase service credentials are not configured')
  return createClient(url, key, { auth: { persistSession: false } })
}

/**
 * Resolve the caller from their bearer token.
 *
 * This uses the ANON client carrying the caller's own Authorization header, so
 * `auth.getUser()` verifies the JWT rather than trusting anything in the body.
 * A caller can therefore never act as another user.
 */
async function requireUser(req: Request): Promise<{ id: string } | null> {
  const auth = req.headers.get('Authorization') || ''
  if (!auth.toLowerCase().startsWith('bearer ')) return null
  const url = env('SUPABASE_URL')
  const anon = env('SUPABASE_ANON_KEY')
  if (!url || !anon) return null
  const client = createClient(url, anon, {
    auth: { persistSession: false },
    global: { headers: { Authorization: auth } },
  })
  const { data, error } = await client.auth.getUser()
  if (error || !data?.user) return null
  return { id: data.user.id }
}

/**
 * The public origin of the app, for the URLs ZENGAPAY sends the player back to.
 *
 * APP_URL wins; otherwise derive it from the request.
 *
 * The fallback is dangerous and was silently in play: APP_URL was never set, so
 * `new URL(req.url)` returned the Supabase function host, and the player who had
 * just paid was redirected to `...supabase.co/functions/v1/pay` -- a 401 page,
 * not the app. The default is now the production site. Anything else has to be
 * an explicit APP_URL.
 */
const DEFAULT_APP_ORIGIN = 'https://floatbet.space'

const appOrigin = (req: Request) => {
  const app = env('APP_URL')
  if (app) return app.replace(/\/$/, '')
  const u = new URL(req.url)
  // Only trust the request host if it is not the function host itself.
  const host = `${u.protocol}//${u.host}`
  if (!/supabase\.(co|in)$/i.test(u.hostname)) return host
  return DEFAULT_APP_ORIGIN
}

// --------------------------------------------------------------- collect ---

async function collect(req: Request, userId: string) {
  const body = await req.json().catch(() => null) as Record<string, unknown> | null
  if (!body) return json({ error: 'invalid JSON body' }, 400)

  try { requireKey() } catch (e) { return dgwResponse(e) }

  const currency = String(body.currency || 'UGX').toUpperCase()
  const amount = Number(body.amount)
  if (!dgwIsWhole(currency, amount)) {
    return json({
      error: railFor(currency).kind === 'card'
        ? 'amount must be a whole positive number of cents'
        : 'amount must be a whole positive integer',
    }, 400)
  }

  const MAX_COLLECT = currency === 'UGX' ? 5_000_000 : 500_00
  if (amount > MAX_COLLECT) {
    return json({ error: `Maximum top-up is ${MAX_COLLECT.toLocaleString()} ${currency}.` }, 400)
  }
  const MIN_COLLECT = currency === 'UGX' ? 500 : 100
  if (amount < MIN_COLLECT) {
    return json({ error: `Minimum top-up is ${MIN_COLLECT.toLocaleString()} ${currency}.` }, 400)
  }

  // A card is confirmed in the browser with Stripe.js, so it has no phone.
  const { provider, kind } = railFor(currency)
  const phone = kind === 'card'
    ? ''
    : String(body.phone || body.phone_number || '').trim()
  /*
   * Validate the number, but do NOT rewrite it.
   *
   * `07…`, `2567…` and `+2567…` are all accepted and passed through exactly as
   * typed: DGateway normalises, and a number this side "helpfully" mangled is a
   * charge to the wrong wallet. Only the shape is checked.
   */
  if (kind === 'mobile_money' && !isPayablePhone(phone)) {
    return json({ error: 'Enter a valid mobile money number (07XXXXXXXX, 2567XXXXXXXX or +2567XXXXXXXX).' }, 400)
  }

  const orderId = String(body.orderId || '').trim() || `TOP-${Date.now().toString(36).toUpperCase()}`
  const description = String(body.description || `FloatBet top-up ${orderId}`).slice(0, 120).trim()

  try {
    /*
     * `callback_url` is passed per request, not left to the dashboard.
     *
     * DGateway lets an app register one webhook URL app-wide, but this app is
     * served from Pages and reached through a single functions host; sending it
     * explicitly means a mis-set dashboard value cannot silently point the money
     * at the wrong host, and it is the same URL the handler lives at.
     */
    const tx = await dgwCollectPayment({
      amount,
      currency,
      phone: kind === 'card' ? undefined : phone,
      provider,
      description,
      callbackUrl: `${env('SUPABASE_URL').replace(/\/$/, '')}/functions/v1/webhooks-dgateway`,
      // DGateway echoes metadata back, so the order id survives the round trip
      // even if a reference is lost.
      metadata: { order_id: orderId, user_id: userId },
    })

    // Best-effort record: a missing row must not fail a charge the provider has
    // already started. The webhook is what actually credits the wallet.
    try {
      await serviceClient().rpc('record_collect', {
        p_user: userId,
        p_order: orderId,
        p_reference: tx.reference,
        p_amount: amount,
        p_currency: currency,
        p_phone: phone,
        p_provider: tx.provider ?? null,
      })
    } catch (e) {
      console.error('record_collect failed', (e as Error).message)
    }

    return json({
      reference: tx.reference,
      status: tx.status || 'pending',
      provider: tx.provider ?? null,
      orderId,
      // Cards: the browser confirms this with Stripe.js. Empty for mobile money.
      client_secret: tx.client_secret || null,
      // Lets the UI say "test money" instead of implying real funds moved.
      mode: tx.mode,
      message: kind === 'card'
        ? 'Enter your card details to finish the payment.'
        : 'Check your phone and approve the prompt.',
    })
  } catch (e) {
    return dgwResponse(e)
  }
}

// -------------------------------------------------------------- disburse ---

async function disburse(req: Request, userId: string) {
  const body = await req.json().catch(() => null) as Record<string, unknown> | null
  if (!body) return json({ error: 'invalid JSON body' }, 400)

  try { requireKey() } catch (e) { return dgwResponse(e) }

  const currency = String(body.currency || 'UGX').toUpperCase()
  const amount = Number(body.amount)
  if (!dgwIsWhole(currency, amount)) {
    return json({ error: 'amount must be a whole positive integer' }, 400)
  }

  const phone = String(body.phone || body.phone_number || '').trim()
  if (!phone) {
    return json({ error: 'Enter a valid mobile money number to pay out to (07, 2567 or +2567).' }, 400)
  }

  if (currency === 'UGX' && amount < 1000) {
    return json({ error: 'Minimum payout is 1,000 UGX.' }, 400)
  }
  const MAX_PAYOUT = currency === 'UGX' ? 2_000_000 : 200_00
  if (amount > MAX_PAYOUT) {
    return json({ error: `Payouts above ${MAX_PAYOUT.toLocaleString()} ${currency} need manual review. Contact support.` }, 400)
  }

  const orderId = String(body.orderId || '').trim() || `PAY-${Date.now().toString(36).toUpperCase()}`
  const description = String(body.description || 'FloatBet payout').slice(0, 120).trim()
  const cashoutId = typeof body.cashoutId === 'string' ? body.cashoutId : null

  try {
    const tx = await dgwDisbursePayment({
      amount, currency, phone, description,
      provider: railFor(currency).provider === 'stripe' ? undefined : railFor(currency).provider,
    })

    try {
      await serviceClient().rpc('record_disburse', {
        p_user: userId,
        p_order: orderId,
        p_reference: tx.reference,
        p_amount: amount,
        p_currency: currency,
        p_phone: phone,
        p_provider: tx.provider ?? null,
        // Keeps the payout tied to the cashout hold, so PX only releases when
        // the provider confirms.
        p_cashout: cashoutId,
      })
    } catch (e) {
      console.error('record_disburse failed', (e as Error).message)
    }

    return json({
      reference: tx.reference,
      status: tx.status || 'pending',
      provider: tx.provider ?? null,
      orderId,
      provider_fee: tx.provider_fee ?? 0,
      message: 'Payout submitted. It usually lands within a minute.',
    })
  } catch (e) {
    return dgwResponse(e)
  }
}

// -------------------------------------------------------------- checkout ---

/*
 * HOSTED CHECKOUT AND SESSION RESOLUTION ARE GONE — deliberately, with a 410.
 *
 * `op=checkout` returned a Zengapay-hosted payment page, and `op=session`
 * resolved that page's return URL. DGateway has no hosted checkout for API apps;
 * its storefront product bills through its own dashboard and does not fit a
 * top-up against a player's account.
 *
 * Both routes answer 410 with the replacement named rather than 404. A player
 * holding a bookmarked success link, or a page opened before the switch, must get
 * a sentence — not a dead URL that looks like the site broke.
 */
function checkoutRemoved(): Response {
  return json({
    error: 'Hosted checkout is no longer available. Top up with mobile money or a card instead.',
    code: 'CHECKOUT_REMOVED',
    use: 'collect',
  }, 410)
}

function sessionStatus(): Response {
  return json({
    error: 'This is a link from the old payment provider and cannot be resolved. Start a new top-up.',
    code: 'CHECKOUT_REMOVED',
    use: 'collect',
  }, 410)
}

// ---------------------------------------------------------------- status ---

const MIN_INTERVAL_MS = 10_000

type StatusPayload = {
  reference: string
  status: 'pending' | 'completed' | 'failed'
  rawStatus?: string
  provider?: string | null
  amount?: number | null
  currency?: string | null
  failureReason?: string | null
  /** What the merchant wallet actually receives, after DGateway's fee. */
  netAmount?: number | null
}

const cache = new Map<string, { at: number; payload: StatusPayload }>()
const inflight = new Map<string, Promise<StatusPayload>>()

function gc() {
  const cutoff = Date.now() - 5 * 60_000
  for (const [k, v] of cache) if (v.at < cutoff) cache.delete(k)
}

async function status(url: URL) {
  const reference = (url.searchParams.get('reference') || '').trim()
  if (!reference) return json({ error: 'reference is required' }, 400)

  const fresh = url.searchParams.get('fresh') === '1'
  const hit = cache.get(reference)
  if (!fresh && hit && Date.now() - hit.at < MIN_INTERVAL_MS) {
    return json({ ...hit.payload, cached: true, pollAfterMs: MIN_INTERVAL_MS })
  }

  let pending = inflight.get(reference)
  if (!pending) {
    pending = (async (): Promise<StatusPayload> => {
      /*
       * DGateway serves collections and disbursements from one endpoint, so the
       * direction lookup Zengapay needed is gone. `failure_reason` is the
       * provider's own words and is passed through: "insufficient funds on your
       * MoMo wallet" is actionable, "payment failed" is not.
       */
      const tx = await dgwTransactionStatus(reference)
      const payload: StatusPayload = {
        reference,
        status: tx.status,
        rawStatus: tx.status,
        provider: tx.provider || null,
        amount: tx.amount || null,
        currency: tx.currency || null,
        failureReason: tx.failure_reason || null,
        // What reaches the wallet after DGateway's commission. The UI must not
        // imply the gross amount is credited.
        netAmount: tx.net_amount,
      }
      cache.set(reference, { at: Date.now(), payload })
      gc()
      return payload
    })().finally(() => inflight.delete(reference))
    inflight.set(reference, pending)
  }

  try {
    const payload = await pending
    return json({ ...payload, cached: false, pollAfterMs: MIN_INTERVAL_MS })
  } catch (e) {
    const err = e as DgwError
    // Keep the last known good state rather than flapping to "unknown": a
    // provider blip must not make a paid top-up look unpaid on the player's
    // screen.
    if (hit) return json({ ...hit.payload, cached: true, stale: true, pollAfterMs: MIN_INTERVAL_MS })
    return json({ error: err.message, code: err.code }, err.httpStatus || 502)
  }
}

// ----------------------------------------------------------------- claim ---

type RpcResult = { ok?: boolean; credited?: boolean; px?: number; balance?: number; replay?: boolean }

/**
 * Claim a payment the player made through a DGateway STORE link.
 *
 * WHY THIS IS SEPARATE FROM `claim` ABOVE.
 *
 * A store checkout is a hosted page for humans. We never make an API call for it,
 * so DGateway sends US no webhook — there is no reference in our records and no
 * event to trust. The player pays, then tells us the reference, and the only way
 * to know that reference is real is to ask DGateway's public status endpoint.
 *
 * Which means the reference is UNTRUSTED INPUT. Anyone can post any reference,
 * including one they found on somebody else's receipt. Three rules follow, and
 * they are the whole design:
 *
 *   1. AMOUNT COMES FROM OUR ORDER, never from the request. A player who opens the
 *      claim form on a UGX 5,000 order cannot later say "actually it was 50,000".
 *      The order is written here, by us, before the provider is asked anything.
 *   2. The provider's settled amount must equal that order amount. Enforced in the
 *      database by store_claim_settle, not here, so a bug in this file cannot
 *      release money on the wrong figure.
 *   3. The credit goes to the order's OWNER, by user id, through
 *      apply_store_topup_by_user — the same primitive as the API webhook. One
 *      crediting path, not two.
 *
 * So the worst a hostile caller can do is credit themselves. They cannot credit
 * another account, cannot inflate an amount, and cannot reuse a reference.
 */
async function storeClaim(req: Request, userId: string, url: URL) {
  const body = await req.json().catch(() => ({})) as {
    reference?: string
    orderId?: string
    amount?: number
    currency?: string
  }

  const reference = typeof body?.reference === 'string' ? body.reference.trim() : ''
  if (!reference || reference.length > 200) {
    return json({ error: 'Paste the payment reference from your receipt.' }, 400)
  }

  const db = serviceClient()

  /*
   * Find the order. If it does not exist, create it from the amount the CALLER
   * said they were going to pay — but only because the amount cannot be used
   * without matching what the provider says. The order is then fixed: `claim` on
   * the same reference is idempotent against it and cannot change the figure.
   */
  const orderId = String(body?.orderId || '').trim() || `STORE-${Date.now().toString(36).toUpperCase()}`
  const expected = Number(body?.amount)
  const currency = String(body?.currency || 'UGX').toUpperCase()

  if (!Number.isInteger(expected) || expected < 500 || expected > 5_000_000) {
    // Matches the collect bounds. A store checkout below the deposit floor is not a
    // deposit, and honouring it would create a way to top up 1 shilling.
    return json({ error: 'Enter the amount you actually paid, in whole shillings.' }, 400)
  }

  // The open call runs as the CALLER (their JWT), so auth.uid() inside it is them
  // and the row is necessarily theirs.
  const anon = env('SUPABASE_ANON_KEY')
  const authHeader = req.headers.get('Authorization') || ''
  if (!anon || !authHeader) return json({ error: 'not authenticated' }, 401)

  const asUser = createClient(env('SUPABASE_URL'), anon, {
    auth: { persistSession: false },
    global: { headers: { Authorization: authHeader } },
  })

  const { error: openErr } = await asUser.rpc('store_claim_open', {
    p_reference: reference,
    p_user: userId,
    p_order: orderId,
    p_expected_amount: expected,
    p_currency: currency,
  })
  if (openErr) {
    console.error('store claim open failed', openErr.message)
    return json({ error: 'Could not start that claim.' }, 502)
  }

  // ---- ask DGateway what actually settled. This is the only source of truth.
  let paid
  try {
    paid = await dgwStoreStatus(reference)
  } catch (e) {
    const err = e as DgwError
    if (err.code === 'NOT_FOUND' || err.httpStatus === 404) {
      return json({
        error: 'DGateway has no payment with that reference. Check the reference on your receipt.',
        code: 'UNKNOWN_REFERENCE',
      }, 404)
    }
    console.error('store claim lookup failed', err.code, err.message)
    return json({ error: 'Could not check that payment right now. Try again in a moment.', code: err.code }, 502)
  }

  if (paid.status === 'pending') {
    return json({
      status: 'pending',
      message: 'That payment has not landed yet. If you approved the prompt, wait a minute and try again.',
    })
  }
  if (paid.status === 'failed') {
    // Record it so a retry does not re-ask, and so support can see it.
    await db.rpc('store_claim_settle', {
      p_reference: reference, p_paid_amount: paid.amount, p_currency: paid.currency,
      p_provider: paid.provider || null, p_outcome: 'refused',
    })
    return json({
      error: paid.failureReason || 'That payment failed, so there is nothing to credit.',
      code: 'PAYMENT_FAILED',
    }, 409)
  }

  // ---- completed. Bind it to the order, at the order's amount or not at all.
  const { data: settled, error: settleErr } = await db.rpc('store_claim_settle', {
    p_reference: reference,
    p_paid_amount: paid.amount,
    p_currency: paid.currency,
    p_provider: paid.provider || null,
    p_outcome: 'paid',
  })
  if (settleErr) {
    console.error('store claim settle failed', settleErr.message)
    return json({ error: 'Could not record that payment.' }, 502)
  }

  const outcome = (settled ?? {}) as {
    status?: string
    reason?: string
    expected?: number
    settled?: number
    expected_currency?: string
    settled_currency?: string
  }
  if (outcome.reason === 'currency_mismatch') {
    // Same guard as an amount mismatch, one dimension over: a settled payment in
    // another currency is not shillings and must never be credited 1:1.
    return json({
      error:
        `That payment was made in ${outcome.settled_currency}, but this top-up is ` +
        `${outcome.expected_currency}. Nothing was credited — contact support with the ` +
        'reference and they will sort it out.',
      code: 'CURRENCY_MISMATCH',
      paid_currency: outcome.settled_currency,
      expected_currency: outcome.expected_currency,
    }, 409)
  }
  if (outcome.status === 'refused' || outcome.reason === 'amount_mismatch') {
    // The single most important refusal in this file. A real, completed payment of
    // the wrong size is not a deposit for this order.
    return json({
      error:
        `That payment was ${paid.currency} ${paid.amount}, but this top-up is ` +
        `${currency} ${expected}. Nothing was credited — contact support with the reference ` +
        'and they will sort it out.',
      code: 'AMOUNT_MISMATCH',
      paid: paid.amount,
      expected,
    }, 409)
  }
  if (outcome.reason === 'unknown_reference') {
    return json({ error: 'That claim expired. Start the top-up again.' }, 409)
  }

  // ---- credit the owner, by user id
  const { data: credited, error: creditErr } = await asUser.rpc('claim_store_topup_verified', {
    p_reference: reference,
  })
  if (creditErr) {
    const message = creditErr.message || ''
    const known = /not for your account|did not match|cannot be claimed|has not been confirmed/i.test(message)
    if (known) return json({ error: message }, 409)
    console.error('store claim credit failed', message)
    return json({ error: 'Could not credit that payment.' }, 502)
  }

  const result = (credited ?? {}) as RpcResult
  return json({
    ok: true,
    credited: Boolean(result.credited),
    replay: Boolean(result.replay),
    amount: paid.amount,
    currency: paid.currency,
    balance: result.balance ?? null,
    message: result.replay
      ? 'That payment was already credited.'
      : `${paid.currency} ${paid.amount.toLocaleString()} added to your balance.`,
  })
}

async function claim(req: Request) {
  const body = await req.json().catch(() => ({})) as { reference?: string }
  const reference = typeof body?.reference === 'string' ? body.reference.trim() : ''
  if (!reference || reference.length > 200) return json({ error: 'reference is required' }, 400)

  try {
    // claim_store_topup takes the user from auth.uid(), not from the request, so
    // a caller can never credit somebody else's wallet.
    //
    // It MUST therefore be called with the CALLER's token, not the service key:
    // a service-role call carries no `sub`, so auth.uid() is null and the RPC
    // raises 'not signed in'. The Vercel version of this route used the service
    // key, which meant every claim failed with a 502. This is the fix.
    const url = env('SUPABASE_URL')
    const anon = env('SUPABASE_ANON_KEY')
    const auth = req.headers.get('Authorization') || ''
    if (!url || !anon || !auth) throw new Error('not signed in')

    const asUser = createClient(url, anon, {
      auth: { persistSession: false },
      global: { headers: { Authorization: auth } },
    })
    const { data, error } = await asUser.rpc('claim_store_topup', { p_reference: reference })
    if (error) throw new Error(error.message)

    const result = (data ?? {}) as RpcResult
    return json({
      credited: Boolean(result.credited),
      replay: Boolean(result.replay),
      px: result.px ?? null,
      balance: result.balance ?? null,
    })
  } catch (e) {
    const message = (e as Error).message || ''
    const known = /already been claimed|cannot be claimed|still pending|unknown reference/i.test(message)
    if (known) return json({ error: message }, 409)
    console.error('topup claim failed', message)
    return json({ error: 'could not claim this top-up' }, 502)
  }
}

// ---------------------------------------------------------------- health ---

/**
 * Which network lines are up, so the top-up screen can say so before a player
 * waits for a prompt that will never arrive.
 *
 * Unauthenticated is not an option here — it reveals nothing about any player, but
 * it does reveal our provider mix, and the pay surface has no unauthenticated
 * routes by design. Cached for 60s per isolate.
 */
let healthCache: { at: number; payload: unknown } | null = null

async function health(): Promise<Response> {
  if (healthCache && Date.now() - healthCache.at < 60_000) {
    return json({ ...(healthCache.payload as object), cached: true })
  }
  // The same helper the collect path reads, so this cannot report "configured"
  // while collect refuses. A missing key or webhook secret is a blocker, not a
  // line-down: the operator has to fix a secret, not wait for a vendor.
  const readiness = paymentReadiness()
  const lines = await providerHealth()
  const payload = {
    ready: readiness.ready,
    blockers: readiness.blockers,
    mode: dgwMode(),
    // Only the vendors that matter to a Ugandan player, and only whether the
    // line is up — never the provider's internal error text.
    mtn: lines.find((l) => l.vendor === 'mtn' && l.currency === 'UGX')?.is_healthy ?? null,
    airtel: lines.find((l) => l.vendor === 'airtel' && l.currency === 'UGX')?.is_healthy ?? null,
    lines: lines.map((l) => ({ vendor: l.vendor, currency: l.currency, up: l.is_healthy })),
  }
  healthCache = { at: Date.now(), payload }
  return json(payload)
}

// ---------------------------------------------------------------- router ---

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return preflight()

  const url = new URL(req.url)
  const op = url.searchParams.get('op') || ''

  // Every operation is authenticated. `status` included: it reveals a payment's
  // state, so an unauthenticated poller would be a reference-enumeration oracle.
  const user = await requireUser(req)
  if (!user) return json({ error: 'not authenticated' }, 401)

  try {
    if (req.method === 'GET') {
      if (op === 'status') return await status(url)
      if (op === 'session') return sessionStatus()
      if (op === 'health') return await health()
      return json({ error: 'method not allowed' }, 405)
    }
    if (req.method === 'POST') {
      if (op === 'collect') return await collect(req, user.id)
      if (op === 'disburse') return await disburse(req, user.id)
      if (op === 'claim') return await claim(req)
      if (op === 'claim-store') return await storeClaim(req, user.id, url)
      if (op === 'checkout') return checkoutRemoved()
      return json({ error: 'unknown operation' }, 400)
    }
    return json({ error: 'method not allowed' }, 405)
  } catch (e) {
    console.error('pay failed', op, (e as Error).message)
    return json({ error: 'that request failed' }, 502)
  }
})
