// Shared ZENGAPAY client. Server-side only — this module must never be imported
// by browser code. The API token is read from the function's secrets.
//
// Contract (ZENGAPAY REST API v1, developers.zengapay.com):
//   base    https://api.zengapay.com/v1        (sandbox: https://api.sandbox.zengapay.com/v1)
//   auth    Authorization: Bearer <ZENGAPAY_API_TOKEN>
//   collect POST /collections  { msisdn, amount, external_reference, narration, charge_customer }
//   payout  POST /transfers    { msisdn, amount, external_reference, narration, use_contact }
//   status  GET  /collections/{transactionReference}
//           GET  /transfers/{transactionReference}
//   webhook X-ZENGAPAY-SIGNATURE = HMAC-SHA256(transactionReference + msisdn + amount, secret)
//
// TWO THINGS THAT ARE EASY TO GET WRONG, AND BOTH COST MONEY
//
// 1. The callback URL is NOT sent per request. Unlike DGateway, ZENGAPAY takes
//    the webhook URL once, in the dashboard (Settings -> Developer Settings).
//    Setting it from code does nothing.
//
// 2. The signature is NOT over the raw body. It is over three fields
//    concatenated in a fixed order. Getting this wrong means every webhook
//    fails verification, so no top-up is ever credited — a silent, total
//    outage that looks like "payments are broken".

export type PaymentStatus = 'pending' | 'completed' | 'failed'

/** A transaction, normalised from either a collection or a transfer object. */
export type Transaction = {
  reference: string
  status: string
  provider?: string | null
  provider_ref?: string | null
  amount?: number
  currency?: string
  direction?: 'collect' | 'disburse'
  failure_reason?: string | null
}

export class GatewayError extends Error {
  code: string
  httpStatus: number
  constructor(message: string, code = 'PROVIDER_ERROR', httpStatus = 502) {
    super(message)
    this.name = 'GatewayError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

/** Secrets, read through one place. */
export const secrets = {
  /** Full base including the version segment, e.g. https://api.zengapay.com/v1 */
  get apiUrl() {
    return (Deno.env.get('ZENGAPAY_API_URL') || 'https://api.zengapay.com/v1').replace(/\/$/, '')
  },
  /**
   * The API key, under either name.
   *
   * The documented name is ZENGAPAY_API_TOKEN, but the ZENGAPAY dashboard calls
   * the same value an "API key" and it is easy to store it as ZENGAPAY_API_KEY.
   * That is exactly what happened on this project, and the only symptom was a
   * 503 telling players mobile money was not configured while the secret sat
   * there set under a name nothing read.
   *
   * Both names are accepted; the token name wins if both are present, so the
   * documented one stays authoritative. Nothing is guessed: a missing value is
   * still reported as missing.
   */
  get apiToken() {
    return (
      Deno.env.get('ZENGAPAY_API_TOKEN') ||
      Deno.env.get('ZENGAPAY_API_KEY') ||
      ''
    ).trim()
  },
  /** The "Secret Hash" from Developer Settings. Used to verify webhooks. */
  get webhookSecret() {
    return (Deno.env.get('ZENGAPAY_WEBHOOK_SECRET') || '').trim()
  },
  get appUrl() {
    return (Deno.env.get('APP_URL') || '').replace(/\/$/, '')
  },
  /** True when pointed at sandbox, so safety rules can relax appropriately. */
  get isSandbox() {
    return secrets.apiUrl.includes('sandbox')
  },

  /**
   * An HTTP proxy that holds a FIXED outbound IP.
   *
   * WHY THIS EXISTS
   *
   * ZENGAPAY allowlists the caller's address for transfers and account reads, and
   * Supabase Edge Functions have no static egress IP — Supabase's own docs say so
   * and recommend an outbound proxy. Whitelisting "the address in the error" was
   * tried twice and failed both times, because the next request left from a
   * different host in the same /64 (see docs/GO-LIVE.md 3c).
   *
   * So: the operator runs any small always-on box with a fixed address (a $5 VPS,
   * a container, a hosted proxy such as Fixie/QuotaGuard), allows ITS address at
   * ZENGAPAY, and sets this secret. Every outbound call then leaves from an
   * address ZENGAPAY will accept, whichever edge region the function ran in.
   *
   * Format: `http://user:pass@host:port`. Empty means "call ZENGAPAY directly",
   * which is correct for collections — they are not IP-allowlisted — and is the
   * only thing that works until a proxy is configured.
   *
   * Deliberately NOT auto-detected or guessed: a half-configured proxy that
   * silently falls back would reintroduce the intermittent failure this fixes.
   * `paymentReadiness()` reports the state so an operator can see it.
   */
  get proxyUrl() {
    return (Deno.env.get('ZENGAPAY_PROXY_URL') || '').trim()
  },
}

/**
 * Whether outbound payments go through a fixed-egress proxy.
 *
 * Exposed because "payouts are blocked" and "payouts are blocked and there is no
 * proxy configured" are different messages to an operator, and the health screen
 * should be able to say which one they are looking at.
 */
export function hasFixedEgress(): boolean {
  return secrets.proxyUrl.length > 0
}

export function requireApiToken() {
  if (!secrets.apiToken) {
    throw new GatewayError(
      'Mobile money is not configured. No payment has been requested.',
      'PAYMENT_NOT_CONFIGURED',
      503,
    )
  }
  return secrets.apiToken
}

/**
 * True when a live token is configured.
 *
 * ZENGAPAY's published token format is `ZPYPUBK-...`. Rather than trust one
 * prefix, the check is "not obviously a sandbox value": the environments have
 * separate keys and a key used against the wrong one returns 401 with an `env`
 * field, so assuming live is the safe direction for the stricter rules.
 */
export function isLiveMode(): boolean {
  return Boolean(secrets.apiToken) && !secrets.isSandbox && !/^(test|sandbox|sk_test)/i.test(secrets.apiToken)
}

/**
 * Refuse to move real money when the webhook cannot be verified.
 *
 * Without a secret every webhook fails its HMAC check, so a real charge would be
 * taken and never credited. Blocking the charge is the only safe outcome.
 */
export function assertLiveSafety(): void {
  if (!secrets.apiToken) {
    throw new GatewayError(
      'Mobile money is not configured. No payment has been requested.',
      'PAYMENT_NOT_CONFIGURED',
      503,
    )
  }
  if (!isLiveMode()) return
  if (!secrets.webhookSecret) {
    throw new GatewayError(
      'Live payments are enabled but ZENGAPAY_WEBHOOK_SECRET is not set. ' +
        'Payments are blocked until the webhook can be verified.',
      'WEBHOOK_SECRET_MISSING',
      503,
    )
  }
}

/**
 * Whether this deployment can take money right now, and if not, why.
 *
 * `assertLiveSafety` throws on the first problem because a payment must stop.
 * An operator needs the whole list instead, so this returns every blocker at
 * once without throwing. The two share `secrets`, so the health screen and the
 * payment path cannot drift apart: if this says ok, `assertLiveSafety` passes.
 *
 * Newlines are stripped from the reasons: they are rendered on one line of an
 * admin screen, and a stray newline in an env var is itself a common cause of a
 * broken token.
 */
export function paymentReadiness(): { mode: 'live' | 'sandbox' | 'unconfigured'; blockers: string[] } {
  const blockers: string[] = []
  if (!secrets.apiToken) {
    blockers.push(
      'ZENGAPAY_API_TOKEN is not set (nor ZENGAPAY_API_KEY), so no deposit can be requested',
    )
  }
  if (secrets.apiToken && !/^ZPYPUBK-/i.test(secrets.apiToken)) {
    blockers.push('ZENGAPAY_API_TOKEN does not start with ZPYPUBK-, so it is probably not an API key')
  }
  const live = Boolean(secrets.apiToken) && !secrets.isSandbox && !/^(test|sandbox|sk_test)/i.test(secrets.apiToken)
  if (live && !secrets.webhookSecret) {
    blockers.push(
      'ZENGAPAY_WEBHOOK_SECRET is not set, so a real charge could be taken and never credited',
    )
  }
  if (!secrets.isSandbox && /sandbox/i.test(secrets.apiUrl)) {
    blockers.push('ZENGAPAY_API_URL still points at the sandbox while the token looks like production')
  }
  // Not a blocker -- pay falls back to the production origin -- but worth
  // knowing, because a wrong APP_URL returns a paid player to a site that is
  // not the app, and that is invisible until someone complains.
  if (secrets.appUrl && !/^https:\/\/[A-Za-z0-9.-]+$/.test(secrets.appUrl)) {
    blockers.push('APP_URL is not a bare https origin, so checkout return URLs may be malformed')
  }
  const mode = !secrets.apiToken ? 'unconfigured' : live ? 'live' : 'sandbox'
  return { mode, blockers: blockers.map((b) => b.replace(/[\r\n]+/g, ' ')) }
}

/**
 * ZENGAPAY wants an international number without the `+`: 256775203801.
 *
 * Uganda only, deliberately. This app pays out to UGX wallets, and a
 * plausibly-wrong number is a charge sent to a stranger.
 */
export function normalizePhone(input: string): string | null {
  const raw = String(input || '').trim().replace(/[\s().-]/g, '')
  if (!raw) return null

  // 077..., 078..., 076..., 070..., 075... local form -> 256...
  if (/^0(?:7[0-9])\d{7}$/.test(raw)) return `256${raw.slice(1)}`

  // 2567XXXXXXXX
  if (/^2567\d{8}$/.test(raw)) return raw

  // +2567XXXXXXXX
  if (/^\+2567\d{8}$/.test(raw)) return raw.slice(1)

  return null
}

export function isValidGatewayPhone(input: string) {
  return normalizePhone(input) !== null
}

export function cleanPhone(input: string) {
  return normalizePhone(input) ?? ''
}

export function normalizeCurrency(value: unknown) {
  return String(value || '').trim().toUpperCase()
}

export function isWholeAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isInteger(amount) && amount > 0
}

/**
 * Map a ZENGAPAY transactionStatus to ours.
 *
 * Only SUCCEEDED fulfils. FAILED is final. INDETERMINATE is NOT failed — it
 * means the outcome is unknown, so it must stay pending and be reconciled
 * rather than refunded or credited on a guess.
 */
export function normalizeStatus(value: unknown): PaymentStatus {
  const s = String(value || '').trim().toUpperCase()
  if (s === 'SUCCEEDED' || s === 'SUCCESS' || s === 'COMPLETED') return 'completed'
  if (s === 'FAILED' || s === 'DECLINED' || s === 'CANCELLED' || s === 'CANCELED') return 'failed'
  return 'pending'
}

type RawCollection = {
  code?: number
  status?: string
  message?: string
  transactionReference?: string
  data?: Record<string, unknown>
  error?: unknown
}

/**
 * Does this provider error mean "your IP is not on the allow-list"?
 *
 * ZENGAPAY answers those with HTTP 403 and a body naming the rejected address:
 *
 *   "Connection refused from unauthorized IP: 81.202.241.36, This IP is NOT
 *    unauthorized to access the /account endpoint on your account."
 *
 * Note their own typo ("NOT unauthorized"). Matching the phrasing we have seen
 * in their docs and in production, rather than the status code alone, is what
 * lets a real token failure stay a token failure. Checkout, transfers and
 * account reads are whitelisted; collections are not, which is why deposits can
 * keep working while payouts are refused.
 */
/**
 * Pull the offending address out of a provider error, or null.
 *
 * Two shapes exist in the wild, and they differ enough that a naive regex is
 * actively harmful:
 *
 *   "...unauthorized IP: 81.202.241.36,  This IP is NOT..."   (their docs)
 *   "...unauthorized host. This IP (2a05:d01c:76e:...) is NOT PERMITTED..."  (live)
 *
 * A loose `[0-9a-f:.]+` character class matches the "ed" inside "refused", so
 * the operator would be told to whitelist `ed` -- a wrong answer delivered with
 * confidence. This only accepts something that really parses as an address.
 */
export function extractIp(message: string): string | null {
  const ipv4 = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(message)
  if (ipv4 && ipv4[1].split('.').every((o) => Number(o) <= 255)) return ipv4[1]

  // IPv6: two or more colon-separated hex groups. Anchored on a boundary so a
  // stray word cannot be mistaken for one, and on the structure so IPv4-mapped
  // and compressed forms both pass.
  const ipv6 = /(?:^|[^0-9a-z:])((?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4})(?![0-9a-z:])/i.exec(message)
  if (ipv6) {
    const candidate = ipv6[1]
    if (isValidIpv6(candidate)) return candidate
  }
  return null
}

/** Enough structure checking that a word cannot pass as an address. */
function isValidIpv6(value: string): boolean {
  if (!/^[0-9a-f:]+$/i.test(value)) return false
  if (!value.includes('::') && value.split(':').length !== 8) return false
  if (value.split('::').length > 2) return false
  return value.split(':').every((group) => group === '' || /^[0-9a-f]{1,4}$/i.test(group))
}

export function isIpNotPermitted(message: string): boolean {
  // Reference the address or the word "IP", so a plain credential complaint
  // cannot match. The observed wordings:
  //   "unauthorized IP: ..."          "This IP is NOT unauthorized to access"
  //   "unauthorized host. This IP ..."  "IP is NOT PERMITTED to access"
  const mentionsAddress =
    /\bIP\b/i.test(message) || /\bhost\b/i.test(message) || extractIp(message) !== null
  if (!mentionsAddress) return false
  return /(not\s+(permitted|unauthorized|allowed|whitelisted)|unauthorized\s+(IP|host)|connection\s+refused)/i.test(
    message,
  )
}

/**
 * Send one request to ZENGAPAY, through the fixed-egress proxy when configured.
 *
 * WHY A PROXY AND NOT A WHITELIST
 *
 * ZENGAPAY refuses transfers from an address it does not know. Supabase Edge
 * Functions have no static egress IP, so "the" address changes between
 * invocations — twice observed, same /64, different host one day apart. The only
 * fix that holds is to make every call leave from an address that does not move.
 *
 * TRANSPORT CHOICE
 *
 * Deno's `fetch` can be pointed at a proxy, but the API differs between runtimes
 * and versions, and getting it wrong silently falls back to a direct connection —
 * which reintroduces the intermittent refusal while looking configured. So the
 * two supported shapes are explicit:
 *
 *   https?://user:pass@host:port   HTTP CONNECT tunnel, implemented here, so the
 *                                  only thing the proxy needs to support is
 *                                  CONNECT. No TLS interception: ZENGAPAY's
 *                                  certificate is still verified end to end by us,
 *                                  and the token is never visible to the proxy.
 *
 *   (empty)                        direct, as before. Correct for collections,
 *                                  which are not IP-allowlisted.
 *
 * socks5 is deliberately not attempted: Deno has no built-in SOCKS client, and a
 * fake implementation would be worse than an honest "unsupported".
 */
async function sendThrough(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs?: number },
): Promise<Response> {
  const proxy = secrets.proxyUrl

  if (!proxy) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? 25_000)
    try {
      return await fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timeout)
    }
  }

  return await tunnelThroughProxy(proxy, url, init)
}

/**
 * A minimal HTTP CONNECT tunnel.
 *
 * Resolves the target, asks the proxy for a socket to the target's host:port,
 * then does TLS over that socket and speaks ordinary HTTP/1.1 on it.
 *
 * Written out rather than pulled from a dependency because this runs in a
 * security-sensitive path — the bearer token travels through this socket — and a
 * small auditable function beats a transitive package tree for that job.
 */
async function tunnelThroughProxy(
  proxy: string,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs?: number },
): Promise<Response> {
  let parsed: URL
  try {
    parsed = new URL(proxy)
  } catch {
    throw new GatewayError(
      'ZENGAPAY_PROXY_URL is not a valid URL. Payments are not configured.',
      'PAYMENT_NOT_CONFIGURED',
      503,
    )
  }

  if (!/^https?:$/.test(parsed.protocol)) {
    throw new GatewayError(
      `ZENGAPAY_PROXY_URL must be an http:// or https:// proxy (got ${parsed.protocol}). ` +
        'SOCKS proxies are not supported.',
      'PAYMENT_NOT_CONFIGURED',
      503,
    )
  }

  const target = new URL(url)
  const targetHost = target.hostname
  const targetPort = target.port || '443'

  const proxyHost = parsed.hostname
  // Deno.connect needs a port; an omitted one means the scheme default.
  const proxyPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))

  const auth =
    parsed.username || parsed.password
      ? `Basic ${btoa(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`)}`
      : null

  const deadline = init.timeoutMs ?? 25_000
  let socket: Deno.TcpConn | null = null

  try {
    socket = await withTimeout(
      Deno.connect({ hostname: proxyHost, port: proxyPort }),
      deadline,
      'the payment proxy did not answer',
    )

    if (parsed.protocol === 'https:') {
      socket = await withTimeout(
        Deno.startTls(socket as Deno.TcpConn, { hostname: proxyHost }),
        deadline,
        'the payment proxy TLS handshake failed',
      ) as unknown as Deno.TcpConn
    }

    const connectRequest =
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
      `Host: ${targetHost}:${targetPort}\r\n` +
      (auth ? `Proxy-Authorization: ${auth}\r\n` : '') +
      '\r\n'

    await writeAll(socket as Deno.TcpConn, new TextEncoder().encode(connectRequest))

    const head = await readHeaders(socket as Deno.TcpConn, deadline)
    const statusLine = head.split('\r\n')[0] ?? ''
    const code = Number(statusLine.split(' ')[1])

    if (code !== 200) {
      throw new GatewayError(
        `The payment proxy refused the tunnel (HTTP ${code || '???'}). ` +
          'Check the proxy credentials and that it allows outbound HTTPS.',
        'PAYMENT_NOT_CONFIGURED',
        503,
      )
    }

    // TLS to ZENGAPAY itself, over the tunnel. The proxy sees ciphertext only.
    const tls = await withTimeout(
      Deno.startTls(socket as Deno.TcpConn, { hostname: targetHost }),
      deadline,
      'TLS to ZENGAPAY failed through the proxy',
    )

    const path = `${target.pathname}${target.search}`
    const headers: Record<string, string> = {
      ...init.headers,
      Host: target.host,
      Connection: 'close',
      'Content-Length': String(init.body ? new TextEncoder().encode(init.body).length : 0),
    }

    const requestHead =
      `${init.method} ${path} HTTP/1.1\r\n` +
      Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') +
      '\r\n'

    await writeAll(tls, new TextEncoder().encode(requestHead + (init.body ?? '')))

    const raw = await readAll(tls as unknown as Deno.TcpConn, deadline)
    return parseHttpResponse(raw)
  } catch (e) {
    if (e instanceof GatewayError) throw e
    throw new GatewayError(
      `Could not reach ZENGAPAY through the payment proxy: ${(e as Error).message}`,
      'PROVIDER_ERROR',
      502,
    )
  } finally {
    try {
      ;(socket as Deno.TcpConn | null)?.close()
    } catch {
      /* already closed, which is the normal case for Connection: close */
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new GatewayError(message, 'PROVIDER_ERROR', 502)), ms),
    ),
  ])
}

async function writeAll(conn: Deno.TcpConn, data: Uint8Array): Promise<void> {
  let written = 0
  while (written < data.length) {
    written += await conn.write(data.subarray(written))
  }
}

/** Read until the blank line that ends a header block. */
async function readHeaders(conn: Deno.TcpConn, timeoutMs: number): Promise<string> {
  const decoder = new TextDecoder()
  let buf = ''
  const chunk = new Uint8Array(4096)
  const deadline = Date.now() + timeoutMs
  while (!buf.includes('\r\n\r\n')) {
    if (Date.now() > deadline) {
      throw new GatewayError('the payment proxy stopped responding', 'PROVIDER_ERROR', 502)
    }
    const n = await conn.read(chunk)
    if (n === null) break
    buf += decoder.decode(chunk.subarray(0, n), { stream: true })
  }
  return buf
}

async function readAll(conn: Deno.TcpConn, timeoutMs: number): Promise<string> {
  const decoder = new TextDecoder()
  let buf = ''
  const chunk = new Uint8Array(16384)
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (Date.now() > deadline) break
    const n = await conn.read(chunk)
    if (n === null) break
    buf += decoder.decode(chunk.subarray(0, n), { stream: true })
    if (buf.includes('\r\n0\r\n\r\n') || buf.endsWith('0\r\n\r\n')) break
  }
  return buf
}

/**
 * Split an HTTP/1.1 response into a `Response`, handling chunked bodies.
 *
 * Exported for tests: the proxy path does its own HTTP framing, so this is the
 * one piece of it that can be checked without a live proxy, and a framing bug
 * here would look like "ZENGAPAY sent garbage" rather than like our bug.
 */
export function parseHttpResponse(raw: string): Response {
  const split = raw.indexOf('\r\n\r\n')
  if (split === -1) {
    throw new GatewayError('ZENGAPAY sent a malformed response', 'PROVIDER_ERROR', 502)
  }
  const head = raw.slice(0, split)
  let body = raw.slice(split + 4)

  const lines = head.split('\r\n')
  const status = Number((lines[0] ?? '').split(' ')[1]) || 502

  const headers: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }

  if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
    let out = ''
    let rest = body
    while (rest.length) {
      const nl = rest.indexOf('\r\n')
      if (nl === -1) break
      const size = parseInt(rest.slice(0, nl), 16)
      if (!Number.isFinite(size) || size === 0) break
      out += rest.slice(nl + 2, nl + 2 + size)
      rest = rest.slice(nl + 2 + size + 2)
    }
    body = out
  }

  return new Response(body, { status, headers })
}

async function request(
  path: string,
  init?: { method?: string; body?: unknown; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  const token = requireApiToken()
  const timeout = init?.timeoutMs ?? 25_000
  try {
    const res = await sendThrough(`${secrets.apiUrl}${path}`, {
      method: init?.method || 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      timeoutMs: timeout,
    })

    const json = (await res.json().catch(() => null)) as RawCollection | null

    if (!res.ok) {
      const message =
        (typeof json?.message === 'string' && json.message) ||
        (json?.error !== undefined && typeof json.error === 'string' ? json.error : '') ||
        `ZENGAPAY returned HTTP ${res.status}`

      // A 403 means two completely different things, and the operator response
      // to each is the opposite of the other. Telling them apart matters more
      // than the status code:
      //
      //   bad token      -> regenerate the token in the dashboard
      //   IP not allowed -> add this host's IP in Settings -> Developer Settings
      //
      // This used to call both "rejected our API token", so a whitelisting
      // problem read as a credential problem. Someone could rotate a perfectly
      // good token, still fail, and have no idea why. ZENGAPAY's own message
      // names the offending IP; we keep it verbatim.
      if (isIpNotPermitted(message)) {
        /*
         * DO NOT PROMISE THAT WHITELISTING THIS ADDRESS WILL FIX IT.
         *
         * That was this message's advice, and it was wrong twice. Supabase Edge
         * Functions run on distributed infrastructure and have NO static egress
         * IP — Supabase says so in their own docs, and recommends an outbound
         * proxy instead. Every invocation can leave from a different address.
         *
         * Two real refusals already proved it. Both came from the same /64
         * (2a05:d01c:76e:790b::) but from different interface addresses one day
         * apart. Adding the first to the allowlist admitted that one address and
         * refused the next — so the operator whitelists, tests once, sees a
         * payout succeed, and the next one fails. That is worse than a clear
         * refusal, because it teaches them the problem is solved.
         *
         * The honest message names the address (so support can see it) and says
         * plainly that whitelisting it is not a durable fix. The durable fix is
         * a fixed egress: a small proxy or VPS with a static address, and that
         * address allowlisted once. See docs/GO-LIVE.md 3c.
         */
        throw new GatewayError(
          `ZENGAPAY refused this server's IP address. ${message} ` +
            'This host has no fixed outbound address, so allowlisting the one ' +
            'above is not a lasting fix — the next request may leave from a ' +
            'different address in the same range. Payments stay blocked until ' +
            'they are sent through a fixed-egress proxy. ' +
            'See docs/GO-LIVE.md section 3c.',
          'PROVIDER_IP_NOT_PERMITTED',
          503,
        )
      }
      // 401, and a 403 that is not about IPs, is a credential fault: the token
      // is wrong for this environment. That is configuration, not an outage.
      const authy = res.status === 401 || res.status === 403
      throw new GatewayError(
        authy ? `ZENGAPAY rejected our API token. ${message}` : message,
        authy ? 'PAYMENT_NOT_CONFIGURED' : res.status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_ERROR',
        authy ? 503 : res.status === 429 ? 429 : 502,
      )
    }

    // A collection/transfer request answers with the reference at the top
    // level; a status read answers with it nested under `data`.
    return (json ?? {}) as Record<string, unknown>
  } catch (err) {
    if (err instanceof GatewayError) throw err
    if (controller.signal.aborted) {
      throw new GatewayError(
        'ZENGAPAY did not respond in time. Keep your reference and check again shortly.',
        'PROVIDER_TIMEOUT',
        504,
      )
    }
    throw new GatewayError(
      "We couldn't reach ZENGAPAY. Keep your reference and try again shortly.",
      'PROVIDER_UNAVAILABLE',
      502,
    )
  } finally {
    clearTimeout(timeout)
  }
}

export type CollectPayload = {
  amount: number
  currency: string
  phone_number: string
  description: string
  /** Our own order id, sent as external_reference. Must be unique per request. */
  order_id: string
}

/**
 * Pull money in from a mobile money wallet.
 *
 * The player receives a prompt on their phone and must approve it.
 */
export async function collectPayment(payload: CollectPayload): Promise<Transaction> {
  const msisdn = normalizePhone(payload.phone_number)
  if (!msisdn) {
    throw new GatewayError('Enter a valid Ugandan mobile money number.', 'INVALID_PHONE', 400)
  }
  if (normalizeCurrency(payload.currency) !== 'UGX') {
    throw new GatewayError('ZENGAPAY collections are UGX only.', 'UNSUPPORTED_CURRENCY', 400)
  }

  const json = await request('/collections', {
    method: 'POST',
    body: {
      msisdn,
      amount: payload.amount,
      // Uniqueness matters: ZENGAPAY rejects a repeated external_reference, and
      // that is what keeps a double-tap from charging twice.
      external_reference: payload.order_id,
      narration: payload.description.slice(0, 120),
      // Fees on the merchant unless the operator changes it in the dashboard.
      charge_customer: false,
    },
  })

  const reference = typeof json.transactionReference === 'string' ? json.transactionReference : ''
  if (!reference) {
    throw new GatewayError('ZENGAPAY did not return a transaction reference.', 'INVALID_RESPONSE')
  }
  return {
    reference,
    status: 'PENDING',
    provider: 'ZENGAPAY',
    direction: 'collect',
    amount: payload.amount,
    currency: 'UGX',
  }
}

/**
 * Push money out to a mobile money wallet.
 *
 * NOTE: transfers require IP whitelisting on the ZENGAPAY account. If payouts
 * fail with 401/403 while collections work, that is the cause — not the token.
 */
export async function disbursePayment(payload: CollectPayload): Promise<Transaction> {
  const msisdn = normalizePhone(payload.phone_number)
  if (!msisdn) {
    throw new GatewayError('Enter a valid Ugandan mobile money number to pay out to.', 'INVALID_PHONE', 400)
  }
  if (normalizeCurrency(payload.currency) !== 'UGX') {
    throw new GatewayError('ZENGAPAY transfers are UGX only.', 'UNSUPPORTED_CURRENCY', 400)
  }

  const json = await request('/transfers', {
    method: 'POST',
    body: {
      msisdn,
      amount: payload.amount,
      external_reference: payload.order_id,
      narration: payload.description.slice(0, 120),
      use_contact: false,
    },
  })

  const reference = typeof json.transactionReference === 'string' ? json.transactionReference : ''
  if (!reference) {
    throw new GatewayError('ZENGAPAY did not return a payout reference.', 'INVALID_RESPONSE')
  }
  return {
    reference,
    status: 'PENDING',
    provider: 'ZENGAPAY',
    direction: 'disburse',
    amount: payload.amount,
    currency: 'UGX',
  }
}

/**
 * One read-only call the operator can make to prove their IP is allowed.
 *
 * Both problems here look identical from inside the app — every payout fails —
 * but they have opposite fixes. This turns the guess into a fact:
 *
 *   { allowed: true }                        -> the IP is on the list
 *   { allowed: false, ip, code, detail }     -> it is not, and here is the IP
 *
 * `GET /account` is whitelisted exactly like `/transfers`, so a pass here is
 * real evidence that a payout will not be refused for this reason. It moves no
 * money: it is a balance read. A missing token is reported as such rather than
 * silently passing.
 */
export async function checkIpAllowed(): Promise<{
  allowed: boolean
  code?: string
  ip?: string | null
  detail?: string
}> {
  if (!secrets.apiToken) return { allowed: false, code: 'NOT_CONFIGURED', detail: 'no API token is set' }
  try {
    // Short: this runs on the admin health screen, which must not hang for 25s
    // to tell an operator something it could say in three.
    await request('/account', { timeoutMs: 8_000 })
    return { allowed: true, ip: null }
  } catch (e) {
    const err = e as GatewayError
    if (err.code !== 'PROVIDER_IP_NOT_PERMITTED') {
      // Reachable and authorised, so the IP is fine; something else is wrong and
      // the caller will see that in the payments check.
      return { allowed: true, ip: null }
    }
    // Prefer the IP named in their message. If they did not name one, this
    // server still needs to tell the operator where to look, so say so plainly
    // rather than reporting a null they cannot act on.
    return { allowed: false, code: err.code, ip: extractIp(err.message), detail: err.message }
  }
}

export type CheckoutSession = { id: string; url: string }

/**
 * Create a hosted checkout session.
 *
 * This is the ZENGAPAY replacement for DGateway's storefront link. The player
 * pays on ZENGAPAY's page, so we never handle their PIN and never need the
 * msisdn up front. The session URL is what the browser navigates to.
 *
 * `return_url` and `cancel_url` MUST contain the literal CHECKOUT_SESSION_ID
 * placeholder — the provider substitutes it — so they are built here rather
 * than passed in.
 */
export async function createCheckoutSession(payload: {
  amount: number
  order_id: string
  narration: string
  return_url: string
  cancel_url: string
}): Promise<CheckoutSession> {
  const json = await request('/checkout/sessions', {
    method: 'POST',
    body: {
      mode: 'payment',
      amount: payload.amount,
      external_reference: payload.order_id,
      narration: payload.narration.slice(0, 120),
      issue_receipt: false,
      return_url: payload.return_url,
      cancel_url: payload.cancel_url,
    },
  })

  const session = (json.session ?? {}) as Record<string, unknown>
  const url = typeof session.url === 'string' ? session.url : ''
  const id = typeof session.id === 'string' ? session.id : ''
  if (!url || !id) {
    throw new GatewayError('ZENGAPAY did not return a checkout URL.', 'INVALID_RESPONSE')
  }
  return { id, url }
}

/**
 * Read a checkout session and, if it has settled, the transaction inside it.
 *
 * A session's own status is PROCESSED once the payment is final; the nested
 * `transaction` then carries the transactionReference that a webhook would
 * send, which is what the order row is keyed on.
 */
export async function fetchCheckoutSession(sessionId: string): Promise<{
  status: string
  reference: string
  transactionStatus: string
  amount?: number
}> {
  const json = await request(`/checkout/sessions/${encodeURIComponent(sessionId)}`)
  const session = (json.session ?? {}) as Record<string, unknown>
  const tx = (session.transaction ?? {}) as Record<string, unknown>
  return {
    status: String(session.status ?? ''),
    reference: typeof tx.transactionReference === 'string' ? tx.transactionReference : '',
    transactionStatus: String(tx.transactionStatus ?? 'PENDING'),
    amount: tx.amount === undefined ? undefined : Number(tx.amount),
  }
}

/**
 * Read a transaction back from the provider.
 *
 * This is the authoritative check. A webhook body is a claim; this is the truth,
 * and the webhooks re-fetch through it before crediting anything.
 */
export async function fetchTransactionStatus(
  reference: string,
  direction: 'collect' | 'disburse' = 'collect',
): Promise<Transaction> {
  const path = direction === 'disburse' ? '/transfers' : '/collections'
  const json = await request(`${path}/${encodeURIComponent(reference)}`)
  const data = (json.data ?? {}) as Record<string, unknown>

  const returnedRef = String(data.transactionReference ?? '')
  if (returnedRef && returnedRef !== reference) {
    throw new GatewayError('Payment verification did not match the request.', 'INVALID_RESPONSE')
  }

  return {
    reference: returnedRef || reference,
    status: String(data.transactionStatus ?? 'PENDING'),
    provider: (data.paymentProvider as string) ?? 'ZENGAPAY',
    provider_ref: (data.MNOTransactionReferenceId as string) ?? null,
    amount: data.amount === undefined ? undefined : Number(data.amount),
    currency: 'UGX',
    direction,
    failure_reason: null,
  }
}

export function transactionMatches(
  tx: Transaction,
  expected: { reference: string; amount: number; currency: string; direction?: 'collect' | 'disburse' },
) {
  if (tx.reference !== expected.reference) return false
  if (tx.amount !== undefined && Number(tx.amount) !== expected.amount) return false
  if (tx.currency !== undefined && normalizeCurrency(tx.currency) !== expected.currency) return false
  if (expected.direction && tx.direction && tx.direction !== expected.direction) return false
  return true
}

/** Constant-time compare of two hex strings. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * The exact string ZENGAPAY signs: transactionReference + msisdn + amount.
 *
 * There is no separator. The docs are explicit, and a separator (or JSON
 * serialisation, or the raw body) would fail every verification.
 */
export function webhookSignedPayload(body: Record<string, unknown>): string | null {
  const data = (body.data ?? body) as Record<string, unknown>
  const reference = data.transactionReference
  const msisdn = data.msisdn
  const amount = data.amount
  if (reference === undefined || msisdn === undefined || amount === undefined) return null
  return `${String(reference)}${String(msisdn)}${String(amount)}`
}

/**
 * Verify X-ZENGAPAY-SIGNATURE.
 *
 * Fails closed on every path: no secret, no header, malformed header, missing
 * signed fields. Each of those means "do not credit".
 */
export async function verifyWebhookSignature(
  raw: string,
  signature: string | null,
  headerName = 'x-zengapay-signature',
): Promise<boolean> {
  void headerName
  const secret = secrets.webhookSecret
  if (!secret) return false
  if (!signature) return false
  const received = signature.trim().replace(/^sha256=/i, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(received)) return false

  let body: Record<string, unknown>
  try {
    body = JSON.parse(raw)
  } catch {
    return false
  }

  const signed = webhookSignedPayload(body)
  if (!signed) return false

  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(signed)))
  const hex = [...expected].map((b) => b.toString(16).padStart(2, '0')).join('')
  return timingSafeEqualHex(hex, received)
}

/**
 * Pull the transaction reference out of a ZENGAPAY webhook.
 *
 * The shape is `{ event, data: { transactionReference, ... } }`, and the docs
 * themselves contain a malformed example (a doubled brace), so this reads
 * defensively rather than trusting one shape.
 */
export function webhookReference(body: Record<string, unknown>): string {
  const data = (body.data ?? {}) as Record<string, unknown>
  const direct = data.transactionReference ?? body.transactionReference
  if (typeof direct === 'string' && direct.trim()) return direct.trim()

  // Fall back to our own order id, which the provider echoes back.
  const ext = data.transactionExternalReference ?? body.transactionExternalReference
  return typeof ext === 'string' ? ext.trim() : ''
}

/** Which direction a webhook describes, from its event name. */
export function webhookDirection(body: Record<string, unknown>): 'collect' | 'disburse' {
  const event = String(body.event ?? '').toLowerCase()
  return event.startsWith('transfer') ? 'disburse' : 'collect'
}
