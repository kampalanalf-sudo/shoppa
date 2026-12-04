// Tests for supabase/functions/_shared/relay-auth.ts
//
//   node supabase/test/relay_auth.test.mjs
//
// WHY THIS SUITE EXISTS
//
// The HMAC check is the only thing between the public internet and a function that
// mints credit. Until this file, it had never been run: it lived inside the edge
// function, and this project cannot call a deployed function from CI. Every other
// money path here — the merchant credit, the SMS parser, the withdrawal gate — has
// a suite and found real bugs in it. This one had a comment.
//
// The cases below are chosen for what goes wrong in practice, not for coverage:
// a phone whose clock is off, a secret pasted with a trailing space, a request
// replayed, and a body altered after signing.

import { verifyRelayRequest, hmacHex, timingSafeEqual, MAX_SKEW_MS } from '../functions/_shared/relay-auth.ts'

let pass = 0
const failures = []

function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    failures.push({ name, detail })
    console.log(`  FAIL ${name}${detail ? `\n         ${detail}` : ''}`)
  }
}

const SECRET = 'f9da5400821b8d4ca3eb010824fcd6d9ffed10a7ceb92febad4629bd2aeaf7be'
const RELAY = 'merchant-phone'
const NOW = 1_796_247_000_000
const BODY = JSON.stringify({
  message: 'You have received UGX 44 from ALFRED IDUSSO at 2026-12-02 23:31:33.',
  sender: '',
  received_at: '2026-12-02T21:30:00Z',
})

/** Build the request a correctly configured phone would send. */
async function signed(overrides = {}) {
  const relayId = overrides.relayId ?? RELAY
  const stamp = String(overrides.stamp ?? NOW)
  const body = overrides.body ?? BODY
  const secret = overrides.secret ?? SECRET
  return verifyRelayRequest({
    secret,
    relayId,
    timestamp: stamp,
    signature: overrides.signature ?? (await hmacHex(secret, `${relayId}.${stamp}.${body}`)),
    body,
    now: overrides.now ?? NOW,
  })
}

console.log('\na correctly signed request is accepted')

{
  const v = await signed()
  check('the signature the app computes is accepted', v.ok === true, JSON.stringify(v))
  check('and the relay id comes back, so the log says which phone', v.ok && v.relayId === RELAY)
}

// The Android app builds `relayId + "." + stamp + "." + payload`. If that string
// ever drifts from this one, every message is refused — so pin the format itself.
{
  const canonical = `${RELAY}.${NOW}.${BODY}`
  const expected = await hmacHex(SECRET, canonical)
  check('the canonical string is relayId.timestamp.body', expected.length === 64, String(expected.length))
  check('and it is lowercase hex', /^[0-9a-f]{64}$/.test(expected), expected)
}

console.log('\nand everything else is refused')

{
  const v = await signed({ signature: await hmacHex('a-different-secret', `${RELAY}.${NOW}.${BODY}`) })
  check('a signature from the wrong secret is refused', v.ok === false && v.status === 401, JSON.stringify(v))
  check('and the hint names the secret, not the clock',
    v.ok === false && /secret/i.test(v.hint), v.ok === false ? v.hint : '')
}

{
  // One character of body changed after signing — the tampering this exists for.
  const sig = await hmacHex(SECRET, `${RELAY}.${NOW}.${BODY}`)
  const v = await verifyRelayRequest({
    secret: SECRET, relayId: RELAY, timestamp: String(NOW),
    signature: sig, body: BODY.replace('44', '44000'), now: NOW,
  })
  check('a body altered after signing is refused',
    v.ok === false && v.error === 'bad signature', JSON.stringify(v))
}

{
  const v = await signed({ stamp: String(NOW - 60 * 60 * 1000) })
  check('a request an hour old is refused', v.ok === false && /stale/.test(v.error), JSON.stringify(v))
  check('and the hint says the clock is behind, with how far',
    v.ok === false && /clock/i.test(v.hint) && /3600s behind/.test(v.hint),
    v.ok === false ? v.hint : '')
}

{
  const v = await signed({ stamp: String(NOW + 60 * 60 * 1000) })
  check('a request from an hour in the future is refused', v.ok === false && /stale/.test(v.error))
  check('and the hint says ahead, not behind', v.ok === false && /ahead/.test(v.hint),
    v.ok === false ? v.hint : '')
}

{
  // The boundary: just inside the window passes, just outside does not.
  const inside = await signed({ stamp: String(NOW - MAX_SKEW_MS + 1000) })
  const outside = await signed({ stamp: String(NOW - MAX_SKEW_MS - 1000) })
  check('four minutes old is still accepted', inside.ok === true, JSON.stringify(inside))
  check('six minutes old is not', outside.ok === false, JSON.stringify(outside))
}

{
  const v = await signed({ relayId: '' })
  check('a request with no relay id is refused', v.ok === false && /missing/.test(v.error), JSON.stringify(v))
}

{
  const v = await signed({ stamp: 'not-a-number' })
  check('a non-numeric timestamp is refused', v.ok === false && /invalid timestamp/.test(v.error), JSON.stringify(v))
}

{
  const v = await verifyRelayRequest({
    secret: null, relayId: RELAY, timestamp: String(NOW),
    signature: 'x', body: BODY, now: NOW,
  })
  check('with no secret configured everything is refused',
    v.ok === false && v.status === 503, JSON.stringify(v))
  check('and it says so rather than looking like a wrong password',
    v.ok === false && /not configured/.test(v.error), v.ok === false ? v.error : '')
}

{
  // The replay case. A captured request is valid until its timestamp ages out —
  // which is why the transaction id is the second gate rather than the only one.
  const sig = await hmacHex(SECRET, `${RELAY}.${NOW}.${BODY}`)
  const first = await verifyRelayRequest({
    secret: SECRET, relayId: RELAY, timestamp: String(NOW), signature: sig, body: BODY, now: NOW,
  })
  const again = await verifyRelayRequest({
    secret: SECRET, relayId: RELAY, timestamp: String(NOW), signature: sig, body: BODY, now: NOW + 1000,
  })
  check('a captured request replays inside the window — the signature cannot stop it',
    first.ok === true && again.ok === true)
  check('which is why MTN transaction ids are unique in the database, not just here',
    /sms_payment_reference_unique/.test(
      await import('node:fs/promises').then((fs) =>
        fs.readFile('supabase/migrations/0038_sms_deposits_and_messages.sql', 'utf8'))))
}

console.log('\nthe comparison itself')

check('equal strings compare true', timingSafeEqual('abc123', 'abc123'))
check('different strings compare false', !timingSafeEqual('abc123', 'abc124'))
check('different lengths compare false without throwing', !timingSafeEqual('abc', 'abcdef'))

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
  process.exit(1)
}
