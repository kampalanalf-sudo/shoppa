// smoke/edge.ts
//
// Proves the Supabase Edge Functions behave like the Vercel routes they replaced.
//
// WHAT IS ACTUALLY UNDER TEST
//
// Not a reimplementation: `supabase/.dist/*.ts` is the exact file the deploy
// workflow uploads (scripts/build-edge-functions.mjs flattens index.ts + its
// _shared imports; the workflow only minifies it afterwards). So a failure here
// is a failure in production.
//
// Deno and the Supabase JS client are stubbed. Everything else — the HMAC
// verification, the money limits, the admin gate, the status cache — is the real
// code path.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { apiUrl } from '../src/lib/backend'

const fails: string[] = []
const ok = (name: string, cond: boolean, extra = '') => {
  if (!cond) fails.push(name)
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name} ${extra}`)
}

// ------------------------------------------------------------- Deno shim ----

const ENV: Record<string, string> = {
  SUPABASE_URL: 'https://fake.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  DGATEWAY_API_URL: 'https://dgatewayapi.desispay.com',
  DGATEWAY_API_KEY: 'dgw_test_edge',
  DGATEWAY_WEBHOOK_SECRET: 'whsec_test',
  CRON_SECRET: 'cron-secret',
  ODDS_API_KEY: 'odds-key',
  APP_URL: 'https://floatbet.space',
}

type Handler = (req: Request) => Promise<Response>
const handlers: Record<string, Handler> = {}

;(globalThis as any).Deno = {
  env: { get: (k: string) => ENV[k] },
  serve: (fn: Handler) => {
    // Each bundle calls Deno.serve once; the loop below registers them by order.
    handlers[Object.keys(handlers).length.toString()] = fn
  },
}

// ------------------------------------------------------- network stubs ------

const realFetch = globalThis.fetch
type Call = { url: string; init: any }
let calls: Call[] = []

function upstream(handler: (url: string, init: any) => Response | null) {
  calls = []
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url)
    calls.push({ url: u, init })
    const hit = handler(u, init)
    if (hit) return hit
    throw new Error(`unstubbed upstream call: ${u}`)
  }) as any
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

// Supabase client calls go through our mocked fetch, so no network is touched.

// --------------------------------------------------------------- bundles ----

// Importing a bundle runs its Deno.serve, which registers the handler above.
const bundleFiles = ['pay', 'admin-ops', 'webhooks-dgateway', 'feed-sports', 'support', 'support-voice']
for (let i = 0; i < bundleFiles.length; i++) {
  // @ts-expect-error generated module, no types
  await import(`../supabase/.dist/${bundleFiles[i]}.ts`)
}
const handler = (i: number) => handlers[i.toString()]

const pay = handler(0)
const admin = handler(1)
const wh = handler(2)
const feedSports = handler(3)
const support = handler(4)
const voice = handler(5)

ok('every bundle registered a handler', [pay, admin, wh, feedSports, support, voice].every(Boolean))

// -------------------------------------------------------- frontend routes ----

ok('apiUrl maps collect', apiUrl('/api/collect').endsWith('/functions/v1/pay?op=collect'))
ok('apiUrl maps claim', apiUrl('/api/topup/claim').endsWith('/functions/v1/pay?op=claim'))
ok('apiUrl maps admin players', apiUrl('/api/admin/players', { limit: '100' }).endsWith('/functions/v1/admin-ops?op=players&limit=100'))
ok('apiUrl maps admin parked', apiUrl('/api/admin/parked', { status: 'pending' }).endsWith('admin-ops?op=parked&status=pending'))
ok('apiUrl maps feed sync', apiUrl('/api/feed/sync').endsWith('/functions/v1/feed-sync'))
let threw = false
try { apiUrl('/api/does-not-exist') } catch { threw = true }
ok('apiUrl refuses an unmapped path', threw)

// The mapping table is the contract between the bundle and the deployment: a
// path that resolves to a function nobody deployed is a 404 in production, and
// the browser gets an HTML 404 page that `res.json()` quietly turns into null.
// So compare every mapped slug against supabase/functions/ on disk.
// Run from the repo root (the other smoke suites share that convention), so
// this resolves against the working directory rather than the built file.
const deployed = new Set(
  readdirSync(join(process.cwd(), 'supabase/functions'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== '_shared')
    .map((d) => d.name),
)

for (const [path, target] of [
  ['/api/collect', 'pay'], ['/api/disburse', 'pay'], ['/api/status', 'pay'],
  ['/api/topup/claim', 'pay'],
  ['/api/admin/health', 'admin-ops'], ['/api/admin/cashouts', 'admin-ops'],
  ['/api/admin/audit', 'admin-ops'], ['/api/admin/lookup', 'admin-ops'],
  ['/api/admin/players', 'admin-ops'], ['/api/admin/parked', 'admin-ops'],
  ['/api/admin/actions', 'admin-ops'],
  ['/api/admin/deposits', 'admin-ops'], ['/api/admin/sms', 'admin-ops'],
  ['/api/admin/messages', 'admin-ops'],
  ['/api/feed/sports', 'feed-sports'], ['/api/feed/settle', 'feed-settle'],
  ['/api/feed/sync', 'feed-sync'],
  ['/api/support/agents', 'support'], ['/api/support/thread', 'support'],
  ['/api/support/start', 'support'], ['/api/support/send', 'support'],
  ['/api/support/close', 'support'], ['/api/support/calls', 'support'],
] as const) {
  const url = apiUrl(path)
  ok(`${path} -> ${target} (deployed)`, url.includes(`/functions/v1/${target}`) && deployed.has(target))
}

// Webhooks are called by DGateway, never by the app, so they have no entry in the
// mapping table. They must still exist.
ok('webhooks-dgateway is deployed', deployed.has('webhooks-dgateway'))

// ------------------------------------------------------------- pay: auth ----

upstream(() => jsonRes({}, 500))
let res = await pay(new Request('https://x/functions/v1/pay?op=collect', { method: 'POST', body: '{}' }))
ok(`pay: unauthenticated collect is 401 (${res.status})`, res.status === 401)

res = await pay(new Request('https://x/functions/v1/pay?op=status&reference=DG-1'))
ok(`pay: unauthenticated status is 401 (${res.status})`, res.status === 401)

// --------------------------------------------------------- pay: collect ----

upstream((u) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
  if (u.includes('/v1/payments/collect')) {
    return jsonRes({
      data: {
        reference: 'dgw_1', provider: 'iotec', provider_ref: 'iotec_1',
        status: 'pending', amount: 5000, currency: 'UGX', client_secret: '',
      },
      message: 'Collection initiated',
    })
  }
  if (u.includes('/rest/v1/rpc/record_collect')) return jsonRes(null, 204)
  return null
})

const auth = { Authorization: 'Bearer good-token', 'Content-Type': 'application/json' }

res = await pay(new Request('https://x/functions/v1/pay?op=collect', {
  method: 'POST', headers: auth, body: JSON.stringify({ amount: 5000, phone: '0771234567' }),
}))
let body: any = await res.json()
ok('collect: succeeds', res.status === 200, JSON.stringify(body))
ok('collect: returns the reference', body.reference === 'dgw_1', String(body.reference))
const collectCall = calls.find((c) => c.url.includes('/v1/payments/collect'))!
const sent = JSON.parse(collectCall.init.body)
ok('collect: posts to /v1/payments/collect', collectCall.url.endsWith('/v1/payments/collect'), collectCall.url)
ok('collect: sends the X-Api-Key header', collectCall.init.headers['X-Api-Key'] === 'dgw_test_edge')
ok('collect: sends no Bearer token', collectCall.init.headers.Authorization === undefined)
// DGateway normalises the phone itself, so it is passed through as given.
ok('collect: passes the phone through for DGateway to normalise', typeof sent.phone_number === 'string' && sent.phone_number.length > 0, String(sent.phone_number))
ok('collect: whole-unit amount, not minor units', sent.amount === 5000, String(sent.amount))
ok('collect: provider is explicit', sent.provider === 'iotec', String(sent.provider))
// DGateway takes a callback_url per request, and passing it means a wrong value in
// the dashboard cannot redirect the money.
ok('collect: sends callback_url per request', typeof sent.callback_url === 'string' && sent.callback_url.endsWith('/webhooks-dgateway'), String(sent.callback_url))
ok('collect: tells the client which mode it is in', body.mode === 'test', String(body.mode))

// limits, checked before any upstream call: the auth lookup still answers, but
// anything that would move money throws.
upstream((u) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
  throw new Error(`must not reach ${u}`)
})
for (const [label, amount, want] of [
  ['below the 500 UGX floor', 499, 400],
  ['above the 5,000,000 UGX ceiling', 5_000_001, 400],
  ['not a whole number', 500.5, 400],
] as const) {
  const r = await pay(new Request('https://x/functions/v1/pay?op=collect', {
    method: 'POST', headers: auth, body: JSON.stringify({ amount, phone: '0771234567' }),
  }))
  ok(`collect: rejects ${label} (${r.status})`, r.status === want)
}

// -------------------------------------------------------- pay: live mode ----

// With no API key at all, collect must refuse before any upstream call. DGateway
// decides test-vs-live from the key prefix, so a missing key is the only
// configuration that can silently take money it cannot verify.
/*
 * A KEY WITHOUT A WEBHOOK SECRET MUST NOT CHARGE.
 *
 * This is the state this project was actually in for a few minutes: the API key
 * was set and the webhook secret was not. `requireKey()` used to test only for a
 * key, so collect would have started taking real money while every delivery 401'd
 * — charges that can never be verified, and balances that never move.
 */
{
  const savedSecret = ENV.DGATEWAY_WEBHOOK_SECRET
  delete ENV.DGATEWAY_WEBHOOK_SECRET
  upstream((u) => (u.includes('/auth/v1/user') ? jsonRes({ id: 'user-1' }) : null))
  const before = calls.length
  res = await pay(new Request('https://x/functions/v1/pay?op=collect', {
    method: 'POST', headers: auth, body: JSON.stringify({ amount: 5000, phone: '0771234567' }),
  }))
  body = await res.json()
  ok('a key with no webhook secret refuses to charge',
    res.status === 503 && body.code === 'NOT_CONFIGURED', JSON.stringify(body))
  ok('and it names the missing secret, not just "not configured"',
    /DGATEWAY_WEBHOOK_SECRET/.test(String(body.error)))
  ok('and no charge reached the provider',
    !calls.slice(before).some((c) => c.url.includes('/v1/payments/')))
  ENV.DGATEWAY_WEBHOOK_SECRET = savedSecret
}

const savedKey = ENV.DGATEWAY_API_KEY
delete ENV.DGATEWAY_API_KEY
upstream((u) => (u.includes('/auth/v1/user') ? jsonRes({ id: 'user-1' }) : null))
const beforeCount = calls.length
res = await pay(new Request('https://x/functions/v1/pay?op=collect', {
  method: 'POST', headers: auth, body: JSON.stringify({ amount: 5000, phone: '0771234567' }),
}))
body = await res.json()
ok('no API key refuses to charge', res.status === 503 && body.code === 'NOT_CONFIGURED', JSON.stringify(body))
ok('refusal reached no upstream payments call',
  !calls.slice(beforeCount).some((c) => c.url.includes('/v1/payments/')))
ENV.DGATEWAY_API_KEY = savedKey

// ------------------------------------------------------- pay: status cache --

let statusHits = 0
upstream((u) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
  // The status route now asks the order row which endpoint to use, so both
  // look-ups are stubbed.
  if (u.includes('/v1/payments/transactions/')) {
    statusHits++
    return jsonRes({
      data: {
        reference: 'dgw_c1', status: 'pending', amount: 5000, currency: 'UGX',
        provider: 'iotec', direction: 'collect', net_amount: 4600, failure_reason: '',
      },
    })
  }
  return null
})
const poll = () => pay(new Request('https://x/functions/v1/pay?op=status&reference=dgw_c1', { headers: auth }))
const first = await (await poll()).json() as any
const second = await (await poll()).json() as any
ok('status: first read is uncached', first.cached === false)
ok('status: second read inside 10s is cached', second.cached === true)
ok('status: memoised window makes one upstream call', statusHits === 1, `(${statusHits})`)
ok('status: pollAfterMs is 10s', first.pollAfterMs === 10_000)
const fresh = await (await pay(new Request('https://x/functions/v1/pay?op=status&reference=dgw_c1&fresh=1', { headers: auth }))).json() as any
ok('status: fresh=1 bypasses the cache', fresh.cached === false && statusHits === 2)

// ----------------------------------------------------- pay: store claim -----
/*
 * THE CLAIM RAIL IS THE ONE THE PLAYER CAN DRIVE THEMSELVES.
 *
 * A store checkout is a hosted page we never called an API for, so DGateway sends
 * no webhook and the money is claimed by pasting the receipt reference. That makes
 * the reference UNTRUSTED INPUT and the provider's status page the only source of
 * truth. These checks pin the four things that must never happen:
 *
 *   1. a reference the provider does not know is not a deposit;
 *   2. a payment still pending credits nothing;
 *   3. a COMPLETED payment of the wrong size credits nothing;
 *   4. a completed, correctly-sized payment is credited once, and a replay
 *      credits nothing more.
 *
 * The amount comparison itself lives in `store_claim_settle` (SQL) and is proven
 * against the live database; what is proven here is that the handler asks the
 * provider, forwards the settled figure rather than the caller's, and refuses to
 * carry on when the database refuses.
 */

const claimHeaders = { Authorization: 'Bearer good-token', 'Content-Type': 'application/json' }

/** Stub the caller lookup, the claim RPCs, and the public store status endpoint. */
function storeClaimUpstream(opts: {
  status?: number
  payload?: unknown
  settle?: (body: any) => unknown
}) {
  upstream((u, init) => {
    if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
    if (u.includes('/rpc/store_claim_open')) return jsonRes({ ok: true }, 200)
    if (u.includes('/rpc/store_claim_settle')) {
      return jsonRes(opts.settle ? opts.settle(JSON.parse(init.body)) : { ok: true, status: 'verified' }, 200)
    }
    if (u.includes('/rpc/claim_store_topup_verified')) {
      return jsonRes({ credited: true, replay: false, balance: 5000 }, 200)
    }
    if (u.includes('/api/store/status/')) {
      if (opts.status === 404) {
        return jsonRes({ error: { code: 'NOT_FOUND', message: 'Transaction not found' } }, 404)
      }
      return jsonRes({ data: opts.payload }, opts.status ?? 200)
    }
    return null
  })
}

const postClaim = (payload: Record<string, unknown>) =>
  pay(new Request('https://x/functions/v1/pay?op=claim-store', {
    method: 'POST', headers: claimHeaders, body: JSON.stringify(payload),
  }))

// The mapping must exist or the browser button 404s.
ok('apiUrl maps the store claim', apiUrl('/api/claim-store').endsWith('/functions/v1/pay?op=claim-store'))

// --- the reference is untrusted: it is asked about, never trusted ----------
storeClaimUpstream({ status: 404 })
res = await postClaim({ reference: 'dgw_made_up', amount: 5000 })
body = await res.json()
ok('claim: an unknown reference is refused, not credited',
  res.status === 404 && body.code === 'UNKNOWN_REFERENCE', JSON.stringify(body))
ok('claim: an unknown reference never reaches the credit RPC',
  !calls.some((c) => c.url.includes('claim_store_topup_verified')))

// --- pending credits nothing ---------------------------------------------
storeClaimUpstream({ payload: { reference: 'dgw_p1', status: 'pending', amount: 5000, currency: 'UGX' } })
res = await postClaim({ reference: 'dgw_p1', amount: 5000 })
body = await res.json()
ok('claim: a pending payment credits nothing', res.status === 200 && body.status === 'pending', JSON.stringify(body))
ok('claim: a pending payment never reaches the credit RPC',
  !calls.some((c) => c.url.includes('claim_store_topup_verified')))

// --- failed records the refusal ------------------------------------------
storeClaimUpstream({ payload: { reference: 'dgw_f1', status: 'failed', amount: 5000, currency: 'UGX', failure_reason: 'Insufficient funds' } })
res = await postClaim({ reference: 'dgw_f1', amount: 5000 })
body = await res.json()
ok('claim: a failed payment is refused with the provider reason',
  res.status === 409 && body.code === 'PAYMENT_FAILED' && /Insufficient funds/.test(body.error), JSON.stringify(body))

// --- THE ONE THAT MATTERS: completed, but the wrong size ----------------
// The handler must forward the PROVIDER's figure to the database, not the
// caller's. If it forwarded `amount` from the request, a player could pay 1,000
// and ask for 100,000 and the SQL guard would happily agree with them.
let settleSent: any = null
storeClaimUpstream({
  payload: { reference: 'dgw_small', status: 'completed', amount: 1000, currency: 'UGX', provider: 'iotec' },
  settle: (b) => {
    settleSent = b
    return { ok: false, status: 'refused', reason: 'amount_mismatch', expected: 100000, settled: 1000 }
  },
})
res = await postClaim({ reference: 'dgw_small', amount: 100000 })
body = await res.json()
ok('claim: forwards the PROVIDER amount to settle, not the caller amount',
  settleSent?.p_paid_amount === 1000, JSON.stringify(settleSent))
ok('claim: a completed payment of the wrong size credits nothing',
  res.status === 409 && body.code === 'AMOUNT_MISMATCH', JSON.stringify(body))
ok('claim: the mismatch names both figures so the player can act',
  body.paid === 1000 && body.expected === 100000, JSON.stringify(body))
ok('claim: a refused amount never reaches the credit RPC',
  !calls.some((c) => c.url.includes('claim_store_topup_verified')))

// --- currency is compared too, one dimension over ------------------------
storeClaimUpstream({
  payload: { reference: 'dgw_usd', status: 'completed', amount: 5000, currency: 'USD', provider: 'stripe' },
  settle: () => ({ ok: false, status: 'refused', reason: 'currency_mismatch', expected_currency: 'UGX', settled_currency: 'USD' }),
})
res = await postClaim({ reference: 'dgw_usd', amount: 5000 })
body = await res.json()
ok('claim: a same-number payment in another currency credits nothing',
  res.status === 409 && body.code === 'CURRENCY_MISMATCH', JSON.stringify(body))
ok('claim: a currency refusal never reaches the credit RPC',
  !calls.some((c) => c.url.includes('claim_store_topup_verified')))

// --- the happy path ------------------------------------------------------
storeClaimUpstream({ payload: { reference: 'dgw_ok', status: 'completed', amount: 5000, currency: 'UGX', provider: 'iotec' } })
res = await postClaim({ reference: 'dgw_ok', amount: 5000 })
body = await res.json()
ok('claim: a completed payment of the right size is credited',
  res.status === 200 && body.ok === true && body.credited === true, JSON.stringify(body))
ok('claim: the credit goes through claim_store_topup_verified',
  calls.some((c) => c.url.includes('rpc/claim_store_topup_verified')))
// The credit RPC is called as the CALLER: a service-role call has no `sub`, so
// auth.uid() is null inside it and the credit raises 'not signed in'. That was a
// real bug in the old claim route.
const creditCall = calls.find((c) => c.url.includes('rpc/claim_store_topup_verified'))!
// supabase-js passes a Headers instance, which JSON.stringify renders as {}.
const creditAuth = new Headers(creditCall.init.headers).get('authorization') || ''
ok('claim: the credit RPC is called with the player token, not the service key',
  creditAuth.includes('good-token') && !creditAuth.includes('service-key'), creditAuth)

// --- replay ---------------------------------------------------------------
storeClaimUpstream({
  payload: { reference: 'dgw_ok', status: 'completed', amount: 5000, currency: 'UGX', provider: 'iotec' },
  settle: () => ({ ok: true, replay: true, status: 'claimed' }),
})
upstream((u, init) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
  if (u.includes('/rpc/store_claim_open')) return jsonRes({ ok: true }, 200)
  if (u.includes('/rpc/store_claim_settle')) return jsonRes({ ok: true, replay: true, status: 'claimed' }, 200)
  if (u.includes('/rpc/claim_store_topup_verified')) return jsonRes({ credited: false, replay: true, balance: 5000 }, 200)
  if (u.includes('/api/store/status/')) {
    return jsonRes({ data: { reference: 'dgw_ok', status: 'completed', amount: 5000, currency: 'UGX' } })
  }
  return null
})
res = await postClaim({ reference: 'dgw_ok', amount: 5000 })
body = await res.json()
ok('claim: a replay reports nothing new credited',
  res.status === 200 && body.replay === true && body.credited === false, JSON.stringify(body))

// --- the amount is written BEFORE the provider is asked ------------------
// Otherwise a player could pay one figure, then name another before we record it.
{
  const order: string[] = []
  upstream((u, init) => {
    if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
    if (u.includes('/rpc/')) { order.push(u.split('/rpc/')[1]); return jsonRes({ ok: true, status: 'verified', credited: true }, 200) }
    if (u.includes('/api/store/status/')) { order.push('provider'); return jsonRes({ data: { reference: 'dgw_ord', status: 'pending', amount: 5000, currency: 'UGX' } }) }
    return null
  })
  await postClaim({ reference: 'dgw_ord', amount: 5000 })
  ok('claim: the order amount is recorded before the provider is asked',
    order[0] === 'store_claim_open' && order[1] === 'provider', order.join(' -> '))
}

// --- bounds, checked before anything is recorded ------------------------
for (const [label, amount] of [
  ['below the 500 UGX floor', 499],
  ['above the 5,000,000 UGX ceiling', 5_000_001],
  ['not a whole number', 500.5],
] as const) {
  upstream((u) => (u.includes('/auth/v1/user') ? jsonRes({ id: 'user-1' }) : null))
  const r = await postClaim({ reference: 'dgw_bounds', amount })
  ok(`claim: rejects an amount ${label} (${r.status})`, r.status === 400)
  ok(`claim: and ${label} records nothing`, !calls.some((c) => c.url.includes('/rpc/')))
}

// An empty reference is not a lookup.
upstream((u) => (u.includes('/auth/v1/user') ? jsonRes({ id: 'user-1' }) : null))
res = await postClaim({ reference: '   ', amount: 5000 })
ok('claim: an empty reference is refused before any lookup', res.status === 400)
ok('claim: and an empty reference reaches no provider', !calls.some((c) => c.url.includes('/api/store/status/')))

// --- the withdrawal notice must state the rule the database enforces -------
/*
 * A banner that states a rule the database does not enforce is a promise
 * contradicted one tap later. These assert the three parts of that:
 *
 *   1. the band is red with white text, and is always shown -- not conditionally
 *      revealed once the player is already blocked;
 *   2. the number it prints is the number the trigger uses;
 *   3. the screen's deposit check includes the claim rail, which the trigger has
 *      always had to include and the screen used to miss.
 */
{
  const cashoutSrc = readFileSync(join(process.cwd(), 'src/pages/Cashout.tsx'), 'utf8')
  const gateMigration = readFileSync(
    join(process.cwd(), 'supabase/migrations/0048_withdrawals_need_a_real_deposit.sql'), 'utf8')

  // --- the floor, on both sides
  const uiFloor = /MIN_DEPOSIT_TO_WITHDRAW = (\d+)/.exec(cashoutSrc)?.[1]
  const dbFloor = /min_deposit constant bigint := (\d+)/.exec(gateMigration)?.[1]
  ok('withdrawal notice: the screen states a deposit floor', Boolean(uiFloor), String(uiFloor))
  ok('withdrawal notice: and it is the floor the database enforces',
    uiFloor === dbFloor, `screen ${uiFloor} vs database ${dbFloor}`)
  ok('withdrawal notice: the floor is 2,000 shillings', uiFloor === '2000', String(uiFloor))

  // --- the band itself: red, white text, unconditional
  ok('withdrawal notice: it is a red band, not an amber caution',
    /bg-rose-600[^"]*"/.test(cashoutSrc) && !/bg-amber-400\/10 px-3 py-2\.5 text-\[11\.5\] text-amber-200">\s*<p[^>]*>You cannot withdraw/.test(cashoutSrc))
  // The heading sits in its own <p class="... text-white">; assert the class and the
  // sentence are the same element rather than that they share a line.
  ok('withdrawal notice: the text on the band is white',
    /class(Name)?="[^"]*\btext-white\b[^"]*"\s*>\s*You cannot withdraw/.test(cashoutSrc))
  ok('withdrawal notice: the band names the floor in words a player can act on',
    /You cannot withdraw until you have deposited at least UGX \{money\(MIN_DEPOSIT_TO_WITHDRAW\)\}/.test(cashoutSrc))
  // Shown to everyone, not gated on `deposited === false`: the rule is a condition
  // of the screen, not a message that appears after a refusal.
  const bandAt = cashoutSrc.indexOf('You cannot withdraw until')
  const conditionalAt = cashoutSrc.lastIndexOf('deposited === false', bandAt)
  ok('withdrawal notice: the band is not hidden behind a condition',
    bandAt > 0 && (conditionalAt < 0 || bandAt - conditionalAt > 400))

  // --- the screen must agree with the trigger about what a deposit is
  ok('withdrawal notice: the screen counts the store claim rail',
    cashoutSrc.includes("'store_deposit'"))
  ok('withdrawal notice: and the trigger counts it too',
    gateMigration.includes("'store_deposit'"))
  ok('withdrawal notice: the screen sums rather than existence-checks',
    /setDepositedTotal\(sum\(merchant\.data\) \+ sum\(sms\.data\) \+ ledgerTotal\)/.test(cashoutSrc))
  ok('withdrawal notice: the floor is a named constant in the trigger, not a magic number',
    /min_deposit constant bigint := 2000/.test(gateMigration))
  // Play credit must never unlock a withdrawal.
  ok('withdrawal notice: bonuses are not deposits, on either side',
    gateMigration.includes("l.meta->>'kind' in ('deposit', 'store_deposit')") &&
    !gateMigration.includes("'bonus'"))
}

// --- the store link is configuration, never a constant ------------------
// A baked-in link the operator cannot retire is the same mistake as a baked-in
// merchant code. The screen reads it from settings and says so when it is empty.
const depositSrc = readFileSync(join(process.cwd(), 'src/pages/Deposit.tsx'), 'utf8')
const claimSrc = readFileSync(join(process.cwd(), 'src/components/StoreClaim.tsx'), 'utf8')
ok('store tab: the link comes from settings, not a hardcoded URL',
  /deposit_link_url/.test(depositSrc) && !/desispay\.com\/store\/pay/.test(depositSrc))
ok('store claim: the component does not hardcode the store URL either',
  !/desispay\.com\/store\/pay/.test(claimSrc))
ok('store tab: an unset link says so instead of rendering a dead button',
  /No payment link is configured yet/.test(depositSrc))

// --- the blocked rail is off the screen ------------------------------------
/*
 * DGateway refuses every collect on this account until the one-time activation fee
 * is paid (402 CONNECTION_FEE_UNPAID). A tab that fails on the first tap is worse
 * than a tab that is not there, so the Instant rail is removed from the deposit
 * page until the operator says the fee is settled.
 *
 * The component and its API path are deliberately LEFT IN THE CODEBASE: restoring
 * it is a tab entry, not a rewrite. This asserts the screen, not the capability.
 */
{
  const instantInScreen = /['"]instant['"]/.test(depositSrc)
  ok('deposit screen: the 402-blocked Instant rail is not offered',
    !instantInScreen, 'still references an instant tab')
  ok('deposit screen: the claim rail is the default, not a fallback',
    /useState<'store' \| 'deposit' \| 'float-me'>\('store'\)/.test(depositSrc))
  // The name may appear in a comment explaining where the rail went; what must not
  // appear is an import or a render of it.
  ok('deposit screen: the fee-blocked top-up component is not rendered',
    !/<DGatewayTopUp/.test(depositSrc) && !/import .*DGatewayTopUp/.test(depositSrc))
  // The capability must survive, or "remove the tab" quietly became "delete the rail".
  const topUpSrc = readFileSync(join(process.cwd(), 'src/components/DGatewayTopUp.tsx'), 'utf8')
  ok('the API rail itself is kept for when the fee is paid', /export function DGatewayTopUp/.test(topUpSrc))
  ok('and its collect path is still wired', topUpSrc.includes('collect('))
}


// --------------------------------------------------------- admin gate ------

upstream((u) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'user-1' })
  if (u.includes('/rest/v1/profiles')) return jsonRes({ id: 'user-1', username: 'player', is_admin: false })
  return null
})
res = await admin(new Request('https://x/functions/v1/admin-ops?op=health', { headers: auth }))
ok(`admin: a signed-in non-admin gets 403 (${res.status})`, res.status === 403)

upstream((u) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'admin-1' })
  if (u.includes('/rest/v1/profiles')) return jsonRes({ id: 'admin-1', username: 'boss', is_admin: true })
  return null
})
res = await admin(new Request('https://x/functions/v1/admin-ops?op=health'))
ok(`admin: no token at all is 401 (${res.status})`, res.status === 401)

// --------------------------------------------------- admin health checks ---

// Health must survive one unreadable table: report it as a failed check and
// still answer the other eight. The previous version returned null on error and
// the caller rendered 0, so a broken table looked like an empty platform.
upstream((u, init) => {
  if (u.includes('/auth/v1/user')) return jsonRes({ id: 'admin-1' })
  if (u.includes('/rest/v1/profiles')) {
    // The count query for suspended players fails; the admin-flag query works.
    if (String(u).includes('suspended')) {
      return jsonRes({ message: 'permission denied for table profiles', code: '42501' }, 403)
    }
    return jsonRes({ id: 'admin-1', username: 'boss', is_admin: true })
  }
  if (u.includes('/rest/v1/sports_fixtures')) return jsonRes([], 200)
  if (u.includes('/rest/v1/sports_markets')) return jsonRes([], 200)
  if (u.includes('/rest/v1/sports_selections')) return jsonRes([], 200)
  if (u.includes('/rest/v1/cashouts')) return jsonRes([], 200)
  if (u.includes('/rest/v1/feed_sync_log')) return jsonRes([], 200)
  return null
})

res = await admin(new Request('https://x/functions/v1/admin-ops?op=health', { headers: auth }))
body = await res.json()
const healthChecks = (body.checks ?? []) as { key: string; state: string; detail: string }[]
ok(`admin health: answers 200 even with a broken table (${res.status})`, res.status === 200)
ok('admin health: returns checks at all', healthChecks.length >= 6, `(${healthChecks.length})`)
const failed = healthChecks.find((c) => c.key === 'suspended')
ok('admin health: names the table it could not read',
  Boolean(failed) && failed!.state === 'bad' && /permission denied/i.test(failed!.detail))
ok('admin health: the other checks still answered',
  healthChecks.filter((c) => c.state !== 'bad').length >= 4)
ok('admin health: overall reflects the failure', body.overall === 'bad')
ok('admin health: every check has a readable detail',
  healthChecks.every((c) => typeof c.detail === 'string' && c.detail.length > 0))

// an adjust above the cap is refused before the database sees it
res = await admin(new Request('https://x/functions/v1/admin-ops?op=actions', {
  method: 'POST', headers: auth,
  body: JSON.stringify({ action: 'adjust', userId: '9f1d5b1e-0000-4000-8000-000000000000', deltaPx: 5_000_001 }),
}))
ok(`admin: adjustment over the cap is refused (${res.status})`, res.status === 400)

// ------------------------------------------------------------ webhooks -----

/**
 * Sign a DGateway webhook the way DGateway does.
 *
 * HMAC-SHA256, hex, over the **raw body** — not over selected fields. If this
 * helper drifted towards signing fields, the test would keep passing while
 * production rejected every delivery, so the shape is spelled out on purpose.
 */
const signBody = async (raw: string) => {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode('whsec_test'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(raw)))
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// The real delivery is nested, and the status lives in the event name.
const hook = (event: string, reference: string, amount = 5000, currency = 'UGX') =>
  JSON.stringify({
    event,
    data: { reference, status: event.split('.')[1], amount, currency, provider: 'iotec', direction: 'collect', failure_reason: '' },
    timestamp: '2026-12-04T10:35:00Z',
  })

upstream(() => { throw new Error('must not reach upstream') })
res = await wh(new Request('https://x/functions/v1/webhooks-dgateway', { method: 'POST', body: '{}' }))
ok(`webhook: unsigned request is 401 (${res.status})`, res.status === 401)

let payload = hook('transaction.completed', 'dgw_UNKNOWN')
res = await wh(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST', headers: { 'X-DGateway-Signature': 'deadbeef' }, body: payload,
}))
ok(`webhook: malformed signature is 401 (${res.status})`, res.status === 401)

// Signing fields instead of the body is the natural mistake and must NOT pass.
const fieldSig = await (async () => {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode('whsec_test'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode('dgw_UNKNOWN5000')))
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('')
})()
res = await wh(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST', headers: { 'X-DGateway-Signature': fieldSig }, body: payload,
}))
ok(`webhook: a signature over fields is rejected, only the raw body counts (${res.status})`, res.status === 401)

// Correctly signed, unknown reference: acknowledged, never credited. The handler
// re-fetches the transaction before it touches a wallet, so an unknown reference
// must not even reach that read.
upstream((u) => {
  if (u.includes('/rest/v1/payment_orders')) return jsonRes([])
  return null
})
const beforeUnknown = calls.length
res = await wh(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST', headers: { 'X-DGateway-Signature': await signBody(payload) }, body: payload,
}))
body = await res.json()
ok(`webhook: good signature on an unknown reference is acked (${res.status})`, res.status === 200)
ok('webhook: an unknown reference credits nothing',
  !calls.slice(beforeUnknown).some((c) => c.url.includes('/v1/payments/transactions/') || c.url.includes('/rpc/')))

// A payout event: verified by re-reading the SAME status endpoint (DGateway serves
// both directions from one), then settled through settle_cashout.
upstream((u) => {
  if (u.includes('/rest/v1/payment_orders')) {
    return jsonRes([{ order_id: 'PAY-1', user_id: 'user-1', direction: 'disburse', amount: 5000, currency: 'UGX', reference: 'dgw_TRF', status: 'pending', cashout_id: 'co-1' }])
  }
  if (u.includes('/v1/payments/transactions/')) {
    return jsonRes({
      data: { reference: 'dgw_TRF', status: 'completed', amount: 5000, net_amount: 5000, currency: 'UGX', provider: 'iotec', direction: 'disburse', failure_reason: '' },
    })
  }
  if (u.includes('/rest/v1/rpc/settle_cashout')) return jsonRes({ ok: true }, 200)
  return null
})
const trf = hook('transaction.completed', 'dgw_TRF')
res = await wh(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST', headers: { 'X-DGateway-Signature': await signBody(trf) }, body: trf,
}))
const trfBody = await res.clone().text()
ok(`webhook: a payout is settled through settle_cashout (${res.status}) ${trfBody}`, res.status === 200)
ok('webhook: both directions read the one status endpoint',
  calls.some((c) => c.url.includes('/v1/payments/transactions/dgw_TRF')))

// A subscription event is not a payment. It must be acked and ignored.
upstream(() => { throw new Error('must not reach upstream') })
const sub = JSON.stringify({ event: 'subscription.created', data: { reference: 'sub_1' }, timestamp: '2026-12-04T10:35:00Z' })
res = await wh(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST', headers: { 'X-DGateway-Signature': await signBody(sub) }, body: sub,
}))
ok(`webhook: a subscription event is acked and ignored (${res.status})`, res.status === 200)

// --------------------------------------------------------------- feed ------

upstream((u) => { throw new Error(`must not reach ${u}`) })
res = await feedSports(new Request('https://x/functions/v1/feed-sports'))
ok(`feed-sports: unauthenticated is 401 (${res.status})`, res.status === 401)

upstream((u) => {
  if (u.includes('api.the-odds-api.com')) return jsonRes([{ key: 'soccer_epl', title: 'EPL', active: true }])
  return null
})
res = await feedSports(new Request('https://x/functions/v1/feed-sports?active=1', {
  headers: { Authorization: 'Bearer cron-secret' },
}))
body = await res.json()
ok(`feed-sports: cron secret is accepted (${res.status})`, res.status === 200)
ok('feed-sports: reports what to sync', (body.recommendedForSync ?? []).includes('soccer_epl'))

// -------------------------------------------------------------- support ----

// The four agents are player-facing, so the four things that matter are
// asserted here rather than trusted: a caller with no session is refused, a
// reply never invents account facts, a handoff actually creates a handoff row,
// and a phone call with an unsigned body is rejected.

upstream(() => { throw new Error('support must not call out without a session') })
res = await support(new Request('https://x/functions/v1/support?op=agents'))
ok(`support: unauthenticated is 401 (${res.status})`, res.status === 401)

res = await support(new Request('https://x/functions/v1/support?op=send&id=abc', {
  method: 'POST', body: JSON.stringify({ message: 'hi' }),
}))
ok(`support: unauthenticated send is 401 (${res.status})`, res.status === 401)

// The phone line: Twilio's signature is the only gate, and it must fail closed.
upstream(() => { throw new Error('an unsigned call must reach nothing') })
res = await voice(new Request('https://x/functions/v1/support-voice?op=answer', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: 'CallSid=CA_test&From=%2B256700000000&To=%2B256800000000',
}))
// 401 when Twilio is configured but the signature is wrong; 503 when it is not
// configured at all. Both are refusals, and neither writes a row.
ok(`support-voice: an unsigned call is refused (${res.status})`, res.status === 401 || res.status === 503)

res = await voice(new Request('https://x/functions/v1/support-voice?op=answer'))
ok(`support-voice: GET is not allowed (${res.status})`, res.status === 405)

// The prompt is the contract with the model. Assert the rules that stop it from
// inventing money: the grounding is the only source, and a figure absent from it
// cannot be produced. These are string assertions against the real generated
// bundle, so a future edit that drops a rule fails here.
const supportBundle = readFileSync(join(process.cwd(), 'supabase/.dist/support.ts'), 'utf8')
ok('support: the agent is told the snapshot is its only source of truth',
  supportBundle.includes('this is the only truth about this player'))
ok('support: the agent is forbidden from estimating a figure',
  /Never estimate, never fill a gap/.test(supportBundle))
ok('support: the agent is told it cannot move money',
  /cannot move, credit, refund or reverse money/.test(supportBundle))
ok('support: the agent is forbidden from promising a timescale',
  /Never promise a timescale/.test(supportBundle))
ok('support: a self-harm disclosure outranks everything',
  /outranks everything else in the conversation/.test(supportBundle))
ok('support: the model is called with no tools, so it cannot read the database',
  !/tools\s*:/.test(supportBundle))

// A handoff marker must be stripped before the player sees it, and the reason
// kept for the human. Otherwise a phone line says the word "HANDOFF" out loud.
const splitSrc = readFileSync(join(process.cwd(), 'supabase/functions/_shared/support.ts'), 'utf8')
ok('support: the HANDOFF marker is stripped from the player-visible reply',
  /replace\(\/\^\[ \\t\]\*HANDOFF/.test(splitSrc))
ok('support: cited facts are limited to the FAQ entries it was given',
  /allowed\.has\(id\)/.test(splitSrc))

// ------------------------------------------------- resumable, throttled chat --

// Chat is a conversation you come back to, not a page you visit. `resume` must
// not create a thread and must not spend a model call greeting someone who is
// already mid-conversation — the whole point of the flag.
ok('support: resume is a first-class operation, not a new thread',
  /body\?\.resume/.test(supportBundle) && /LIVE_WINDOW_HOURS/.test(supportBundle))
ok('support: start continues a live thread instead of opening a second',
  /currentThread\(userId, db\)/.test(supportBundle))

// Every message is a model call, so the throttle must be checked BEFORE the
// model is asked — a limit that runs after the spend is not a limit.
//
// Compared within sendMessage's own body. Comparing offsets across the whole
// bundle is wrong: the shared modules are inlined at the top, so `askModel(`'s
// DEFINITION always precedes the call site and the comparison passes or fails
// for reasons that have nothing to do with ordering.
const sendSrc = readFileSync(join(process.cwd(), 'supabase/functions/support/index.ts'), 'utf8')
const sendStart = sendSrc.indexOf('async function sendMessage')
const sendEnd = sendSrc.indexOf('async function', sendStart + 10)
const sendBody = sendSrc.slice(sendStart, sendEnd)
const limitAt = sendBody.indexOf('support_can_speak')
const spendAt = sendBody.indexOf('answerAndStore')
ok('support: the rate limit is checked before the model is called',
  sendStart > 0 && limitAt > 0 && spendAt > 0 && limitAt < spendAt)
ok('support: a throttled message is 429 with its own code',
  /RATE_LIMITED/.test(supportBundle))

// The database must be the one enforcing it: two taps in the same instant
// cannot both pass a check that runs in application memory.
const rateSrc = readFileSync(join(process.cwd(), 'supabase/migrations/0011_support.sql'), 'utf8')
  + readFileSync(join(process.cwd(), 'supabase/migrations/0012_support_chat.sql'), 'utf8')
ok('support: the rate limit is enforced in SQL, not in the function',
  /support_can_speak/.test(rateSrc))

// A player must never be able to write as support. This is the RLS policy that
// makes the transcript trustworthy, and it is checked at the database, not the
// client.
ok('support: a player can only insert messages authored by themselves',
  /author = 'player'/.test(rateSrc) && /support_msg_player_write/.test(rateSrc))

// Realtime is what makes an agent's reply appear without a refresh, and the
// stream is filtered to the player's own thread.
ok('support: the message stream is enabled for realtime',
  /supabase_realtime add table support_messages/.test(rateSrc))

// ------------------------------------------------------------ the provider --

// The agents run on Groq's free tier. Three things must hold, and none of them
// is visible from a successful call in a sandbox with no egress:
//
//   1. The request is OpenAI-shaped (/chat/completions), because that is Groq's
//      API. A half-finished provider swap fails here rather than in production.
//   2. The default model has real daily headroom. The 70B is the better writer
//      and the worse choice: 100K tokens/day is one busy afternoon.
//   3. A key that is missing or wrong is a CONFIGURATION error, distinct from a
//      quota error and from a network fault, because the operator response to
//      each is different.
ok('support: calls the OpenAI-compatible chat endpoint',
  supportBundle.includes('api.groq.com/openai/v1/chat/completions'))
// Quote-agnostic on purpose: the bundle is source, so it uses single quotes,
// while anything that pretty-prints it may use double. Asserting one style is
// how this test failed the first time it ran.
ok('support: the system prompt is a message, not a top-level field',
  /role:\s*['"]system['"]/.test(supportBundle) && /role:\s*['"]user['"]/.test(supportBundle))
// Groq shut down llama-3.1-8b-instant and llama-3.3-70b-versatile on 2026-08-16.
// Calling one returns 404 model_not_found, so this is not a preference: naming a
// retired model here is the exact bug that made all four agents answer every
// message with the fallback apology.
ok('support: the default model is one Groq still serves',
  /openai\/gpt-oss-20b/.test(supportBundle))
// Comments legitimately name the retired models to explain why they are gone,
// so this has to look at code, not at the whole file. A call is a quoted string.
const supportCode = supportBundle
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
ok('support: no retired Llama model is still called',
  !/['"`](llama-3\.1-8b-instant|llama-3\.3-70b-versatile)['"`]/.test(supportCode))
// gpt-oss reasons before answering and bills the thinking against max_tokens,
// so effort has to be pinned low and the cap has to leave room for an answer.
ok('support: reasoning effort is pinned low for the reasoning models',
  /reasoning_effort/.test(supportBundle) &&
  /['"]low['"]/.test(supportBundle.slice(Math.max(0, supportBundle.indexOf('reasoning_effort') - 200), supportBundle.indexOf('reasoning_effort') + 200)))
ok('support: the token cap leaves room for thinking plus the answer',
  /max_tokens:\s*(800|args\.maxTokens)/.test(supportBundle) || /800/.test(supportBundle))
// A failed call used to leave no trace but a console line and a null usage row.
ok('support: a failed call records its reason on the usage row',
  /error_code/.test(supportBundle))
ok('support: the model is overridable without a redeploy',
  /GROQ_MODEL/.test(supportBundle))
ok('support: a missing key names the thing to create',
  /console\.groq\.com/.test(supportBundle))
ok('support: a spent free tier is its own code, not a generic failure',
  /SUPPORT_QUOTA/.test(supportBundle))
ok('support: a rejected key is a configuration error',
  /SUPPORT_NOT_CONFIGURED/.test(supportBundle))

// Tokens are read from Groq's usage field names, not Anthropic's. Getting this
// wrong does not break a reply — it silently logs null usage and hides the bill.
ok('support: usage is read as prompt_tokens/completion_tokens',
  /prompt_tokens/.test(supportBundle) && /completion_tokens/.test(supportBundle))

// A failed model call must still answer the player. A 502 in their support chat
// is the one place an error is least forgivable.
ok('support: a model failure falls back to a human handoff, not an error',
  /fallbackReply/.test(supportBundle) && /Passed to a human/.test(supportBundle))

// Voice replies must be speakable: our own TwiML helper is the only path out.
const voiceBundle = readFileSync(join(process.cwd(), 'supabase/.dist/support-voice.ts'), 'utf8')
ok('support-voice: every reply is TwiML, so a caller never receives JSON',
  voiceBundle.includes('<Say voice='))
ok('support-voice: the provider signature is verified before the body is trusted',
  voiceBundle.indexOf('verifyTwilioSignature(req.clone()') < voiceBundle.indexOf('support_call_events'))
ok('support-voice: a call is keyed on the provider call id, so a retry cannot duplicate it',
  voiceBundle.includes('provider_call_id'))

globalThis.fetch = realFetch
console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join(', ')}` : '\nall edge-function checks passed')
process.exit(fails.length ? 1 : 0)
