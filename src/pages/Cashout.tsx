import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'
import { disburse, usePaymentPoll } from '../lib/payments'
import { money } from '../lib/format'
import { railForPhone, validPhone } from '../lib/proxicash'
import { sfx } from '../lib/sound'
import { IconChevronLeft, IconShield, IconCheck } from '../components/Icons'

type Row = {
  id: string
  kind: 'momo' | 'crypto'
  amount_px: number
  ugx: number
  status: string
  phone: string | null
  asset: string | null
  created_at: string
  failure_reason: string | null
}

/** Smallest withdrawal, in shillings. Was 10,000 PX, which was the 1,000 UGX floor. */
const MIN_CASHOUT = 1000
const CRYPTO = ['USDT', 'USDC', 'BTC'] as const

const STATUS_TONE: Record<string, string> = {
  requested: 'text-slate-400',
  pending_provider: 'text-amber-300',
  paid: 'text-emerald-300',
  failed: 'text-rose-300',
  cancelled: 'text-slate-500',
}

export function Cashout({ onBack }: { onBack: () => void }) {
  const { profile, wallet, refreshWallet, updateProfile } = useAuth()
  const balance = wallet?.balance_px ?? 0

  const [tab, setTab] = useState<'momo' | 'crypto'>('momo')
  const [amount, setAmount] = useState(MIN_CASHOUT)
  const [phone, setPhone] = useState(profile?.phone ?? '')
  const [asset, setAsset] = useState<(typeof CRYPTO)[number]>('USDT')
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [reference, setReference] = useState<string | null>(null)
  const [deposited, setDeposited] = useState<boolean | null>(null)
  const poll = usePaymentPoll(reference)

  // Amounts are already shillings: request_cashout takes UGX and the row's
  // `amount_px` column holds that same number.
  const ugxAmount = useMemo(() => Math.round(amount), [amount])
  const rail = useMemo(() => railForPhone(phone), [phone])

  /**
   * Has this player ever put money in?
   *
   * Withdrawals cost the business real money in fees, and an account that has
   * only ever received play credit from a bonus or a rain can drain the float
   * without ever funding it. Requiring one deposit first is the check that makes
   * a free-credit farm unprofitable.
   *
   * `null` means "not known yet" and the gate stays open until we know — a player
   * with a clear record should never be blocked by a slow query.
   */
  const loadedDepositFlag = useCallback(async () => {
    const client = supabase
    if (!client || !profile?.id) return
    // Two tables, because a deposit can arrive by two routes and the UI must
    // agree with the trigger — a screen that says "you may withdraw" while the
    // database refuses is worse than no message at all.
    const [merchant, sms] = await Promise.all([
      client.from('merchant_deposits').select('id').eq('user_id', profile.id).eq('status', 'credited').limit(1),
      client.from('sms_payments').select('id').eq('user_id', profile.id).eq('status', 'credited').limit(1),
    ])
    // An error is not evidence of absence: leave the flag unknown so the gate
    // stays open and the database has the final word.
    if (merchant.error && sms.error) return
    setDeposited((merchant.data?.length ?? 0) > 0 || (sms.data?.length ?? 0) > 0)
  }, [profile?.id])

  useEffect(() => { void loadedDepositFlag() }, [loadedDepositFlag])

  const loadedRows = useCallback(async () => {
    const client = supabase
    if (!client) return
    const { data } = await client
      .from('cashouts')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(20)
    if (data) setRows(data as Row[])
  }, [])

  useEffect(() => {
    void loadedRows()
  }, [loadedRows])

  const setMax = () => setAmount(Math.max(0, balance))

  const submit = async () => {
    if (!supabase) return
    setError(null)
    setNotice(null)
    // The button is disabled in this state, but a disabled button is presentation:
    // if this ever runs anyway (a stale render, a keyboard shortcut), the rule must
    // still hold. The database enforces it too.
    if (deposited === false) return setError('Deposit first — withdrawals open after your first deposit.')
    if (amount < MIN_CASHOUT) return setError(`Minimum cashout is UGX ${money(MIN_CASHOUT)}.`)
    if (amount > balance) return setError('That is more than your balance.')
    if (tab === 'momo') {
      if (!validPhone(phone)) return setError('Enter a valid Ugandan mobile money number.')
      if (!rail) return setError('That number is not on MTN or Airtel.')
    } else {
      if (address.trim().length < 20) return setError('Enter a valid wallet address.')
    }

    setBusy(true)
    // The id of the hold this attempt created, if any. Needed in `catch`.
    let held: string | null = null
    try {
      // 1. move the money out of the spendable balance into a hold
      const { data, error: rpcErr } = await supabase.rpc('request_cashout', {
        p_kind: tab,
        p_amount_px: Math.round(amount),
        p_phone: tab === 'momo' ? phone.replace(/[^\d+]/g, '') : null,
        p_rail: tab === 'momo' ? rail : null,
        p_asset: tab === 'crypto' ? asset : null,
        p_address: tab === 'crypto' ? address.trim() : null,
      })
      if (rpcErr) throw new Error(rpcErr.message)
      held = String(data)

      // 2. move the money. Mobile money goes through our server route, which
      //    holds the ZENGAPAY token; crypto stays on the ProxiCash desk.
      let res: { message?: string; reference?: string }
      if (tab === 'momo') {
        res = await disburse({
          amount: Math.round(ugxAmount),
          currency: 'UGX',
          phone: phone.trim(),
          description: `FloatBet payout ${String(data).slice(0, 8)}`,
          cashoutId: String(data),
        })
        setReference(res.reference ?? null)
      } else {
        res = { message: 'Crypto payout recorded. Send the exact amount to be contacted by the ProxiCash desk.' }
      }

      // 3. remember the phone for next time
      if (tab === 'momo' && !profile?.phone) void updateProfile({ phone })
      await refreshWallet()
      await loadedRows()
      sfx.win()
      setNotice(res.message || 'Payout submitted.')
    } catch (e) {
      // The hold was taken before the provider was asked. If the provider then
      // refused, that money is sitting in a `requested` cashout that no payout
      // will ever arrive for — the player's balance is short and there is
      // nothing on screen to explain it. Put it back and say so.
      //
      // This is exactly what an un-whitelisted IP produces: request_cashout
      // succeeds, the transfer 403s, and the balance drops by the amount with
      // no payout. Refunding keeps a configuration fault from costing a player
      // money. A cashout the provider *accepted* is untouched — that one is
      // `pending_provider` and settles normally.
      let refunded = false
      if (held) {
        const { error: cancelErr } = await supabase.rpc('cancel_cashout', { p_cashout: held })
        refunded = !cancelErr
        if (cancelErr) console.error('could not release cashout hold', cancelErr.message)
      }
      const reason = (e as Error).message
      setError(
        refunded
          ? `${reason} Nothing was paid out and your balance has been restored.`
          : reason,
      )
      await refreshWallet()
      await loadedRows()
    } finally {
      setBusy(false)
    }
  }

  // Only the 25+ confirmation is a gate now. The account-age wait and the phone
  // verification were removed at the owner's request, so telling a player to
  // verify their phone here would send them to a screen that no longer unblocks
  // anything.
  const gated = !profile?.age_confirmed

  return (
    <div className="mx-auto w-full max-w-[900px] px-3 pb-24 pt-4 sm:px-5">
      <div className="mb-3 flex items-center gap-2.5">
        <button type="button" onClick={onBack} className="grid h-9 w-9 place-items-center rounded-xl border border-white/[0.07] bg-white/[0.03] text-slate-300 hover:bg-white/10">
          <IconChevronLeft size={17} />
        </button>
        <div>
          <h1 className="text-[17px] font-bold text-white">Cash out</h1>
          <p className="text-[10.5px] text-slate-500">Balance is in UGX and pays out to mobile money or crypto</p>
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-[1fr_340px]">
        <div className="panel p-3.5">
          {/* balance */}
          <div className="mb-3 rounded-xl border border-neon-lime/25 bg-neon-lime/[0.07] px-3 py-2.5">
            <p className="text-[9.5px] font-bold uppercase tracking-[.16em] text-slate-500">Available to cash out</p>
            <p className="num text-[22px] font-black leading-tight text-white">UGX {money(balance)}</p>
            <p className="text-[11px] text-neon-lime">Paid out to your mobile money wallet.</p>
          </div>

          {/*
            Deliberately red, not amber, and above the amount box: this is not a
            caution, it is a refusal. The button below is also disabled, so the
            notice explains a decision rather than standing in for one.
          */}
          {deposited === false && (
            <div className="mb-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-[11.5px] text-rose-200">
              <p className="font-bold">Deposit before you can withdraw.</p>
              <p className="mt-0.5 text-rose-200/80">
                Money can only be cashed out once you have deposited at least once. Head to Deposit,
                pay the merchant number, and quote your phone number.
              </p>
            </div>
          )}

          {gated && (
            <div className="mb-3 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2.5 text-[11.5px] text-amber-200">
              Confirm you are 25 or older before cashing out.
            </div>
          )}

          {/* rails */}
          <div className="mb-3 grid grid-cols-2 gap-1.5">
            {(['momo', 'crypto'] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => { setTab(k); setError(null); sfx.click() }}
                className={`rounded-xl border px-3 py-2.5 text-left transition ${
                  tab === k ? 'border-neon-lime bg-neon-lime/10' : 'border-white/10 bg-white/[0.02] hover:border-white/20'
                }`}
              >
                <p className={`text-[12.5px] font-bold ${tab === k ? 'text-neon-lime' : 'text-white'}`}>
                  {k === 'momo' ? 'Mobile money' : 'Crypto'}
                </p>
                <p className="text-[10px] text-slate-500">
                  {k === 'momo' ? 'MTN MoMo / Airtel Money' : 'USDT, USDC or BTC'}
                </p>
              </button>
            ))}
          </div>

          {/* amount */}
          <label className="label" htmlFor="amt">Amount</label>
          <div className="mb-1 flex items-stretch gap-1.5">
            <input
              id="amt"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(Math.max(0, Math.round(Number(e.target.value.replace(/[^0-9]/g, '')) || 0)))}
              className="field num flex-1 !text-[16px] font-bold"
            />
            <button type="button" onClick={setMax} className="btn-ghost shrink-0 !px-3 !text-[11px]">Max</button>
          </div>
          <div className="mb-3 flex items-center justify-between text-[10.5px]">
            <span className="text-slate-500">You receive</span>
            <span className="num font-bold text-white">{money(ugxAmount)} UGX</span>
          </div>

          {tab === 'momo' ? (
            <>
              <label className="label" htmlFor="tel">Mobile money number</label>
              <input
                id="tel"
                inputMode="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="07XX XXX XXX"
                className="field mb-1"
              />
              <p className="mb-3 text-[10px] text-slate-500">
                {rail ? `Detected ${rail} Uganda` : 'Must be an MTN (077/078/076/039) or Airtel (070/075/074) number.'}
              </p>
            </>
          ) : (
            <>
              <label className="label">Receive asset</label>
              <div className="mb-2 flex gap-1">
                {CRYPTO.map((a) => (
                  <button
                    key={a}
                    type="button"
                    onClick={() => setAsset(a)}
                    className={`num flex-1 rounded-lg border px-2 py-1.5 text-[11.5px] font-bold transition ${
                      asset === a ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-white/10 bg-white/[0.02] text-slate-400'
                    }`}
                  >
                    {a}
                  </button>
                ))}
              </div>
              <label className="label" htmlFor="addr">Your {asset} wallet address</label>
              <input
                id="addr"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder={`${asset} address`}
                className="field mb-3 num !text-[12px]"
              />
            </>
          )}

          {error && (
            <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-200">{error}</div>
          )}
          {poll.state === 'pending' && (
            <div className="mb-2 rounded-lg border border-neon-cyan/30 bg-neon-cyan/10 px-2.5 py-2 text-[11.5px] text-neon-cyan">
              Check your phone and approve the prompt
            </div>
          )}
          {poll.state === 'completed' && (
            <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11.5px] text-emerald-200">
              <IconCheck size={12} /> Payout sent
            </div>
          )}
          {poll.state === 'failed' && (
            <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-200">
              Payout failed — the amount has been returned to your balance.
            </div>
          )}
          {notice && (
            <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11.5px] text-emerald-200">
              <IconCheck size={12} /> {notice}
            </div>
          )}

          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || gated || deposited === false || amount < MIN_CASHOUT || amount > balance}
            className="btn-primary w-full !py-3 !text-[13px]"
          >
            {busy ? 'Submitting…' : `Cash out ${money(ugxAmount)} UGX`}
          </button>

          <p className="mt-2 flex items-start gap-1.5 text-[9.5px] leading-relaxed text-slate-600">
            <IconShield size={11} className="mt-0.5 shrink-0 text-emerald-500" />
            Payouts are checked before release. A rejected payout returns the amount to your balance.
            Minimum UGX {money(MIN_CASHOUT)}.
          </p>
        </div>

        {/* history */}
        <div className="panel p-3.5">
          <h3 className="mb-2 text-[11px] font-bold uppercase tracking-[.14em] text-slate-400">Your cashouts</h3>
          {rows.length === 0 ? (
            <p className="py-6 text-center text-[11.5px] text-slate-600">No cashouts yet.</p>
          ) : (
            <div className="space-y-1.5">
              {rows.map((r) => (
                <div key={r.id} className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-bold text-white">
                      {money(r.ugx)} UGX
                    </span>
                    <span className={`text-[10px] font-bold uppercase ${STATUS_TONE[r.status] ?? 'text-slate-400'}`}>
                      {r.status.replace('_', ' ')}
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-500">
                    {r.kind === 'momo' ? `${r.phone ?? ''}` : `${r.asset} payout`} · UGX {money(r.amount_px)} ·{' '}
                    {new Date(r.created_at).toLocaleDateString()}
                  </p>
                  {r.failure_reason && <p className="text-[9.5px] text-rose-300">{r.failure_reason}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
