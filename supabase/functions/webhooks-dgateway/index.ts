// supabase/functions/webhooks-dgateway/index.ts
//
// DGateway calls this when a payment settles. It REPLACES
// functions/webhooks-zengapay, and the rules are the same five, in the same
// order, because those rules are what stop an anonymous request crediting a
// wallet:
//
//   1. verify the HMAC signature over the RAW body (fails closed)
//   2. read the reference out of the payload
//   3. RE-FETCH the transaction from DGateway and confirm amount + currency
//   4. fulfil ONLY on "completed"; treat "failed" as final
//   5. be idempotent — a repeated reference must not credit twice
//
// Step 3 is the one that matters most and is the easiest to skip. A webhook is
// an unsigned-by-the-provider claim that arrives over the public internet; the
// signature proves DGateway sent it, but it does not prove the amount is right.
// Asking DGateway directly is the only way to know the money is real.
//
// This route must stay PUBLIC: the caller is DGateway, not a signed-in player.
// verify_jwt is false on deploy, so the HMAC is the only thing between an
// anonymous request and a credit. Every check below fails closed.
import { json, preflight, readEnv } from '../_shared/http.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.45.4'
import {
  DgwError, dgwTransactionStatus, unwrapWebhook, verifyWebhookSignature,
} from '../_shared/dgateway.ts'

const env = (key: string) => readEnv(key)

function serviceClient() {
  const url = env('SUPABASE_URL')
  const key = env('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) throw new Error('Supabase service credentials are not configured')
  return createClient(url, key, { auth: { persistSession: false } })
}

type Order = {
  order_id: string
  user_id: string
  direction: 'collect' | 'disburse'
  amount: number
  currency: string
  reference: string
  status: string
  /** The column is `phone` on payment_orders, not `phone_number`. */
  phone: string | null
  cashout_id: string | null
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return preflight()
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)

  // The raw body is needed for the HMAC, so read text exactly once. Reading
  // `req.json()` first and re-serialising would produce different bytes and every
  // signature would fail.
  const raw = await req.text()
  const signature =
    req.headers.get('X-DGateway-Signature') || req.headers.get('x-dgateway-signature')

  if (!(await verifyWebhookSignature(raw, signature))) {
    // 401 makes an unsigned or forged attempt visible in the logs. It is also
    // what a wrong DGATEWAY_WEBHOOK_SECRET looks like: every delivery 401s and
    // nothing is credited, which is the correct failure for a misconfiguration.
    console.error('dgateway webhook: bad signature')
    return json({ error: 'invalid signature' }, 401)
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return json({ error: 'invalid JSON body' }, 400)
  }

  const evt = unwrapWebhook(payload)

  /*
   * Subscription events are acknowledged and ignored.
   *
   * This platform sells top-ups, not subscriptions: there is no recurring plan for
   * a deposit to belong to. Answering 200 stops DGateway retrying an event we will
   * never act on, and the event name is logged so a future subscription product
   * can see what it would have had to handle.
   */
  if (evt.event.startsWith('subscription.')) {
    console.log('dgateway webhook: ignoring', evt.event, evt.reference)
    return json({ ok: true, ignored: evt.event })
  }

  if (!evt.reference) {
    return json({ error: 'reference is required' }, 400)
  }

  const db = serviceClient()

  /*
   * ---- 3. Is this reference even ours?
   *
   * Ask before re-fetching. A reference we have never issued is either a stale
   * event from a previous app or someone probing the endpoint; either way the
   * honest answer is "acknowledged, nothing to do" and there is no reason to
   * spend a provider call on it. Acknowledged rather than 404 so DGateway stops
   * retrying an event we will never act on.
   */
  const { data: order, error: orderError } = await db
    .from('payment_orders')
    .select('*')
    .eq('reference', evt.reference)
    .maybeSingle<Order>()

  if (orderError) {
    // The database is the only thing that knows whether this money is ours. If it
    // cannot be read, do not guess: 502 makes DGateway retry.
    console.error('dgateway webhook: order lookup failed', orderError.message)
    return json({ error: 'could not read the order' }, 502)
  }

  if (!order) {
    console.warn('dgateway webhook: no order for reference', evt.reference)
    return json({ ok: true, ignored: 'unknown reference' })
  }

  // ---- 4. Re-fetch the truth. Nothing below this line trusts the body.
  let tx
  try {
    tx = await dgwTransactionStatus(evt.reference)
  } catch (e) {
    const err = e as DgwError
    // A provider blip must not be acknowledged as final, or a real payment is
    // lost: answer 502 so DGateway retries.
    console.error('dgateway webhook: status re-fetch failed', err.code, err.message)
    return json({ error: 'could not confirm the transaction', code: err.code }, 502)
  }

  /*
   * Dispatch on OUR record of what the payment was for, not on the provider's
   * `direction` field. The order row is what the money was collected for, and it
   * was written before the provider was ever called — so it cannot be influenced
   * by the request that is arriving now. A collect can therefore never be settled
   * as a payout.
   */
  if (order.direction === 'disburse') {
    return await settlePayout(db, order, tx)
  }
  return await settleTopUp(db, order, tx)
})

/**
 * Credit a player's top-up.
 *
 * `apply_store_topup` is the existing, tested credit path: it is idempotent by
 * reference, it refuses to credit an account the checkout email does not
 * unambiguously identify, and it writes the ledger row. Reusing it rather than
 * writing a second crediting function is the whole point — two functions that can
 * credit a wallet is two places for a double-credit bug to live.
 */
async function settleTopUp(
  db: ReturnType<typeof serviceClient>,
  order: Order,
  tx: Awaited<ReturnType<typeof dgwTransactionStatus>>,
): Promise<Response> {
  const reference = order.reference

  // Already settled. DGateway retries deliveries, and a retry must be a no-op:
  // this is the idempotency guarantee, checked before any crediting call.
  if (order.status === 'completed') {
    return json({ ok: true, status: 'completed', duplicate: true })
  }

  // A completed transaction for a different amount than we asked for is not ours
  // to credit. This is the check that stops a forged-but-correctly-signed 1 UGX
  // payment resolving a 50,000 UGX order.
  if (Math.abs(tx.amount - order.amount) > 0.01) {
    // Belt and braces: apply_store_topup_by_user refuses this too, on its own
    // arguments, so a mistake here cannot become a credit there.
    console.error(
      'dgateway webhook: amount mismatch',
      reference, 'ordered', order.amount, 'settled', tx.amount,
    )
    return json({ ok: true, ignored: 'amount mismatch' }, 200)
  }
  if (tx.currency && order.currency && tx.currency !== order.currency.toUpperCase()) {
    console.error('dgateway webhook: currency mismatch', reference, order.currency, tx.currency)
    return json({ ok: true, ignored: 'currency mismatch' }, 200)
  }

  if (tx.status === 'pending') {
    // Not terminal. Acknowledge so DGateway retries later; do not touch the wallet.
    return json({ ok: true, status: 'pending' })
  }

  if (tx.status === 'failed') {
    await db.from('payment_orders')
      .update({ status: 'failed' })
      .eq('reference', reference)
    return json({ ok: true, status: 'failed' })
  }

  // ---- completed. Credit through the existing, idempotent path.
  //
  // The amount credited is the ORDER's amount, not the transaction's, and not the
  // net. `apply_store_topup` pegs 10 PX = 1 UGX. DGateway keeps 8% of a collect,
  // so net_amount is smaller — but the player paid the gross, and the fee is the
  // operator's cost, not the player's. Crediting net would shortchange every
  // deposit by 8%; crediting anything from the webhook body would be creditable
  // by whoever can sign a request.
  /*
   * Credit by EXPLICIT USER, not by email.
   *
   * This called `apply_store_topup` on the belief — written in a comment here —
   * that it could credit "by the user id already on the order". It cannot: that
   * function has no user parameter and resolves the wallet only by matching
   * `p_buyer_email` against auth.users. With a null email it parked the row as
   * `no_checkout_email` and returned `{credited: false}` — and this handler then
   * marked the order completed anyway.
   *
   * That is the worst failure this file can have: the money leaves the phone, the
   * order says settled, and the player's balance never moves. Nothing on screen
   * would have said so. `apply_store_topup_by_user` takes the user the order names,
   * re-checks the amount against the order's, and is idempotent by reference.
   */
  const { data, error } = await db.rpc('apply_store_topup_by_user', {
    p_reference: reference,
    p_user: order.user_id,
    // What the provider says settled, and what our own order says was asked for.
    // The database refuses the credit if they differ, so this guard does not
    // depend on this file being correct.
    p_amount: tx.amount,
    p_expected_amount: order.amount,
    p_currency: order.currency,
    p_provider: 'dgateway',
    p_provider_ref: tx.reference,
    p_buyer_phone: order.phone,
  })

  if (error) {
    // 502 so DGateway retries: the money is real and the credit failed.
    console.error('dgateway webhook: credit failed', reference, error.message)
    return json({ error: 'could not credit the wallet' }, 502)
  }

  /*
   * The function's answer decides. A `credited: false` from a database that ran
   * fine is a REFUSAL — unknown user, mismatched amount, missing wallet — and
   * marking the order completed over it is exactly the bug this rewrite exists to
   * fix. A replay is the one `false` that is a success.
   */
  const result = (data ?? {}) as { credited?: boolean; replay?: boolean; reason?: string }

  if (result.replay) {
    await db.from('payment_orders').update({ status: 'completed' }).eq('reference', reference)
    return json({ ok: true, status: 'completed', duplicate: true })
  }

  if (!result.credited) {
    console.error(
      'dgateway webhook: REFUSED to credit', reference,
      'reason', result.reason, 'order', order.order_id, 'user', order.user_id,
    )
    // Not 502: retrying an amount mismatch or a missing wallet will not fix it,
    // and a retry loop would hide the problem in a log nobody reads twice. The
    // order stays unsettled so it appears on the recovery screen instead.
    return json({
      ok: false,
      error: 'credit refused',
      reason: result.reason,
      reference,
    }, 200)
  }

  await db.from('payment_orders')
    .update({ status: 'completed' })
    .eq('reference', reference)

  return json({ ok: true, status: 'completed', result: data })
}

/**
 * Settle a payout.
 *
 * The cashout hold is released only on a completed disbursement, and only for the
 * cashout the order names. A failed payout must not leave PX held forever, which
 * is what `release_payout_hold` (or its equivalent) exists for.
 */
async function settlePayout(
  db: ReturnType<typeof serviceClient>,
  order: Order,
  tx: Awaited<ReturnType<typeof dgwTransactionStatus>>,
): Promise<Response> {
  const reference = order.reference
  if (tx.status === 'pending') return json({ ok: true, status: 'pending' })

  await db.from('payment_orders')
    .update({ status: tx.status })
    .eq('reference', reference)

  // The cashout row is the source of truth for the hold; the existing
  // settle_cashout path owns releasing it. Kept as a separate concern so a payout
  // bug cannot silently credit a deposit.
  if (order.cashout_id) {
    // The enum is (requested | pending_provider | paid | failed | cancelled):
    // DGateway's "completed" is our "paid".
    const { error } = await db.rpc('settle_cashout', {
      p_cashout: order.cashout_id,
      p_status: tx.status === 'completed' ? 'paid' : 'failed',
      p_reason: tx.status === 'failed' ? (tx.failure_reason || 'payout failed') : null,
    })
    if (error) {
      console.error('dgateway webhook: cashout settle failed', order.cashout_id, error.message)
      return json({ error: 'could not settle the payout' }, 502)
    }
  }

  return json({ ok: true, status: tx.status })
}
