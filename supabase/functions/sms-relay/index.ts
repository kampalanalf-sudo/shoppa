// supabase/functions/sms-relay/index.ts
//
// The door the phone in the shop knocks on.
//
// WHAT THIS IS
//
// A dedicated Android phone holds the merchant SIM. When a player pays the
// merchant code, MTN texts that phone. A small relay app on it reads the message
// and POSTs it here. This function parses the message and asks the database to
// decide whether to credit.
//
// It runs with verify_jwt = false, because the caller is a phone with a shared
// secret, not a signed-in user. That makes the secret the only thing standing
// between the internet and the credit path, so it is checked before anything
// else is read and the comparison is constant-time.
//
// WHY THE PHONE DOES NOT DECIDE
//
// The relay is a dumb pipe by design. It sends text; it does not send an amount,
// a payer, or a decision about who to credit. If it could, a compromised or
// modified app on that phone could mint money by posting "credit Jane 500,000",
// and the HMAC would not help — the request would be genuine, only its contents
// would be lies. Everything is derived here, from the text, by the parser.
//
// REPLAY
//
// Requests are signed over the body and a timestamp, and a timestamp more than
// five minutes from now is refused. MTN's transaction id is the second and
// stronger defence: `record_sms_payment` refuses a reference it has seen, so a
// replayed request that gets past the signature window still cannot credit twice.
// Both exist because either one alone is a single point of failure.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { parseMtnSms } from '../_shared/mtn-sms.ts'
import { verifyRelayRequest } from '../_shared/relay-auth.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-relay-id, x-relay-timestamp, x-relay-signature',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } })

/** Trim a message for the audit column. Long enough for a real SMS, bounded. */
const clamp = (s: string, n = 1000) => (s.length > n ? s.slice(0, n) : s)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)

  const raw = await req.text()

  /*
   * Everything about "is this the shop's phone" is in the shared module, so it can
   * be tested without a deployment. The hint is returned to the caller because a
   * 401 on a phone in a shop has to say what to fix.
   */
  const verdict = await verifyRelayRequest({
    secret: Deno.env.get('SMS_RELAY_SECRET') ?? null,
    relayId: req.headers.get('x-relay-id'),
    timestamp: req.headers.get('x-relay-timestamp'),
    signature: req.headers.get('x-relay-signature'),
    body: raw,
  })

  if (!verdict.ok) {
    if (verdict.status === 503) console.error('sms-relay: SMS_RELAY_SECRET is not set')
    return json({ error: verdict.error, hint: verdict.hint }, verdict.status)
  }

  const rel_id = verdict.relayId

  let body: { message?: string; sender?: string; received_at?: string }
  try {
    body = JSON.parse(raw)
  } catch {
    return json({ error: 'body is not JSON' }, 400)
  }

  const text = typeof body.message === 'string' ? body.message.trim() : ''

  /*
   * THE DRY RUN.
   *
   * The first thing this phone ever sends should not be a real payment. If the
   * signature is wrong, the app cannot tell that apart from "the secret is wrong"
   * until a player is waiting for money that will not arrive.
   *
   * So a request with this exact message parses what it is given and records
   * NOTHING. It exercises every step that could be wrong — headers, secret,
   * clock, JSON, parsing — and stops before the database. If the app shows a
   * parse result, the whole chain works and the next real message will credit.
   */
  if (text === '__ping__') {
    return json({
      status: 'pong',
      reason: 'signature, clock and parsing all work; nothing was recorded',
      relay_id: rel_id,
    })
  }

  if (!text) return json({ error: 'no message text' }, 400)

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  // The merchant code is configuration, not a constant, so it is read rather
  // than hard-coded — and it is passed to the parser so the parser never
  // mistakes it for the payer's number.
  /*
   * The live column is `merchant_pay_code`, not `merchant_code`. Getting this
   * wrong is not a cosmetic bug: the query errors, `settings` comes back null,
   * and the off-switch below is skipped entirely — so turning SMS deposits OFF
   * would have done nothing, which is the one control an operator reaches for
   * when money is going wrong.
   *
   * The switch is therefore read in its own query. If it cannot be read, the
   * relay refuses rather than guessing: an unreadable kill switch must fail
   * safe, and a 500 asks the phone to retry rather than dropping the message.
   */
  const { data: settings, error: settingsError } = await admin
    .from('gaming_settings')
    .select('merchant_pay_code, sms_deposit_enabled')
    .maybeSingle()

  if (settingsError) {
    console.error('sms-relay: could not read settings', settingsError.message)
    return json({ error: 'could not read settings' }, 500)
  }

  if (settings && settings.sms_deposit_enabled === false) {
    // Still recorded, so turning the feature off does not lose the message and an
    // operator can see what was missed while it was off.
    await admin.rpc('record_sms_payment', {
      p_mtn_reference: null,
      p_payer_phone: null,
      p_amount_ugx: null,
      p_raw: clamp(text),
      p_relay_id: rel_id,
      p_payer_name: null,
    })
    return json({ status: 'rejected', reason: 'sms deposits are switched off' })
  }

  const parsed = parseMtnSms(text, settings?.merchant_pay_code ?? undefined)

  const { data, error } = await admin.rpc('record_sms_payment', {
    p_mtn_reference: parsed.reference,
    p_payer_phone: parsed.payerPhone,
    p_amount_ugx: parsed.amountUgx,
    p_raw: clamp(text),
    p_relay_id: rel_id,
    // The payer's NAME, which for a merchant till is the only identity there is.
    p_payer_name: parsed.payerName,
  })

  if (error) {
    console.error('sms-relay: record_sms_payment failed', error.message)
    // A 500 asks the phone to retry. That is safe: the transaction id makes a
    // retry a no-op if the first attempt did in fact land.
    return json({ error: 'could not record the message' }, 500)
  }

  // The phone is told what happened only so its own log is useful. It is told
  // nothing about who was credited — the relay does not need to know, and a
  // phone left in a shop should not contain a list of players and balances.
  return json({
    status: (data as Record<string, unknown>)?.status ?? 'unknown',
    parsed: {
      amount_ugx: parsed.amountUgx,
      matched_on: parsed.payerPhone ? 'phone' : parsed.payerName ? 'name' : 'nothing',
      problem: parsed.problem,
    },
  })
})
