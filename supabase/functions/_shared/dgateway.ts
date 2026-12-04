// supabase/functions/_shared/dgateway.ts
//
// DGateway: one API for MTN, Airtel, M-Pesa, Tigo, Stripe, and bank transfers.
//
// Written against https://dgateway.desispay.com/llms.txt (fetched 2026-12-04),
// which is authoritative over the prose brief it replaced. Three places where the
// brief and the live docs disagreed, and the docs won:
//
//   1. POLLING. The brief says GET /v1/transactions/:reference/status. That path
//      does not exist. Polling is POST /v1/webhooks/verify { reference }, and the
//      read-only equivalent is GET /v1/payments/transactions/:ref.
//   2. WEBHOOK SHAPE. The brief's flat { event, reference, provider, ... } is not
//      what arrives. A real delivery is { event: "transaction.completed",
//      data: { reference, status, amount, currency, ... }, timestamp } — the
//      status is in the EVENT NAME and repeated inside data.
//   3. AMOUNTS. Mobile money is whole currency units (5000 = UGX 5,000), not
//      minor units. Stripe USD is cents, as the brief said. Dividing UGX by 100
//      would have credited one shilling where a hundred were paid.
//
// Two more things the brief did not mention and that decide whether money is
// credited correctly:
//
//   • COMMISSION. DGateway takes 8% of every API collect (configurable per app).
//     `amount` is what the customer paid; `net_amount` is what reaches the
//     wallet. Crediting `amount` would overstate the float by the fee.
//   • TEST MODE ALSO HAS LIMITS the integration must survive: Relworx is absent
//     and withdrawals are refused.
import { readEnv } from './http.ts'

export const DEFAULT_BASE = 'https://dgatewayapi.desispay.com'

/** DGateway is a payment rail: 30s is generous and bounded. */
const TIMEOUT_MS = 30_000

export type DgwStatus = 'pending' | 'completed' | 'failed'

/**
 * Is the rail ready to take money? One helper, read by the payment functions AND
 * the admin health screen, so the screen cannot report "healthy" while `pay`
 * refuses every deposit — which is exactly what happened once before.
 */
export function paymentReadiness(): {
  ready: boolean
  mode: 'live' | 'test' | 'unconfigured'
  blockers: string[]
} {
  const key = readEnv('DGATEWAY_API_KEY').trim()
  const secret = readEnv('DGATEWAY_WEBHOOK_SECRET').trim()
  const blockers: string[] = []

  if (!key) {
    blockers.push(
      'DGATEWAY_API_KEY is not set, so no deposit can be requested. ' +
      'Copy it from the DGateway console (My Apps -> API Keys).',
    )
    return { ready: false, mode: 'unconfigured', blockers }
  }
  if (!key.startsWith('dgw_live_') && !key.startsWith('dgw_test_')) {
    blockers.push(
      'DGATEWAY_API_KEY does not look like a DGateway key (expected dgw_live_... or ' +
      'dgw_test_...). Nothing will be charged until it is corrected.',
    )
  }
  /*
   * A key with no webhook secret is the dangerous half-configured state: money is
   * taken and the credit can never be verified, so the deposit is lost with no
   * error anywhere. Refuse rather than half-work.
   */
  if (!secret) {
    blockers.push(
      'DGATEWAY_WEBHOOK_SECRET is not set. A deposit could be taken and never ' +
      'credited, because no delivery can be verified. Generate it in the console ' +
      '(My Apps -> Settings -> Webhook Secret) and copy it here.',
    )
  }

  return {
    ready: blockers.length === 0,
    mode: key.startsWith('dgw_live_') ? 'live' : 'test',
    blockers,
  }
}

/**
 * Validate a payer's phone without rewriting it.
 *
 * The brief is explicit and it is right: `07...`, `2567...` and `+2567...` are all
 * acceptable and must NOT be stripped. DGateway normalises the number itself, and
 * a number this side mangled is a charge to the wrong wallet. So this only says
 * yes or no; the value passed upstream is the one the payer typed.
 */
export function isPayablePhone(raw: string): boolean {
  const digits = String(raw || '').replace(/[\s-]/g, '')
  return /^(?:\+?256|0)7\d{8}$/.test(digits)
}

export type CollectResult = {
  reference: string
  provider: string
  provider_ref: string
  status: DgwStatus
  amount: number
  currency: string
  client_secret: string
  /** Which key is in play. Surfaced so the UI can say "test money". */
  mode: 'test' | 'live'
}

export type TransactionState = {
  reference: string
  status: DgwStatus
  amount: number
  net_amount: number | null
  currency: string
  provider: string
  direction: string
  failure_reason: string
  phone_number: string | null
}

/**
 * An error DGateway itself produced, with its code preserved.
 *
 * The codes are what the UI acts on: PROVIDER_LINE_DOWN means "try Airtel", not
 * "your payment failed", and INVALID_PHONE means the user can fix it themselves.
 * Flattening them into a string throws away the only useful part.
 */
export class DgwError extends Error {
  code: string
  httpStatus: number
  constructor(message: string, code: string, httpStatus: number) {
    super(message)
    this.name = 'DgwError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

function apiKey(): string {
  const key = readEnv('DGATEWAY_API_KEY').trim()
  if (!key) {
    throw new DgwError(
      'DGateway is not configured on this project',
      'NOT_CONFIGURED',
      503,
    )
  }
  return key
}

/** Test keys are prefixed dgw_test_. Never guessed from anything else. */
export function isTestKey(key = readEnv('DGATEWAY_API_KEY')): boolean {
  return key.trim().startsWith('dgw_test_')
}

export function mode(): 'test' | 'live' {
  return isTestKey() ? 'test' : 'live'
}

/**
 * One signed call. Every request in this module goes through here so the key,
 * the timeout and the error shape are decided in exactly one place.
 *
 * The key is read per call rather than captured at import time: a Supabase
 * function instance is reused across requests, and an import-time read freezes
 * whatever the secret was when the instance booted.
 */
async function call<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const base = (readEnv('DGATEWAY_API_URL').trim() || DEFAULT_BASE).replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

  let res: Response
  try {
    res = await fetch(`${base}${path}`, {
      method: init.method ?? 'POST',
      headers: {
        // X-Api-Key, capital A, capital K: the docs are explicit.
        'X-Api-Key': apiKey(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    })
  } catch (e) {
    const name = (e as Error)?.name
    throw new DgwError(
      name === 'AbortError'
        ? 'DGateway did not answer within 30 seconds'
        : `Could not reach DGateway: ${(e as Error)?.message ?? 'unknown error'}`,
      name === 'AbortError' ? 'TIMEOUT' : 'UNREACHABLE',
      504,
    )
  } finally {
    clearTimeout(timer)
  }

  let payload: Record<string, unknown> = {}
  const text = await res.text()
  if (text) {
    try {
      payload = JSON.parse(text) as Record<string, unknown>
    } catch {
      // A 502 from a proxy is HTML, not JSON. Say so rather than "invalid JSON".
      if (!res.ok) {
        throw new DgwError(`DGateway returned ${res.status} with a non-JSON body`, 'BAD_RESPONSE', res.status)
      }
      throw new DgwError('DGateway returned a body that is not JSON', 'BAD_RESPONSE', 502)
    }
  }

  if (!res.ok) {
    // Errors are { error: { code, message } }.
    const err = payload.error as { code?: string; message?: string } | undefined
    throw new DgwError(
      err?.message || `DGateway returned ${res.status}`,
      err?.code || `HTTP_${res.status}`,
      res.status,
    )
  }

  return payload as T
}

/**
 * Collect money. Mobile money gets a USSD prompt on the buyer's phone; Stripe
 * gets a `client_secret` the browser confirms with Stripe.js.
 *
 * `provider` is passed explicitly. The docs recommend it, and relying on
 * smart-routing would make a currency's provider a moving part: a UGX request
 * that silently failed over from iotec to somewhere else is not something a
 * shop can audit. Callers choose the rail; this module obeys.
 */
export async function dgwCollectPayment(opts: {
  amount: number
  currency: string
  phone?: string
  provider?: 'iotec' | 'relworx' | 'stripe'
  description?: string
  callbackUrl?: string
  metadata?: Record<string, unknown>
}): Promise<CollectResult> {
  const body: Record<string, unknown> = {
    amount: opts.amount,
    currency: opts.currency.toUpperCase(),
    description: opts.description?.slice(0, 500),
  }
  if (opts.phone) body.phone_number = opts.phone
  if (opts.provider) body.provider = opts.provider
  if (opts.callbackUrl) body.callback_url = opts.callbackUrl
  if (opts.metadata) body.metadata = opts.metadata

  const res = await call<{ data?: Record<string, unknown>; message?: string }>(
    '/v1/payments/collect',
    { body },
  )

  const data = res.data
  if (!data?.reference) {
    // A 200 without a reference is not a payment. Treat it as a failure rather
    // than "pending", because a pending row with no reference can never settle.
    throw new DgwError('DGateway accepted the request but returned no reference', 'BAD_RESPONSE', 502)
  }

  return {
    reference: String(data.reference),
    provider: String(data.provider ?? opts.provider ?? ''),
    provider_ref: String(data.provider_ref ?? ''),
    // Everything starts pending. The docs are explicit that a collect only ever
    // creates a pending transaction; a completed one here would be a lie.
    status: 'pending',
    amount: Number(data.amount ?? opts.amount),
    currency: String(data.currency ?? opts.currency).toUpperCase(),
    client_secret: String(data.client_secret ?? ''),
    mode: mode(),
  }
}

/**
 * Poll a transaction.
 *
 * Uses GET /v1/payments/transactions/:ref — the read-only endpoint. The brief's
 * `POST /v1/webhooks/verify` also works and drives a provider re-check, but it is
 * a POST that mutates state; a status screen polling every 10 seconds should not
 * be telling the provider what to do.
 */
export async function dgwTransactionStatus(reference: string): Promise<TransactionState> {
  const ref = reference.trim()
  if (!ref) throw new DgwError('a reference is required', 'VALIDATION_ERROR', 400)

  const res = await call<{ data?: Record<string, unknown> }>(
    `/v1/payments/transactions/${encodeURIComponent(ref)}`,
    { method: 'GET' },
  )
  const d = res.data
  if (!d) throw new DgwError('no such transaction', 'NOT_FOUND', 404)

  const raw = String(d.status ?? 'pending').toLowerCase()
  return {
    reference: String(d.reference ?? ref),
    // Anything unrecognised stays pending: the only two terminal states are the
    // ones the docs name, and inventing a third would strand a real payment.
    status: raw === 'completed' || raw === 'failed' ? (raw as DgwStatus) : 'pending',
    amount: Number(d.amount ?? 0),
    net_amount: d.net_amount === undefined || d.net_amount === null ? null : Number(d.net_amount),
    currency: String(d.currency ?? 'UGX').toUpperCase(),
    provider: String(d.provider ?? ''),
    direction: String(d.direction ?? 'collect'),
    failure_reason: String(d.failure_reason ?? ''),
    phone_number: d.phone_number ? String(d.phone_number) : null,
  }
}

/** Disburse to a phone. Used for payouts once the wallet rail is switched over. */
export async function dgwDisbursePayment(opts: {
  amount: number
  currency: string
  phone: string
  provider?: 'iotec' | 'relworx'
  description?: string
}): Promise<{ reference: string; status: DgwStatus; provider: string; provider_fee: number }> {
  const res = await call<{ data?: Record<string, unknown> }>('/v1/payments/disburse', {
    body: {
      amount: opts.amount,
      currency: opts.currency.toUpperCase(),
      method: 'mobile_money',
      phone_number: opts.phone,
      provider: opts.provider,
      description: opts.description?.slice(0, 500),
    },
  })
  const d = res.data
  if (!d?.reference) throw new DgwError('disbursement returned no reference', 'BAD_RESPONSE', 502)
  const raw = String(d.status ?? 'pending').toLowerCase()
  return {
    reference: String(d.reference),
    status: raw === 'completed' || raw === 'failed' ? (raw as DgwStatus) : 'pending',
    provider: String(d.provider ?? ''),
    provider_fee: Number(d.provider_fee ?? 0),
  }
}

/**
 * Which vendor lines are up. No auth required, so this stays a plain GET.
 *
 * Worth calling before showing a payment screen: a down MTN line answers 503
 * PROVIDER_LINE_DOWN, and telling someone "MTN is down, use Airtel" is a better
 * experience than letting them wait for a prompt that will never arrive.
 */
export async function providerHealth(): Promise<Array<{
  provider_slug: string
  vendor: string
  currency: string
  is_healthy: boolean
  last_error: string
}>> {
  const base = (readEnv('DGATEWAY_API_URL').trim() || DEFAULT_BASE).replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/api/provider-health`, { headers: { Accept: 'application/json' } })
    if (!res.ok) return []
    const body = await res.json() as { data?: Array<Record<string, unknown>> }
    return (body.data ?? []).map((l) => ({
      provider_slug: String(l.provider_slug ?? ''),
      vendor: String(l.vendor ?? ''),
      currency: String(l.currency ?? ''),
      is_healthy: l.is_healthy !== false,
      last_error: String(l.last_error ?? ''),
    }))
  } catch {
    // Health is advisory. Never let it block a payment attempt.
    return []
  }
}

/** Wallet balance for the payout rail. */
export async function walletBalance(): Promise<Array<{ provider: string; balance: number; currency: string }>> {
  const res = await call<{ data?: Array<Record<string, unknown>> }>('/v1/wallets', { method: 'GET' })
  return (res.data ?? []).map((w) => ({
    provider: String(w.provider ?? ''),
    balance: Number(w.balance ?? 0),
    currency: String(w.currency ?? ''),
  }))
}

/**
 * Verify a webhook signature: HMAC-SHA256 over the RAW body, hex, compared in
 * constant time.
 *
 * Deliberately independent of `_shared/relay-auth.ts`, which pairs its HMAC with
 * a clock window and relay headers. The primitive is identical; the contract is
 * not, and sharing it would mean one change silently altering both.
 */
export async function verifyWebhookSignature(
  raw: string,
  signature: string | null,
  secret = readEnv('DGATEWAY_WEBHOOK_SECRET'),
): Promise<boolean> {
  if (!secret) return false          // fails closed: no secret, no trust
  if (!signature) return false

  const cleaned = signature.trim().toLowerCase().replace(/^sha256=/, '')
  if (!/^[0-9a-f]{64}$/.test(cleaned)) return false

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw))
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')

  if (expected.length !== cleaned.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ cleaned.charCodeAt(i)
  return diff === 0
}

/**
 * Read the flattened shape the brief described AND the nested shape the docs
 * show, so a change on their side is a bug we survive rather than a wallet that
 * stops crediting.
 */
export function unwrapWebhook(payload: Record<string, unknown>): {
  event: string
  reference: string
  status: DgwStatus
  amount: number | null
  currency: string
  direction: string
  failureReason: string
} {
  const event = String(payload.event ?? '')
  const data = (payload.data ?? payload) as Record<string, unknown>

  const reference = String(data.reference ?? payload.reference ?? '').trim()

  // The event name carries the terminal state: transaction.completed /
  // transaction.failed. `data.status` repeats it; either may be absent.
  const fromEvent = event.split('.').pop()?.toLowerCase() ?? ''
  const candidate = String(data.status ?? fromEvent ?? 'pending').toLowerCase()
  const status: DgwStatus =
    candidate === 'completed' || candidate === 'failed' ? (candidate as DgwStatus) : 'pending'

  const amountRaw = data.amount ?? payload.amount
  return {
    event,
    reference,
    status,
    amount: amountRaw === undefined || amountRaw === null ? null : Number(amountRaw),
    currency: String(data.currency ?? payload.currency ?? 'UGX').toUpperCase(),
    direction: String(data.direction ?? 'collect'),
    failureReason: String(data.failure_reason ?? ''),
  }
}

/** Currency → rail. Mirrors DGateway's own routing so the UI can label it. */
/**
 * What a STORE checkout settled, read from DGateway's public status endpoint.
 *
 * A payment made through a hosted store link is invisible to our webhook: we never
 * made an API call for it, so DGateway has no callback to send us. The only way to
 * know it is real is to ask — and this endpoint needs no API key, so a player could
 * post any reference they like.
 *
 * That is exactly why the amount comes back to the caller and is compared against
 * the ORDER, in the database, by `store_claim_settle`. Never trust this alone.
 */
export type StorePaymentState = {
  reference: string
  status: 'pending' | 'completed' | 'failed'
  amount: number
  currency: string
  provider: string
  failureReason: string
  isTest: boolean
}

export async function dgwStoreStatus(reference: string): Promise<StorePaymentState> {
  const ref = reference.trim()
  if (!ref) throw new DgwError('a reference is required', 'VALIDATION_ERROR', 400)

  // Public endpoint, no key: a `dgw_test_*` deployment must not be forced to hold a
  // live key to read its own store payments.
  const base = (readEnv('DGATEWAY_API_URL').trim() || DEFAULT_BASE).replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${base}/api/store/status/${encodeURIComponent(ref)}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
  } catch (e) {
    const name = (e as { name?: string })?.name
    throw new DgwError(
      name === 'AbortError' ? 'DGateway did not answer in time' : 'Could not reach DGateway',
      name === 'AbortError' ? 'TIMEOUT' : 'UNREACHABLE',
      504,
    )
  } finally {
    clearTimeout(timer)
  }

  const text = await res.text()
  let payload: { data?: Record<string, unknown>; error?: { code?: string; message?: string } } = {}
  if (text) {
    try { payload = JSON.parse(text) } catch {
      throw new DgwError('DGateway returned a body that is not JSON', 'BAD_RESPONSE', 502)
    }
  }
  if (!res.ok) {
    throw new DgwError(
      payload.error?.message || `DGateway returned ${res.status}`,
      payload.error?.code || `HTTP_${res.status}`,
      res.status,
    )
  }

  const d = payload.data
  if (!d) throw new DgwError('no such payment', 'NOT_FOUND', 404)
  const raw = String(d.status ?? 'pending').toLowerCase()
  return {
    reference: String(d.reference ?? ref),
    status: raw === 'completed' || raw === 'failed' ? raw : 'pending',
    amount: Number(d.amount ?? 0),
    currency: String(d.currency ?? 'UGX').toUpperCase(),
    provider: String(d.provider ?? d.provider_slug ?? ''),
    failureReason: String(d.failure_reason ?? ''),
    isTest: d.is_test === true,
  }
}

export function railFor(currency: string): { provider: 'iotec' | 'relworx' | 'stripe'; kind: 'mobile_money' | 'card' } {
  const c = currency.toUpperCase()
  if (c === 'USD' || c === 'EUR' || c === 'GBP') return { provider: 'stripe', kind: 'card' }
  if (c === 'KES' || c === 'TZS' || c === 'RWF') return { provider: 'relworx', kind: 'mobile_money' }
  return { provider: 'iotec', kind: 'mobile_money' }
}

/**
 * Whole units for mobile money, cents for cards. One function so no caller has
 * to remember which is which.
 */
export function isWholeAmount(currency: string, amount: unknown): boolean {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return false
  const { kind } = railFor(currency)
  return kind === 'card' ? amount >= 1 : Number.isInteger(amount) && amount >= 1
}
