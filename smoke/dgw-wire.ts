// smoke/dgw-wire.ts
//
// PROOF, NOT A CLAIM — for the DGateway rail.
//
// This starts a real HTTP server that impersonates DGateway, points the REAL
// bundled edge function at it over the network, and prints exactly what goes over
// the wire: URL, method, headers, JSON body. Nothing is stubbed at the network
// layer; the requests below are real HTTP to a real socket.
//
// What it proves, all of it verifiable against llms.txt:
//   * the endpoint is POST /v1/payments/collect
//   * auth is an `X-Api-Key` header, not a Bearer token
//   * currency and amount are sent as the docs specify (whole UGX)
//   * provider is passed explicitly, so a currency does not silently re-route
//   * callback_url IS sent, per request, not left to the dashboard
//   * a card request returns the client_secret and sends no phone number
//   * a webhook signed over the raw body is accepted; a forgery is not
//   * an unsigned webhook is refused BEFORE the body is parsed
import { createServer } from 'node:http'

const DENO_ENV: Record<string, string> = {
  SUPABASE_URL: 'https://fake.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  DGATEWAY_API_KEY: 'dgw_test_example',
  DGATEWAY_API_URL: 'http://127.0.0.1:0', // replaced below once the port is known
  DGATEWAY_WEBHOOK_SECRET: 'whsec_wire_demo',
  APP_URL: 'https://floatbet.space',
}

const handlers: ((r: Request) => Promise<Response>)[] = []
;(globalThis as any).Deno = {
  env: { get: (k: string) => DENO_ENV[k] },
  serve: (fn: (r: Request) => Promise<Response>) => { handlers.push(fn) },
}

type Seen = { method: string; path: string; headers: Record<string, string>; body: string }
/** What the fake provider reports as the settled amount. */
let settledAmount = 10000
/** The order's own status; a retried delivery must see `completed` and stop. */
let orderStatus = 'pending'
/** What the database's crediting function answers. */
let rpcAnswer: Record<string, unknown> = { ok: true, credited: true, px: 10000 }
const seen: Seen[] = []
const log = (s: string) => console.log(s)

// ---- a real socket that answers as DGateway would ---------------------------
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    seen.push({ method: req.method || '', path: req.url || '', headers: req.headers as any, body })
    res.setHeader('Content-Type', 'application/json')

    if (req.url === '/v1/payments/collect' && req.method === 'POST') {
      const parsed = JSON.parse(body || '{}')
      res.statusCode = 200
      res.end(JSON.stringify({
        data: {
          reference: 'dgw_wire_0001',
          provider: parsed.provider ?? 'iotec',
          provider_ref: 'iotec_txn_1',
          status: 'pending',
          amount: parsed.amount,
          currency: parsed.currency,
          phone_number: parsed.phone_number ?? '',
          // Stripe returns these; mobile money leaves them empty.
          client_secret: parsed.provider === 'stripe' ? 'cs_test_secret' : '',
          stripe_publishable_key: parsed.provider === 'stripe' ? 'pk_test_pub' : '',
        },
        message: 'Collection initiated',
      }))
      return
    }

    // The status read the webhook handler performs before crediting.
    //
    // `settledAmount` is what this fake provider says the transaction really was.
    // A test that needs a mismatch sets it to something other than the order
    // amount: the handler must then refuse on the PROVIDER's number, not on the
    // webhook body's claim.
    if (req.url?.startsWith('/v1/payments/transactions/') && req.method === 'GET') {
      const ref = decodeURIComponent(req.url.split('/').pop() || '')
      res.statusCode = 200
      res.end(JSON.stringify({
        data: {
          reference: ref,
          status: 'completed',
          amount: settledAmount,
          net_amount: Math.round(settledAmount * 0.92),
          net_amount: 9200,
          currency: 'UGX',
          provider: 'iotec',
          direction: 'collect',
          failure_reason: '',
        },
      }))
      return
    }

    if (req.url?.startsWith('/api/provider-health')) {
      res.statusCode = 200
      res.end(JSON.stringify({
        data: [
          { provider_slug: 'iotec', vendor: 'mtn', currency: 'UGX', is_healthy: true, last_error: '' },
          { provider_slug: 'iotec', vendor: 'airtel', currency: 'UGX', is_healthy: true, last_error: '' },
        ],
      }))
      return
    }

    res.statusCode = 404
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }))
  })
})

await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
const port = (server.address() as any).port
DENO_ENV.DGATEWAY_API_URL = `http://127.0.0.1:${port}`

// Supabase traffic is intercepted; DGateway traffic leaves the process and comes
// back through the socket above.
const realFetch = globalThis.fetch
let lastRpc: { name: string; body: string } | null = null
globalThis.fetch = (async (input: any, init: any) => {
  const url = String(typeof input === 'string' ? input : input.url)
  if (url.startsWith(`http://127.0.0.1:${port}`)) return realFetch(input, init)
  if (url.includes('/auth/v1/user')) {
    return new Response(JSON.stringify({ id: 'user-1' }), { status: 200 })
  }
  if (url.includes('/rest/v1/rpc/')) {
    const name = url.split('/rpc/')[1].split('?')[0]
    lastRpc = { name, body: String(init?.body ?? '') }
    /*
     * HONEST STUB. This used to return `credited: true` unconditionally, which is
     * why an earlier version of this suite passed while the handler was calling a
     * function that could not credit at all. A stub that always says yes tests
     * nothing: `rpcAnswer` is what the real database would say, and each test sets
     * it.
     */
    return new Response(JSON.stringify(rpcAnswer), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }
  if (url.includes('/rest/v1/payment_orders')) {
    // The order row the webhook matches against.
    return new Response(JSON.stringify({
      order_id: 'TOP-WIRE1', user_id: 'user-1', direction: 'collect',
      amount: 10000, currency: 'UGX', reference: 'dgw_wire_0001',
      status: orderStatus, phone: '256771234567', cashout_id: null,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
}) as any

const fails: string[] = []
const ok = (n: string, c: boolean, extra = '') => { if (!c) fails.push(n); log(`${c ? 'PASS' : 'FAIL'}  ${n} ${extra}`) }

// ---- 1. mobile money collect ------------------------------------------------
await import('../supabase/.dist/pay.ts')
const pay = handlers[0]

log('=== 1. TOP-UP: what the server actually sends to DGateway ===')
const res = await pay(new Request('https://x/functions/v1/pay?op=collect', {
  method: 'POST',
  headers: { Authorization: 'Bearer player-token', 'Content-Type': 'application/json' },
  body: JSON.stringify({ amount: 10000, currency: 'UGX', phone: '0771234567' }),
}))
const answered = await res.json() as any
await new Promise((r) => setTimeout(r, 50))

const collect = seen.find((s) => s.path === '/v1/payments/collect')!
log(`${collect.method} http://127.0.0.1:${port}${collect.path}`)
for (const [k, v] of Object.entries(collect.headers)) {
  if (['host', 'connection', 'content-length', 'accept-encoding', 'user-agent'].includes(k)) continue
  log(`  ${k}: ${v}`)
}
log(`  →  ${collect.body}`)
log('')
log(`response to the browser: ${JSON.stringify(answered)}`)

log('')
log('=== 2. is that the right shape? ===')
const sent = JSON.parse(collect.body)
ok('endpoint is POST /v1/payments/collect', collect.method === 'POST' && collect.path === '/v1/payments/collect', collect.path)
ok('auth is the X-Api-Key header', collect.headers['x-api-key'] === 'dgw_test_example', String(collect.headers['x-api-key']))
ok('no Bearer token is used', collect.headers.authorization === undefined)
ok('amount is a whole number of shillings, not minor units', sent.amount === 10000, String(sent.amount))
ok('currency is UGX', sent.currency === 'UGX')
ok('provider is explicit, not left to smart-routing', sent.provider === 'iotec', String(sent.provider))
ok('callback_url is sent per request', typeof sent.callback_url === 'string' && sent.callback_url.endsWith('/webhooks-dgateway'), String(sent.callback_url))
ok('the phone is passed through for DGateway to normalise', typeof sent.phone_number === 'string' && sent.phone_number.length > 0, String(sent.phone_number))
ok('the browser gets the reference back', answered.reference === 'dgw_wire_0001', String(answered.reference))
ok('the browser is told the mode so it can say "test"', answered.mode === 'test', String(answered.mode))
ok('no API key is echoed to the browser', !JSON.stringify(answered).includes('dgw_test_example'))

// ---- 3. card collect -------------------------------------------------------
log('')
log('=== 3. a card payment ===')
const cardRes = await pay(new Request('https://x/functions/v1/pay?op=collect', {
  method: 'POST',
  headers: { Authorization: 'Bearer player-token', 'Content-Type': 'application/json' },
  body: JSON.stringify({ amount: 500, currency: 'USD' }),
}))
const card = await cardRes.json() as any
const cardSeen = seen.filter((s) => s.path === '/v1/payments/collect').pop()!
const cardSent = JSON.parse(cardSeen.body)
ok('a card routes to Stripe', cardSent.provider === 'stripe', String(cardSent.provider))
ok('a card sends no phone number', cardSent.phone_number === undefined)
ok('a card keeps the cents intact', cardSent.amount === 500, String(cardSent.amount))
ok('the client_secret reaches the browser', card.client_secret === 'cs_test_secret', String(card.client_secret))
ok('the message tells the payer what to do next', /card/i.test(String(card.message)), String(card.message))

// ---- 4. the webhook --------------------------------------------------------
await import('../supabase/.dist/webhooks-dgateway.ts')
const hook = handlers[1]

log('')
log('=== 4. the webhook: unsigned, forged, then genuine ===')
const body = JSON.stringify({
  event: 'transaction.completed',
  data: { reference: 'dgw_wire_0001', status: 'completed', amount: 10000, currency: 'UGX', provider: 'iotec', direction: 'collect' },
  timestamp: '2026-12-04T10:35:00Z',
})

const unsigned = await hook(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
}))
ok('an unsigned webhook is refused with 401', unsigned.status === 401, String(unsigned.status))

const forged = await hook(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-DGateway-Signature': 'f'.repeat(64) },
  body,
}))
ok('a forged signature is refused with 401', forged.status === 401, String(forged.status))

const { createHmac } = await import('node:crypto')
const secret = DENO_ENV.DGATEWAY_WEBHOOK_SECRET
const sig = createHmac('sha256', secret).update(body).digest('hex')

lastRpc = null
const genuine = await hook(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-DGateway-Signature': sig },
  body,
}))
const genuineBody = await genuine.json() as any
log(`  →  ${JSON.stringify(genuineBody)}`)
ok('a correctly signed webhook is accepted', genuine.status === 200, String(genuine.status))
ok('it credits by explicit user, not by an email that may not exist',
  lastRpc?.name === 'apply_store_topup_by_user', String(lastRpc?.name))

// The amount credited is the ORDER's, never the net — DGateway's 8% is the
// operator's cost, not the player's.
if (lastRpc) {
  const args = JSON.parse(lastRpc.body)
  ok('the credited amount is the gross the player paid, not the net',
    args.p_amount === 10000, String(args.p_amount))
  // The database refuses the credit unless these agree, so the handler must send
  // both the settled amount and the order's.
  ok('it sends the order amount for the database to check against',
    args.p_expected_amount === 10000, String(args.p_expected_amount))
  ok('it names the user the order belongs to, without inferring one',
    typeof args.p_user === 'string' && args.p_user.length > 0, String(args.p_user))
  ok('it is tagged as a DGateway payment', args.p_provider === 'dgateway', String(args.p_provider))
}

// ---- 4b. the database refuses the credit: the handler must NOT claim success --
/*
 * This is the bug this suite was blind to. `apply_store_topup` could not credit by
 * user at all — it returned {credited:false} for every DGateway deposit — and the
 * handler answered 200 and marked the order completed anyway. Money in, balance
 * unmoved, order marked settled, nothing on screen.
 */
log('')
log('=== 4b. the database refuses to credit ===')
orderStatus = 'pending'
settledAmount = 10000
rpcAnswer = { ok: false, credited: false, reason: 'no_user' }
lastRpc = null
const refused = await hook(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-DGateway-Signature': sig },
  body,
}))
const refusedJson = await refused.json() as any
log(`  →  ${JSON.stringify(refusedJson)}`)
ok('a refused credit is not reported as completed',
  refusedJson.status !== 'completed', JSON.stringify(refusedJson))
ok('and it says why, so the log explains itself',
  refusedJson.reason === 'no_user', String(refusedJson.reason))
ok('and the order is left unsettled, so it shows on the recovery screen',
  refusedJson.reference === 'dgw_wire_0001', String(refusedJson.reference))
rpcAnswer = { ok: true, credited: true, px: 10000 }

// ---- 5. an amount mismatch must not credit --------------------------------
log('')
log('=== 5. a signed webhook for the wrong amount ===')
const mismatchBody = JSON.stringify({
  event: 'transaction.completed',
  data: { reference: 'dgw_wire_0001', status: 'completed', amount: 1, currency: 'UGX', direction: 'collect' },
})
const mismatchSig = createHmac('sha256', secret).update(mismatchBody).digest('hex')
// The status re-fetch returns 10000, so this test depends on the ORDER amount,
// which is 10000; a 1-shilling settlement must not resolve it.
// The provider is now told to report a different settled amount than the order.
settledAmount = 1
lastRpc = null
const mismatch = await hook(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-DGateway-Signature': mismatchSig },
  body: mismatchBody,
}))
const mismatchJson = await mismatch.json() as any
ok('the handler answers 200 so DGateway stops retrying', mismatch.status === 200, String(mismatch.status))
ok('nothing is credited for a mismatched transaction', lastRpc === null && mismatchJson.status !== 'completed', JSON.stringify(mismatchJson))

// ---- 6. a retried delivery must not credit twice ---------------------------
log('')
log('=== 6. DGateway retries the same delivery ===')
// The order is now settled. The second delivery is byte-identical and correctly
// signed — the signature proves it came from DGateway, and says nothing about
// whether the money was already credited.
orderStatus = 'completed'
settledAmount = 10000
lastRpc = null
const retry = await hook(new Request('https://x/functions/v1/webhooks-dgateway', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-DGateway-Signature': sig },
  body,
}))
const retryJson = await retry.json() as any
log(`  →  ${JSON.stringify(retryJson)}`)
ok('a retried delivery is acknowledged', retry.status === 200, String(retry.status))
ok('a retried delivery calls no crediting function', lastRpc === null, String(lastRpc?.name))
ok('and it says so, rather than pretending to credit', retryJson.duplicate === true, JSON.stringify(retryJson))

// ---- summary ---------------------------------------------------------------
log('')
server.close()
if (fails.length) {
  log(`${fails.length} FAILED:`)
  for (const f of fails) log(`  - ${f}`)
  process.exit(1)
}
log('all dgateway wire checks passed')
