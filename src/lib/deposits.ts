// src/lib/deposits.ts
//
// The deposit screen's data, and the Float credit product.
//
// TWO THINGS LIVE HERE, AND THEY ARE DIFFERENT
//
//   1. Deposits. The player tops up from a number that is THEIR OWN and is not
//      editable on the top-up page. A number that could be retyped on that page
//      is a number that can be pointed at someone else's wallet by accident, and
//      the whole point of the screen is that the money lands in the account that
//      is signed in.
//
//   2. "Float Me". The same deposit, paid for by a different phone: the player
//      generates a code, and sends it to whoever is willing to pay. That route is
//      public on the server (`gift`), because the payer usually has no account.
//
//   3. Float (the loan). Money lent to the player, credited to the gaming wallet,
//      repaid in three instalments inside 24 hours, with a 6%-per-day levy after
//      that. Every number here comes from a database function; nothing on this
//      side decides a limit, an instalment or a fee.
import { api } from './api'
import { supabase } from './supabase'
import { SUPABASE_ANON_KEY, SUPABASE_FUNCTIONS_URL } from './backend'

// ----------------------------------------------------- merchant deposits -----
//
// The rail that works when the gateway does not.
//
// A merchant code has no callback. Nothing tells this app that money arrived, so
// nothing here may claim that it did. What the player gets is the code to pay
// into, an amount, and a reference they must quote; what they get back is the
// honest state of their request until a person has matched the payment on the
// MTN statement and released it.
//
// Which means: no optimistic balance, no "credited" toast without a server value,
// and no path from this file to the crediting function. `mark_merchant_deposit_paid`
// is executable by `service_role` alone — the console calls it from `admin-ops`,
// where the admin's identity is checked against `profiles.is_admin`.

export type MerchantDetails = {
  enabled: boolean
  code: string
  account_name: string
  network: string
  min_ugx: number
  max_ugx: number
  /**
   * DGateway store payment link, from `gaming_settings.deposit_link_url`.
   *
   * Optional on purpose: it is created in the DGateway console and can be retired
   * there, and the screen must say "not configured" rather than guess a URL.
   */
  deposit_link_url?: string | null
}

export type MerchantDeposit = {
  code: string
  amount_ugx: number
  status: 'awaiting_payment' | 'credited' | 'cancelled' | 'reversed'
  created_at: string
  expires_at: string
  credited_px?: number
  credited_at?: string | null
}

/** Where to pay. Read from `gaming_settings`, so the code is not baked into a bundle. */
export async function merchantPayDetails(): Promise<MerchantDetails | null> {
  if (!supabase) return null
  const { data, error } = await supabase.rpc('merchant_pay_details')
  if (error || !data) return null
  return data as MerchantDetails
}

/**
 * What the player quotes as the payment reference.
 *
 * The phone number they pay FROM — not a code we generate. A player paying from
 * their own handset has their number in front of them, so the reference costs
 * them nothing to remember or type. The cost is on the matching side: the SMS
 * relay can only attribute a payment when the sending number matches exactly one
 * account, and anything ambiguous goes to a person. That is the trade the
 * business asked for, and `release_sms_payment` is the human floor under it.
 */
export type PayReference = {
  phone: string | null
  local: string | null
  has_phone: boolean
}

export async function myPayReference(): Promise<PayReference> {
  if (!supabase) return { phone: null, local: null, has_phone: false }
  const { data, error } = await supabase.rpc('my_pay_reference')
  if (error || !data) return { phone: null, local: null, has_phone: false }
  return data as PayReference
}

/** Get a reference to quote when paying. Two open at a time, enforced in the database. */
export async function createMerchantDeposit(amountUgx: number): Promise<MerchantDeposit> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('create_merchant_deposit', {
    p_amount_ugx: Math.round(amountUgx),
  })
  if (error) throw new Error(friendly(error.message))
  return data as MerchantDeposit
}

/** The live request, so a returning player sees the reference they already have. */
export async function myMerchantDeposit(): Promise<MerchantDeposit | null> {
  if (!supabase) return null
  const { data } = await supabase.rpc('my_merchant_deposit')
  const body = data as { live: boolean } & MerchantDeposit
  if (!body?.live) return null
  return body
}

/**
 * The state of one request.
 *
 * Read straight from the table rather than a function: RLS already limits a
 * player to their own rows, and the screen needs the credited amount once it is
 * released, which the "live" helper deliberately does not return.
 */
export async function merchantDepositStatus(code: string): Promise<MerchantDeposit | null> {
  if (!supabase) return null
  const { data } = await supabase
    .from('merchant_deposits')
    .select('code, amount_ugx, status, created_at, expires_at, credited_px, credited_at')
    .eq('code', code.trim().toUpperCase())
    .maybeSingle()
  return (data as MerchantDeposit | null) ?? null
}

export async function cancelMerchantDeposit(code: string): Promise<void> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { error } = await supabase.rpc('cancel_merchant_deposit', { p_code: code })
  if (error) throw new Error(friendly(error.message))
}

// -------------------------------------------------------------- deposits -----

export type DepositRequest = {
  id: string
  code: string
  amount: number
  currency: string
  status: 'pending' | 'paid' | 'expired' | 'cancelled'
  expires_at: string
  created_at?: string
}

/** Ask someone else to pay. One live request at a time, enforced in the database. */
export async function createDepositRequest(amount: number): Promise<DepositRequest> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('create_deposit_request', {
    p_amount: Math.round(amount),
    p_currency: 'UGX',
  })
  if (error) throw new Error(friendly(error.message))
  return data as DepositRequest
}

/**
 * The live request, if there is one, so a returning player sees the code they
 * already sent rather than being told they cannot make another.
 */
export async function currentDepositRequest(): Promise<DepositRequest | null> {
  if (!supabase) return null
  const { data } = await supabase
    .from('deposit_requests')
    .select('*')
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(1)
  const row = (data ?? [])[0] as DepositRequest | undefined
  if (!row) return null
  // Expiry is the database's clock, not the phone's.
  if (new Date(row.expires_at).getTime() <= Date.now()) return null
  return row
}

export async function cancelDepositRequest(code: string): Promise<void> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { error } = await supabase.rpc('cancel_deposit_request', { p_code: code })
  if (error) throw new Error(friendly(error.message))
}

/** The public lookup the sponsor's page uses before it charges anyone. */
export type GiftLookup =
  | { found: false; error?: string }
  | {
      found: true
      code: string
      amount: number
      currency: string
      status: 'pending' | 'paid' | 'expired' | 'cancelled'
      expires_at: string
    }

export async function lookupDepositCode(code: string): Promise<GiftLookup> {
  const res = await fetch(
    `${SUPABASE_FUNCTIONS_URL}/gift?op=lookup&code=${encodeURIComponent(code.trim().toUpperCase())}`,
    { headers: { apikey: SUPABASE_ANON_KEY } },
  )
  const body = await res.json().catch(() => ({}))
  if (!res.ok && !body?.found) {
    return { found: false, error: body?.error || 'Could not check that code right now.' }
  }
  return body as GiftLookup
}

/** Charge the payer's own phone for someone else's deposit. */
export async function payDepositCode(code: string, phone: string): Promise<{
  reference: string
  status: string
  amount: number
  currency: string
  message: string
}> {
  const res = await fetch(`${SUPABASE_FUNCTIONS_URL}/gift?op=pay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: SUPABASE_ANON_KEY },
    body: JSON.stringify({ code, phone }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.error || 'That payment could not be started.')
  return body
}

/** Link a friend can open. Hash-routed, so it works on the static deploy. */
export const giftLink = (code: string) =>
  `${window.location.origin}${window.location.pathname}#float-me?code=${code}`

// ------------------------------------------------------------------ float ----

export type FloatInstallment = { n: number; due_at: string; amount: number; paid: number }

export type FloatOffer = {
  eligible: boolean
  limit: number
  reason?: string | null
  levy_rate?: number
  installments?: number
  window_hours?: number
  outstanding?: number
}

export type FloatState =
  | { open: false; balance: number; offer: FloatOffer }
  | {
      open: true
      float: string
      principal: number
      owed: number
      repaid: number
      outstanding: number
      levy_due: number
      levy_rate: number
      due_at: string
      overdue: boolean
      balance: number
      installments: FloatInstallment[]
    }

export async function floatState(): Promise<FloatState> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('float_state')
  if (error) throw new Error(friendly(error.message))
  return data as FloatState
}

export async function requestFloat(amount: number): Promise<{
  float: string
  principal: number
  owed: number
  balance: number
  due_at: string
  installments: FloatInstallment[]
}> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('request_float', { p_amount: Math.round(amount) })
  if (error) throw new Error(friendly(error.message))
  return data
}

export async function repayFloat(amount: number): Promise<{
  paid: number
  balance: number
  repaid: number
  owed: number
  outstanding: number
  status: 'active' | 'settled'
}> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('repay_float', { p_amount: Math.round(amount) })
  if (error) throw new Error(friendly(error.message))
  return data
}

/**
 * Database errors are written for a person — "you already have a deposit request
 * open" is exactly what the player needs to read. Only the ones that are not are
 * replaced, so a Postgres internal never reaches the screen.
 */
function friendly(message: string): string {
  const m = (message || '').replace(/^.*?ERROR:\s*/i, '').trim()
  if (!m) return 'That did not work. Please try again.'
  if (/violates row-level security|permission denied|JWT|not authenticated/i.test(m)) {
    return 'Please sign in again — your session has expired.'
  }
  return m
}

// ------------------------------------------------- responsible play --------
//
// Everything below is a thin wrapper. The database decides what a limit means,
// whether a raise is immediate, and whether a player is excluded — this file
// only carries the answer to the screen. Nothing here should ever compute a
// limit or an exclusion locally: a client that thinks it knows is a client that
// can disagree with the server about whether someone may play.

export type Headroom = {
  daily_limit: number | null
  weekly_limit: number | null
  daily_used: number
  weekly_used: number
  daily_left: number | null
  weekly_left: number | null
  at_limit: boolean
}

export type PlayStatus = {
  age_ok: boolean
  age_verified: boolean
  age_required: number
  excluded: boolean
  headroom: Headroom
  limits: {
    daily_limit: number | null
    weekly_limit: number | null
    daily_pending: number | null
    weekly_pending: number | null
    pending_at: string | null
  } | null
  float: { eligible: boolean; limit: number; reason?: string | null }
}

/** The account screen's single call: age, exclusion, headroom and the float offer. */
export async function playStatus(): Promise<PlayStatus> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('play_status')
  if (error) throw new Error(friendly(error.message))
  return data as PlayStatus
}

/**
 * Set a deposit limit in shillings.
 *
 * Lowering is instant, raising waits 24 hours — the server enforces that, and
 * the returned `pending` flag is how the screen explains it. Pass null for a
 * limit you are not changing (not for "no limit"; there is no way to remove a
 * limit, only to raise it, which is deliberate).
 */
export async function setPlayLimits(daily: number | null, weekly: number | null): Promise<{
  daily: number | null
  weekly: number | null
  pending: boolean
  pending_daily: number | null
  pending_weekly: number | null
  takes_effect_at: string | null
  note?: string
}> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('set_play_limits', {
    p_daily: daily === null ? null : Math.round(daily),
    p_weekly: weekly === null ? null : Math.round(weekly),
  })
  if (error) throw new Error(friendly(error.message))
  return data
}

/**
 * Stop playing for a while. `days` null = permanent.
 *
 * This is not reversible from the player's side, by design: a break you can
 * cancel the moment it stops being convenient is not a break.
 */
export async function selfExclude(days: number | null, reason?: string): Promise<{
  until: string | null
  permanent: boolean
  note?: string
}> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('self_exclude', {
    p_days: days,
    p_reason: reason ?? null,
  })
  if (error) throw new Error(friendly(error.message))
  return data
}
