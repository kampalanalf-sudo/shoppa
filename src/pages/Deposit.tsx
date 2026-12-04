import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'
import {
  cancelDepositRequest, cancelMerchantDeposit, createDepositRequest, createMerchantDeposit,
  currentDepositRequest, giftLink, merchantDepositStatus, merchantPayDetails, myMerchantDeposit,
  myPayReference,
  type DepositRequest, type MerchantDeposit, type MerchantDetails, type PayReference,
} from '../lib/deposits'
import { money, timeAgo } from '../lib/format'
import { sfx } from '../lib/sound'
import { MIN_BET } from '../lib/currency'
import { IconBolt, IconCheck, IconChevronLeft, IconCopy, IconShield } from '../components/Icons'
import { PermissionsCard } from '../components/Permissions'
import { DGatewayTopUp } from '../components/DGatewayTopUp'
import { StoreClaim } from '../components/StoreClaim'

/*
 * Deposit.
 *
 * WHY THE PHONE PROMPT IS BACK
 *
 * This page used to charge the player's mobile-money number through the gateway,
 * until that gateway began refusing this server's address. A merchant code
 * replaced it: money into the MTN account, balance released when a person reads
 * the statement.
 *
 * DGateway removes the reason for that fallback. It is reached from the edge
 * function rather than from a fixed IP, it covers MTN, Airtel, M-Pesa and cards,
 * and it calls us back when the money lands — so the fast rail works again and
 * the balance moves on its own. The merchant code stays, below it, for anyone the
 * prompt rail does not reach.
 *
 * That is a different kind of guarantee, and the page says so rather than
 * pretending otherwise:
 *
 *   GATEWAY      the network calls us back, so the balance moves on its own.
 *   MERCHANT CODE the network calls nobody. A payment is a line on a statement,
 *                 and someone has to read it.
 *
 * The dangerous thing to build here would be a page that credits on the player's
 * word. That is a money printer: type a code, say you paid, play for free. So the
 * credit is not reachable from this file at all — `mark_merchant_deposit_paid` is
 * `service_role` only, and the console calls it after an admin has read the
 * statement. All this screen can do is make the payment easy to match: one
 * reference per payment, printed large, quoteable over the phone, and the exact
 * amount the player said they would send.
 */

const PRESETS = [5000, 10000, 25000, 50000, 100000]
/** Fallbacks only — the live numbers come from `gaming_settings`. */
const FALLBACK_MIN = 1000
const FALLBACK_MAX = 5_000_000

/** Ugandan mobile-money shape: 07XXXXXXXX, 2567XXXXXXXX or +2567XXXXXXXX. */
const normalise = (raw: string) => {
  const digits = raw.replace(/[^0-9]/g, '')
  if (digits.startsWith('256')) return digits
  if (digits.startsWith('0')) return `256${digits.slice(1)}`
  if (digits.length === 9) return `256${digits}`
  return digits
}
const validNumber = (raw: string) => {
  const d = normalise(raw)
  return /^256(7[0-9]|3[0-9])\d{7}$/.test(d)
}

export function Deposit({ onBack, onOpenFloat }: { onBack: () => void; onOpenFloat: () => void }) {
  const { profile, wallet, refreshWallet, updateProfile, user } = useAuth()

  // Instant is the default: it is the only rail where the balance moves without
  // someone reading a bank statement. The merchant code is the fallback.
  const [open, setOpen] = useState<'instant' | 'store' | 'deposit' | 'float-me'>('instant')
  const [ugx, setUgx] = useState(10000)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<'code' | 'link' | 'merchant' | 'ref' | 'phone' | null>(null)
  // The number the player pays FROM, which is what we match the payment on.
  const [payRef, setPayRef] = useState<PayReference | null>(null)

  // The phone is no longer charged, but the operator matches a statement line
  // faster when the account has one on file. Asked for once, then locked.
  const storedPhone = profile?.phone ?? ''
  const [enteringPhone, setEnteringPhone] = useState(false)
  const [phoneDraft, setPhoneDraft] = useState('')
  const [savingPhone, setSavingPhone] = useState(false)

  // merchant-code state
  const [details, setDetails] = useState<MerchantDetails | null>(null)
  const [deposit, setDeposit] = useState<MerchantDeposit | null>(null)
  const [credited, setCredited] = useState<MerchantDeposit | null>(null)

  // "Float Me" state
  const [request, setRequest] = useState<DepositRequest | null>(null)
  const [requestBusy, setRequestBusy] = useState(false)
  const [requestError, setRequestError] = useState<string | null>(null)

  const balance = wallet?.balance_px ?? 0
  const ownOk = validNumber(storedPhone)

  const min = details?.min_ugx ?? FALLBACK_MIN
  const max = details?.max_ugx ?? FALLBACK_MAX

  // Where to pay, and whether there is already a reference from before the refresh.
  useEffect(() => {
    let live = true
    void (async () => {
      const [d, mine, ref] = await Promise.all([
        merchantPayDetails(), myMerchantDeposit(), myPayReference(),
      ])
      setPayRef(ref)
      if (!live) return
      if (d) setDetails(d)
      if (mine) {
        setDeposit(mine)
        setUgx(mine.amount_ugx)
      }
    })()
    return () => { live = false }
  }, [])

  const loadRequest = useCallback(async () => {
    try {
      setRequest(await currentDepositRequest())
    } catch {
      /* the panel works without it */
    }
  }, [])
  useEffect(() => { void loadRequest() }, [loadRequest])

  // The reference turning credited is what the player is waiting for. Nothing is
  // assumed: the balance is refreshed only when the server says the row is paid.
  const pollRef = useRef<string | null>(null)
  useEffect(() => {
    const code = deposit?.code
    if (!code || deposit?.status !== 'awaiting_payment') {
      pollRef.current = null
      return
    }
    pollRef.current = code
    const t = window.setInterval(() => {
      void (async () => {
        if (pollRef.current !== code) return
        const row = await merchantDepositStatus(code)
        if (!row || pollRef.current !== code) return
        if (row.status === 'credited') {
          pollRef.current = null
          setCredited(row)
          setDeposit(null)
          sfx.bigwin()
          void refreshWallet()
        }
      })()
    }, 10_000)
    return () => window.clearInterval(t)
  }, [deposit?.code, deposit?.status, refreshWallet])

  // The Float Me request turning paid, same rule.
  useEffect(() => {
    if (!request || request.status !== 'pending') return
    const t = window.setInterval(() => {
      void (async () => {
        if (!supabase || !user) return
        const { data } = await supabase
          .from('deposit_requests')
          .select('*')
          .eq('code', request.code)
          .maybeSingle()
        const row = data as DepositRequest | null
        if (row && row.status !== 'pending') {
          setRequest(row)
          if (row.status === 'paid') {
            sfx.bigwin()
            void refreshWallet()
          }
        }
      })()
    }, 8000)
    return () => window.clearInterval(t)
  }, [request, refreshWallet, user])

  const savePhone = async () => {
    if (!validNumber(phoneDraft)) {
      setError('Enter a Ugandan mobile money number, for example 0758 443 666.')
      return
    }
    setSavingPhone(true)
    setError(null)
    try {
      await updateProfile({ phone: normalise(phoneDraft) })
      setEnteringPhone(false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSavingPhone(false)
    }
  }

  const getReference = async () => {
    setError(null)
    if (ugx < min) { setError(`The smallest merchant deposit is UGX ${money(min)}.`); return }
    if (ugx > max) { setError(`The largest merchant deposit is UGX ${money(max)}.`); return }

    setBusy(true)
    try {
      const created = await createMerchantDeposit(ugx)
      setDeposit(created)
      setCredited(null)
      sfx.click()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const cancelMine = async () => {
    if (!deposit) return
    setBusy(true)
    setError(null)
    try {
      await cancelMerchantDeposit(deposit.code)
      pollRef.current = null
      setDeposit(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const askForFloatMe = async () => {
    setRequestError(null)
    if (ugx < min) { setRequestError(`The minimum is UGX ${money(min)}.`); return }
    setRequestBusy(true)
    try {
      const created = await createDepositRequest(ugx)
      setRequest(created)
      sfx.win()
    } catch (e) {
      setRequestError((e as Error).message)
    } finally {
      setRequestBusy(false)
    }
  }

  const cancelRequest = async () => {
    if (!request) return
    setRequestBusy(true)
    try {
      await cancelDepositRequest(request.code)
      setRequest(null)
    } catch (e) {
      setRequestError((e as Error).message)
    } finally {
      setRequestBusy(false)
    }
  }

  const copyText = async (text: string, what: NonNullable<typeof copied>) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(what)
      window.setTimeout(() => setCopied(null), 1600)
    } catch {
      setError('Copy did not work — select the number and copy it by hand.')
    }
  }

  const copy = async (what: 'code' | 'link') => {
    if (!request) return
    await copyText(what === 'code' ? request.code : giftLink(request.code), what)
  }

  const expiry = useMemo(() => {
    if (!request) return ''
    const ms = new Date(request.expires_at).getTime() - Date.now()
    if (ms <= 0) return 'expired'
    const h = Math.floor(ms / 3_600_000)
    return h >= 1 ? `${h}h left` : `${Math.max(1, Math.floor(ms / 60_000))}m left`
  }, [request])

  const depositExpiry = useMemo(() => {
    if (!deposit) return ''
    const ms = new Date(deposit.expires_at).getTime() - Date.now()
    if (ms <= 0) return 'expired'
    const h = Math.floor(ms / 3_600_000)
    return h >= 1 ? `${h}h left` : `${Math.max(1, Math.floor(ms / 60_000))}m left`
  }, [deposit])

  /*
   * No fallback code.
   *
   * A hardcoded 19183723 in the bundle would be a number the operator cannot
   * retire: change it in `gaming_settings` and every player whose details call
   * failed would be told to pay into an account nobody is watching. If the
   * details did not load, the honest answer is that we do not know where to send
   * money yet — not a guess at a bank account.
   */
  /*
   * The store link, from `gaming_settings.deposit_link_url`.
   *
   * Deliberately NOT a hardcoded default. The same reasoning as the merchant code
   * above: a link baked into the bundle is one the operator cannot retire, and every
   * player whose settings call failed would be sent to a page nobody is watching.
   * If it is not configured, the tab says so.
   */
  const storeLink = details?.deposit_link_url || ''

  const code = details?.code || ''
  const network = details?.network || 'MTN'
  const payReady = details !== null && details.enabled && code !== ''

  return (
    <div className="mx-auto w-full max-w-[520px] px-3 py-4">
      <button type="button" onClick={onBack} className="mb-3 flex items-center gap-1.5 text-[12px] font-semibold text-slate-400 hover:text-white">
        <IconChevronLeft size={15} /> Back
      </button>

      <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-ink-850">
        <div className="border-b border-white/[0.07] bg-gradient-to-br from-neon-lime/[0.10] via-transparent to-transparent px-4 py-3.5">
          <h1 className="text-[17px] font-black text-white">Deposit</h1>
          <p className="mt-0.5 text-[11.5px] text-slate-400">
            Balance <span className="num font-bold text-white">UGX {money(balance)}</span> · credited once the payment is matched
          </p>
        </div>

        <div className="flex gap-1 border-b border-white/[0.07] p-1.5">
          {([
            ['instant', 'Instant'],
            ['store', 'Card / link'],
            ['deposit', `Pay ${network} code`],
            ['float-me', 'Float Me'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => { setOpen(id); sfx.click() }}
              className={`flex-1 rounded-lg py-2 text-[12.5px] font-bold transition ${
                open === id ? 'bg-white/[0.09] text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="space-y-3 p-4">
          {/*
            The instant rail: prompt on the phone or a card, credited by webhook.
            Deliberately first in the tab strip, because it is the only one where
            the balance moves without a person reading a statement.
          */}
          {open === 'instant' && (
            <DGatewayTopUp onDone={() => { void refreshWallet() }} />
          )}

          {/*
            The store link: pay on DGateway's hosted page (card, or a phone that the
            prompt rail cannot reach), come back, paste the reference. It lives on
            its own tab rather than inside the instant rail because the money does
            NOT move on its own — the player has to come back and claim it, and
            hiding that inside "Instant" would be a lie the first time a payment sat
            unclaimed.
          */}
          {open === 'store' && (
            storeLink ? (
              <StoreClaim
                link={storeLink}
                onCredited={() => { void refreshWallet() }}
              />
            ) : (
              <p className="rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2.5 text-[11px] leading-relaxed text-slate-400">
                No payment link is configured yet. Use Instant above, or ask support for
                the payment page.
              </p>
            )
          )}

          {open !== 'instant' && open !== 'store' && (
          <>
          {/* ---------------------------------------------------- amount --- */}
          {!(open === 'deposit' && deposit) && (
            <div>
              <p className="label">Amount (UGX)</p>
              <div className="mb-1.5 grid grid-cols-5 gap-1">
                {PRESETS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setUgx(p)}
                    className={`num rounded-lg border py-1.5 text-[10.5px] font-bold transition ${
                      ugx === p ? 'border-neon-lime bg-neon-lime/15 text-neon-lime' : 'border-white/10 bg-white/[0.02] text-slate-400'
                    }`}
                  >
                    {money(p)}
                  </button>
                ))}
              </div>
              <input
                inputMode="decimal"
                value={ugx}
                onChange={(e) => setUgx(Math.max(0, Math.round(Number(e.target.value.replace(/[^0-9]/g, '')) || 0)))}
                className="field num !text-[16px] font-bold"
                aria-label="Deposit amount in UGX"
              />
            </div>
          )}

          {/* ------------------------------------------------ the number --- */}
          {enteringPhone || !ownOk ? (
            <div>
              <p className="label">
                <span>Your mobile money number</span>
                <span className="normal-case tracking-normal text-slate-500">optional · helps us match your payment faster</span>
              </p>
              <div className="flex gap-2">
                <input
                  value={phoneDraft}
                  onChange={(e) => setPhoneDraft(e.target.value)}
                  placeholder="0758 443 666"
                  inputMode="tel"
                  className="field"
                  aria-label="Your mobile money number"
                />
                <button type="button" onClick={() => void savePhone()} disabled={savingPhone} className="btn-dark shrink-0 !px-3">
                  {savingPhone ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between rounded-lg border border-white/[0.09] bg-white/[0.03] px-3 py-2">
              <span className="text-[10.5px] text-slate-500">Number on file</span>
              <span className="num text-[12px] font-bold text-slate-300">
                {storedPhone.startsWith('256') ? `0${storedPhone.slice(3)}` : storedPhone}
              </span>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-200">
              {error}
            </div>
          )}

          {/* ------------------------------------------ merchant code --- */}
          {open === 'deposit' && (
            <>
              {credited ? (
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.08] px-3 py-3 text-center">
                  {/*
                    The credited figure is the server's, never the requested one:
                    an operator credits what the statement shows, and telling the
                    player their own number back would hide a shortfall.
                  */}
                  <p className="flex items-center justify-center gap-1.5 text-[13px] font-bold text-emerald-300">
                    <IconCheck size={14} /> Payment matched —{' '}
                    {money(Math.round((credited.credited_px ?? credited.amount_ugx * 10) / 10))} credited
                  </p>
                  <p className="mt-1 text-[11px] text-slate-400">
                    UGX{' · '}reference {credited.code}. Your balance has been updated.
                  </p>
                  <button
                    type="button"
                    onClick={() => { setCredited(null); setUgx(10000) }}
                    className="btn-ghost mt-2.5 w-full !py-2 !text-[12px]"
                  >
                    Deposit again
                  </button>
                </div>
              ) : deposit ? (
                <>
                  {/*
                    The reference is the whole product. It is printed larger than
                    anything else on the page because the player is going to read
                    it into a phone keypad, and a wrong character costs a day.
                  */}
                  <div className="rounded-xl border border-neon-lime/30 bg-neon-lime/[0.07] px-3 py-3 text-center">
                    <p className="text-[10px] font-bold uppercase tracking-[.18em] text-neon-lime/70">Payment reference</p>
                    <p className="num mt-1 text-[30px] font-black tracking-[.16em] text-white">{deposit.code}</p>
                    <p className="mt-1 text-[11px] text-slate-400">
                      Send <b className="text-white">UGX {money(deposit.amount_ugx)}</b> · {depositExpiry}
                    </p>
                  </div>

                  <div className="rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] pb-2">
                      <span className="text-[10.5px] text-slate-500">{network} merchant code</span>
                      <span className="num text-[15px] font-black tracking-wider text-white">{code}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] py-2">
                      <span className="text-[10.5px] text-slate-500">Account name</span>
                      <span className="text-[12px] font-bold text-white">{details?.account_name || 'FloatBet'}</span>
                    </div>
                    {/*
                      The number they pay FROM, because that is now what identifies
                      the payment. It is shown in local form — 0772… not 256772… —
                      because it is a number they will read out and compare against
                      the one on their own handset, and the two must look the same.
                    */}
                    <div className="flex items-center justify-between gap-2 pt-2">
                      <span className="text-[10.5px] text-slate-500">Your account number</span>
                      <span className="num text-[13px] font-black tracking-wide text-neon-lime">
                        {payRef?.local || payRef?.phone || storedPhone || 'set your number'}
                      </span>
                    </div>
                  </div>

                  <ol className="space-y-1.5 rounded-lg bg-black/25 px-3 py-2.5 text-[11px] leading-relaxed text-slate-300">
                    <li><span className="font-bold text-white">1.</span> Dial <span className="num font-bold">*165#</span> → Pay merchant.</li>
                    <li><span className="num font-bold text-white">2.</span> Enter merchant code <span className="num font-bold text-white">{code}</span>.</li>
                    <li><span className="num font-bold text-white">3.</span> Enter <span className="num font-bold text-white">UGX {money(deposit.amount_ugx)}</span>.</li>
                    <li>
                      <span className="font-bold text-white">4.</span> Approve it. The name on your
                      mobile-money account is what we match your payment on, so it must be your own.
                    </li>
                  </ol>

                  {/*
                    What actually ties a payment to this account.

                    It is NOT the number, which is what this screen used to claim. A
                    real MTN merchant confirmation carries the payer's NAME and no
                    number at all — verified against a live message. So the honest
                    instruction is: make your account name look like the name on the
                    SIM you will pay from. That is what the person matching payments
                    will see, and it is what makes the credit land without a wait.
                  */}
                  <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-2.5 py-2">
                    <IconShield size={12} className="mt-0.5 shrink-0 text-amber-400" />
                    <p className="text-[10.5px] leading-relaxed text-amber-100/90">
                      <b>Your name on this account must match your mobile-money name.</b>{' '}
                      MTN&apos;s confirmation tells us the name registered on the SIM that paid, not the
                      number. If your account name is different, the payment still reaches us but a
                      person has to match it — usually within the hour.
                      {profile?.display_name
                        ? ` We have you as “${profile.display_name}”.`
                        : ' Set your name in your account settings before you pay.'}
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button type="button" onClick={() => void copyText(deposit.code, 'ref')} className="btn-dark flex items-center justify-center gap-1.5 !py-2.5 !text-[12px]">
                      <IconCopy size={13} /> {copied === 'ref' ? 'Copied' : 'Copy reference'}
                    </button>
                    <button type="button" onClick={() => void copyText(code, 'merchant')} className="btn-dark flex items-center justify-center gap-1.5 !py-2.5 !text-[12px]">
                      <IconCopy size={13} /> {copied === 'merchant' ? 'Copied' : 'Copy code'}
                    </button>
                  </div>

                  <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/[0.07] px-2.5 py-2">
                    <IconShield size={12} className="mt-0.5 shrink-0 text-amber-400" />
                    <p className="text-[10.5px] leading-relaxed text-amber-100/90">
                      Your balance is credited when we match your payment on the {network} statement —
                      not automatically. It is usually within minutes during the day. If you sent money
                      <b> without</b> the reference, tell support your reference code and the amount.
                    </p>
                  </div>

                  <p className="text-center text-[10.5px] text-slate-500">
                    Waiting for the payment… this page updates on its own.
                  </p>

                  <button
                    type="button"
                    onClick={() => void cancelMine()}
                    disabled={busy}
                    className="btn-ghost w-full !py-2 !text-[11.5px] disabled:opacity-50"
                  >
                    Cancel this reference
                  </button>
                </>
              ) : !details ? (
                <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-3 text-center">
                  <p className="text-[13px] font-bold text-white">Checking where to pay…</p>
                  <p className="mt-1 text-[11px] text-slate-500">
                    If this stays here, deposits are unavailable right now — nothing has been charged.
                  </p>
                </div>
              ) : !details.enabled ? (
                <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-3 text-center">
                  <p className="text-[13px] font-bold text-white">Deposits are paused</p>
                  <p className="mt-1 text-[11px] text-slate-500">
                    They are being switched back on shortly. Try again in a few minutes.
                  </p>
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10.5px] text-slate-500">{network} merchant code</span>
                      <span className="num text-[16px] font-black tracking-wider text-white">{code}</span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2">
                      <span className="text-[10.5px] text-slate-500">Account name</span>
                      <span className="text-[12px] font-bold text-white">{details?.account_name || 'FloatBet'}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void getReference()}
                    disabled={busy || !payReady}
                    className="btn-primary w-full !py-3 !text-[13px] disabled:opacity-60"
                  >
                    {busy ? 'Getting a reference…' : `Get a reference for UGX ${money(ugx)}`}
                  </button>
                  <p className="flex items-start gap-1.5 text-[9.5px] leading-relaxed text-slate-600">
                    <IconShield size={11} className="mt-0.5 shrink-0 text-emerald-500" />
                    You pay into the {network} merchant account above, then quote the reference we give
                    you. The reference is how your payment is found — without it, we are guessing.
                  </p>
                </>
              )}
            </>
          )}

          {/* -------------------------------------------------- Float Me --- */}
          {open === 'float-me' && (
            <>
              {!request ? (
                <>
                  <button
                    type="button"
                    onClick={() => void askForFloatMe()}
                    disabled={requestBusy}
                    className="btn-primary w-full !py-3 !text-[13px] disabled:opacity-60"
                  >
                    {requestBusy ? 'Creating…' : 'Float Me — ask someone to pay'}
                  </button>
                  <p className="text-[10.5px] leading-relaxed text-slate-500">
                    We give you a code for <b className="text-white">UGX {money(ugx)}</b>.
                    Send it to whoever is willing to pay. They enter <i>their</i> number and approve the
                    prompt; the money lands in <b className="text-white">your</b> balance, not theirs.
                    The code lasts 24 hours and works once.
                  </p>
                </>
              ) : request.status === 'paid' ? (
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.08] px-3 py-3 text-center">
                  <p className="flex items-center justify-center gap-1.5 text-[13px] font-bold text-emerald-300">
                    <IconCheck size={14} /> Paid — UGX {money(request.amount)} credited
                  </p>
                  <p className="mt-1 text-[11px] text-slate-400">Your balance has been updated.</p>
                  <button type="button" onClick={() => { setRequest(null); setOpen('deposit') }} className="btn-ghost mt-2.5 w-full !py-2 !text-[12px]">
                    Back to deposits
                  </button>
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-neon-lime/25 bg-neon-lime/[0.07] px-3 py-3 text-center">
                    <p className="text-[10px] font-bold uppercase tracking-[.18em] text-neon-lime/70">Deposit code</p>
                    <p className="num mt-1 text-[26px] font-black tracking-[.18em] text-white">{request.code}</p>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      UGX {money(request.amount)} · {expiry}
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button type="button" onClick={() => void copy('code')} className="btn-dark flex items-center justify-center gap-1.5 !py-2.5 !text-[12px]">
                      <IconCopy size={13} /> {copied === 'code' ? 'Copied' : 'Copy code'}
                    </button>
                    <button type="button" onClick={() => void copy('link')} className="btn-dark flex items-center justify-center gap-1.5 !py-2.5 !text-[12px]">
                      <IconBolt size={13} /> {copied === 'link' ? 'Copied' : 'Copy link'}
                    </button>
                  </div>
                  <p className="break-all rounded-lg bg-black/30 px-2 py-1.5 text-[9.5px] leading-relaxed text-slate-500">
                    {giftLink(request.code)}
                  </p>
                  <p className="text-[10.5px] leading-relaxed text-slate-500">
                    Anyone with this code can pay it once. We check every 8 seconds and credit you the
                    moment the network confirms — you do not need to do anything else.
                  </p>
                  <button type="button" onClick={() => void cancelRequest()} disabled={requestBusy} className="btn-ghost w-full !py-2 !text-[11.5px] disabled:opacity-50">
                    Cancel this request
                  </button>
                </>
              )}

              {requestError && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-200">
                  {requestError}
                </div>
              )}
            </>
          )}
          </>
          )}
        </div>

        {/* ------------------------------------------------- phone checks --- */}
        <div className="border-t border-white/[0.07] px-4 py-3">
          <PermissionsCard />
        </div>

        {/* ------------------------------------------------------- Float --- */}
        <div className="border-t border-white/[0.07] bg-white/[0.015] px-4 py-3.5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[13px] font-bold text-white">Need a float?</p>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-slate-500">
                Borrow up to your limit, straight into your balance. Repay in 3 instalments inside
                24 hours; after that it is 6% of what is left, every 24 hours.
              </p>
            </div>
            <button type="button" onClick={onOpenFloat} className="btn-primary shrink-0 !px-3 !py-2 !text-[12px]">
              Borrow
            </button>
          </div>
        </div>
      </div>

      <p className="mt-3 text-center text-[10px] text-slate-600">
        Minimum deposit UGX {money(min)} · Minimum bet UGX {money(MIN_BET)} · 25+ · Play responsibly.
      </p>
      {request?.created_at && (
        <p className="mt-1 text-center text-[9.5px] text-slate-700">
          Request created {timeAgo(new Date(request.created_at).getTime())}
        </p>
      )}
    </div>
  )
}
