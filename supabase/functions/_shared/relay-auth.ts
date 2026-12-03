// supabase/functions/_shared/relay-auth.ts
//
// Verifying that a request came from the shop's phone.
//
// WHY THIS IS ITS OWN MODULE
//
// It used to live inline in the edge function, which meant it could only ever be
// exercised by making a real HTTP request to a deployed function — something this
// project cannot do from CI, and something nobody does before a payment. That made
// the single check standing between the public internet and the money path the
// least-tested code in the system.
//
// Pulled out, it is a pure function of (secret, headers, body, now) and can be
// tested exhaustively offline, including the cases that matter: a signature from
// the wrong secret, a replayed request, a clock that is wrong by an hour.
//
// THE SHAPE OF A SIGNED REQUEST
//
//   x-relay-id:        which phone (free text; every phone gets its own)
//   x-relay-timestamp: milliseconds since the epoch
//   x-relay-signature: HMAC-SHA256(secret, `${id}.${timestamp}.${rawBody}`) as hex
//
// The Android app builds that exact string in RelaySender.java. If either side
// changes, both must.

/** How far a signed timestamp may drift. Enough for a slow phone, not a replay. */
export const MAX_SKEW_MS = 5 * 60 * 1000

/**
 * Compare two strings without leaking where they differ, through timing.
 *
 * Length is compared first and returned early. That does leak length, which is
 * fine here: the honest value is always a 64-character hex digest, so length
 * carries no information an attacker does not already have.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** HMAC-SHA256 as lowercase hex. */
export async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export type RelayVerdict =
  | { ok: true; relayId: string; timestamp: number }
  | { ok: false; status: number; error: string; hint: string }

/**
 * Decide whether a request is from the relay.
 *
 * `hint` exists because every failure here looks identical from the phone: the app
 * prints the server's words, and "bad signature" alone sends someone to check the
 * wrong thing. The hint says what to actually look at.
 */
export async function verifyRelayRequest(opts: {
  secret: string | null
  relayId: string | null
  timestamp: string | null
  signature: string | null
  body: string
  now?: number
}): Promise<RelayVerdict> {
  const now = opts.now ?? Date.now()

  if (!opts.secret) {
    // Fails closed. Without the secret there is no way to tell the shop's phone
    // from anyone else, and accepting would be worse than being down.
    return {
      ok: false,
      status: 503,
      error: 'relay is not configured',
      hint: 'SMS_RELAY_SECRET is not set on this project.',
    }
  }

  const relayId = (opts.relayId ?? '').trim()
  const timestamp = (opts.timestamp ?? '').trim()
  const signature = (opts.signature ?? '').trim()

  if (!relayId || !timestamp || !signature) {
    return {
      ok: false,
      status: 401,
      error: 'missing relay headers',
      hint: 'The app must send x-relay-id, x-relay-timestamp and x-relay-signature.',
    }
  }

  const ts = Number(timestamp)
  if (!Number.isFinite(ts)) {
    return {
      ok: false,
      status: 401,
      error: 'invalid timestamp',
      hint: 'x-relay-timestamp must be milliseconds since the epoch.',
    }
  }

  if (Math.abs(now - ts) > MAX_SKEW_MS) {
    // A phone whose clock is wrong is the most common real cause, and it is not
    // obvious from a 401. Say so.
    const drift = Math.round((now - ts) / 1000)
    return {
      ok: false,
      status: 401,
      error: 'stale or invalid timestamp',
      hint:
        `The phone's clock is ${Math.abs(drift)}s ` +
        `${drift > 0 ? 'behind' : 'ahead'} of the server. Set the phone to automatic time.`,
    }
  }

  const expected = await hmacHex(opts.secret, `${relayId}.${timestamp}.${opts.body}`)
  if (!timingSafeEqual(expected, signature.toLowerCase())) {
    return {
      ok: false,
      status: 401,
      error: 'bad signature',
      hint: 'The secret on the phone does not match SMS_RELAY_SECRET on this project.',
    }
  }

  return { ok: true, relayId, timestamp: ts }
}
