import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../lib/auth'
import { money } from '../lib/format'
import { sfx } from '../lib/sound'
import { collect } from '../lib/payments'
import { floatState, type FloatState } from '../lib/deposits'
import { IconBolt, IconCheck, IconChevronLeft, IconClock, IconClose, IconInfo, IconShield } from '../components/Icons'

/**
 * Pay for a float from a phone number.
 *
 * THE PROBLEM THIS SOLVES
 *
 * A float is credit. The player owes it back. So a player who cannot repay is a
 * player who should not borrow — and the eligibility ladder already encodes that:
 * `float_offer()` reads the deposit history before it will offer anything.
 *
 * But the ladder can only see deposits that have COMPLETED. A player who borrows
 * on the strength of old deposits and then repays with money that never arrived
 * has taken the float for free. The honest sequencing is therefore: pay first,
 * float second. This screen is that order.
 *
 * WHY IT ASKS FOR A NUMBER RATHER THAN USING THE SIGNED-IN ONE
 *
 * It is usually a different phone. A player topping up their own wallet uses the
 * number they signed up with; a player paying to unlock a float is often being
 * helped by a friend, a boda rider, a cousin. The prompt has to go to whoever is
 * actually going to enter the PIN, so the number is keyed in here and the prompt
 * is sent to exactly that number.
 *
 * WHAT THE PLAYER IS SHOWN WHILE WAITING
 *
 * A clock. The prompt lives on another phone, so this screen is the only place
 * the player can see that something is happening — and the difference between "it
 * is working, give it a moment" and "it silently died" is the difference between
 * patience and paying twice. The countdown is a real deadline: the gateway
 * expires an unanswered prompt, so we tell the player how long they have rather
 * than letting them stare at a spinner.
 *
 * AND WHEN IT FAILS
 *
 * Always shown. An insufficient balance is the common answer, and it comes back
 * as a reason on the status poll, not as silence. There is no path through this
 * screen where the player is left guessing.
 */

const PROMPT_SECONDS = 120

const normalise = (raw: string) => {
  const digits = raw.replace(/[^0-9]/g, '')
  if (digits.startsWith('256')) return digits
  if (digits.startsWith('0')) return `256${digits.slice(1)}`
  if (digits.length === 9) return `256${digits}`
  return digits
}
const pretty = (raw: string) => {
  const d = normalise(raw)
  if (!d.startsWith('256') || d.length !== 12) return raw
  return `0${d.slice(3, 6)} ${d.slice(6, 9)} ${d.slice(9)}`
}
const validNumber = (raw: string) => /^256(7[0-9]|3[0-9])\d{7}$/.test(normalise(raw))

/** MTN is 077/078/076/039; everything else 7x is Airtel. Shown, never enforced. */
const networkOf = (raw: string): 'MTN' | 'Airtel' | null => {
  const d = normalise(raw)
  if (!d.startsWith('256') || d.length !== 12) return null
  const mm = d.slice(3, 5)
  if (['77', '78', '76', '39'].includes(mm)) return 'MTN'
  if (['70', '75', '74', '20'].includes(mm)) return 'Airtel'
  return null
}

type Phase = 'form' | 'waiting' | 'success' | 'failed'

export function FloatPay({
  onBack,
  onDeposit,
}: {
  onBack: () => void
  /** The float screen, for a player who is now eligible and wants to borrow. */
  onDeposit: () => void
}) {
  const { refreshWallet, wallet } = useAuth()
  const [state, setState] = useState<FloatState | null>(null)
  const [loading, setLoading] = useState(true)

  const [amount, setAmount] = useState(0)
  const [phone, setPhone] = useState('')
  const [touched, setTouched] = useState(false)

  const [phase, setPhase] = useState<Phase>('form')
  const [error, setError] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [reference, setReference] = useState<string | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(PROMPT_SECONDS)
  const [checked, setChecked] = useState(false)

  const deadline = useRef<number>(0)
  const stopped = useRef(false)

  // ---------------------------------------------------------------- loading --
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const s = await floatState()
        if (!alive) return
        setState(s)
        // Prefill with the smallest useful step of what the ladder allows, and
        // never more than what would actually unlock a float.
        // `offer` only exists on the closed branch: an open float has no offer.
        const cap = !s.open && s.offer.eligible ? s.offer.limit : 0
        setAmount(cap > 0 ? Math.min(cap, Math.max(3000, Math.floor(cap / 3 / 100) * 100)) : 3000)
      } catch (e) {
        if (alive) setError((e as Error).message)
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  // ------------------------------------------------------------- the clock ---
  useEffect(() => {
    if (phase !== 'waiting') return
    const t = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000))
      setSecondsLeft(left)
    }, 250)
    return () => window.clearInterval(t)
  }, [phase])

  // ------------------------------------------------------------- polling ----
  /**
   * Ask the server what happened to the prompt.
   *
   * Deliberately NOT `usePaymentPoll`: that helper gives up after five minutes and
   * reports a timeout, which is right for a top-up the player can retry but wrong
   * here, because a float payment that lands after we stopped looking would credit
   * the wallet with nobody watching. This loop runs until the gateway gives a
   * terminal answer or the player leaves. It also backs off, because the server
   * memoises each reference for ten seconds and a tighter loop only burns quota.
   */
  const poll = useCallback(
    async (ref: string) => {
      let delay = 3000
      while (!stopped.current) {
        await new Promise((r) => window.setTimeout(r, delay))
        if (stopped.current) return
        delay = Math.min(delay + 1500, 12_000)
        try {
          const res = await fetch(`/api/status?reference=${encodeURIComponent(ref)}`, {
            headers: { Accept: 'application/json' },
          })
          if (!res.ok) continue
          const body = (await res.json()) as {
            status?: string
            failureReason?: string | null
            rawStatus?: string | null
          }
          const status = (body.status || '').toLowerCase()
          if (status === 'completed') {
            sfx.bigwin()
            setPhase('success')
            await refreshWallet()
            return
          }
          if (status === 'failed') {
            sfx.lose?.()
            // The gateway's own words when it has them — "insufficient balance",
            // "wrong PIN", "prompt timed out" — because a player who is told
            // "failed" learns nothing and tries the same thing again.
            setFailure(body.failureReason || body.rawStatus || null)
            setPhase('failed')
            return
          }
        } catch {
          /* a dropped request is not a failed payment; keep asking */
        }
      }
    },
    [refreshWallet],
  )

  useEffect(() => {
    return () => {
      stopped.current = true
    }
  }, [])

  // --------------------------------------------------------------- send it --
  const submit = async () => {
    setTouched(true)
    setError(null)
    if (!validNumber(phone)) {
      setError('Enter the MTN or Airtel number that will approve the prompt, e.g. 0758 443 666.')
      return
    }
    if (!Number.isFinite(amount) || amount < 500) {
      setError('The minimum is UGX 500.')
      return
    }

    setPhase('waiting')
    setSecondsLeft(PROMPT_SECONDS)
    deadline.current = Date.now() + PROMPT_SECONDS * 1000
    stopped.current = false

    try {
      const res = await collect({
        amount,
        currency: 'UGX',
        phone: normalise(phone),
        description: `FloatBet float unlock ${money(amount)} UGX`,
      })
      setReference(res.reference)
      sfx.click()
      void poll(res.reference)
    } catch (e) {
      // The gateway refused before any prompt was sent: a bad number, a limit,
      // an outage. Say so on the same screen rather than a toast that vanishes.
      setFailure((e as Error).message)
      setPhase('failed')
    }
  }

  const retry = () => {
    stopped.current = true
    setPhase('form')
    setFailure(null)
    setError(null)
    setReference(null)
    setChecked(false)
  }

  const balance = wallet?.balance_px ?? 0
  const nowEligible = Boolean(state && !state.open && state.offer.eligible)
  const floatOpen = Boolean(state?.open)
  const net = networkOf(phone)

  return (
    <div className="mx-auto w-full max-w-[520px] px-3 py-4">
      <button
        type="button"
        onClick={onBack}
        className="mb-3 flex items-center gap-1.5 text-[12px] font-semibold text-slate-400 hover:text-white"
      >
        <IconChevronLeft size={15} /> Back
      </button>

      <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-ink-850">
        <div className="border-b border-white/[0.07] bg-gradient-to-br from-neon-lime/[0.12] via-transparent to-transparent px-4 py-3.5">
          <h1 className="text-[17px] font-black text-white">Float Me</h1>
          <p className="mt-0.5 text-[11.5px] text-slate-400">
            Pay from a phone, then borrow from your balance
          </p>
        </div>

        <div className="space-y-3 p-4">
          {loading && <p className="py-6 text-center text-[12px] text-slate-500">Checking your limit…</p>}

          {!loading && phase === 'form' && floatOpen && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2.5">
              <p className="text-[12px] font-bold text-amber-200">You already have a float open</p>
              <p className="mt-1 text-[11px] leading-relaxed text-amber-200/80">
                Repay the one you have before borrowing again — one at a time. You can still pay
                in here; it just will not open a second float.
              </p>
            </div>
          )}

          {!loading && phase === 'form' && (
            <>
              {/* -------------------------------------------------- amount --- */}
              <div>
                <p className="label">How much to pay in (UGX)</p>
                <input
                  inputMode="numeric"
                  value={amount || ''}
                  onChange={(e) =>
                    setAmount(Math.round(Number(e.target.value.replace(/[^0-9]/g, '')) || 0))
                  }
                  className="field num !text-[18px] font-bold"
                  aria-label="Amount to pay in"
                  placeholder="3000"
                />
                <div className="mt-1.5 grid grid-cols-4 gap-1">
                  {[2000, 3000, 5000, 15000].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setAmount(v)}
                      className={`num rounded-lg border py-1.5 text-[10.5px] font-bold ${
                        amount === v
                          ? 'border-neon-lime bg-neon-lime/15 text-neon-lime'
                          : 'border-white/10 text-slate-400'
                      }`}
                    >
                      {money(v)}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-[10.5px] leading-relaxed text-slate-500">
                  Deposits of <b className="text-slate-300">UGX 50,000</b> and over unlock the
                  largest float. Balance now: <b className="text-slate-300">UGX {money(balance)}</b>.
                </p>
              </div>

              {/* --------------------------------------------------- phone --- */}
              <div>
                <p className="label">The number that will approve it</p>
                <div className="relative">
                  <input
                    inputMode="tel"
                    autoComplete="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    onBlur={() => setTouched(true)}
                    placeholder="0758 443 666"
                    aria-label="Mobile money number to send the prompt to"
                    className={`field num !text-[16px] font-bold ${
                      touched && !validNumber(phone) ? '!border-rose-400/60' : ''
                    }`}
                  />
                  {net && (
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider text-slate-400">
                      {net}
                    </span>
                  )}
                </div>
                {touched && !validNumber(phone) ? (
                  <p className="mt-1 text-[10.5px] text-rose-300">
                    That is not a Ugandan mobile money number. Use 07XX XXX XXX.
                  </p>
                ) : (
                  <p className="mt-1 text-[10.5px] leading-relaxed text-slate-500">
                    It does not have to be your own number — whoever holds this phone enters
                    their PIN and pays.
                  </p>
                )}
              </div>

              {error && (
                <p className="rounded-lg border border-rose-400/30 bg-rose-400/10 px-3 py-2 text-[11.5px] text-rose-200">
                  {error}
                </p>
              )}

              <button
                type="button"
                onClick={() => void submit()}
                className="btn-primary w-full !py-3 !text-[13px]"
              >
                <IconBolt size={14} /> Send the prompt to {phone ? pretty(phone) : 'this number'}
              </button>

              <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
                <ul className="space-y-1.5 text-[11px] leading-relaxed text-slate-400">
                  <li className="flex gap-1.5">
                    <IconShield size={12} className="mt-0.5 shrink-0 text-neon-lime" />
                    You will get a prompt on that phone. Enter your PIN and the money is paid in.
                  </li>
                  <li className="flex gap-1.5">
                    <IconInfo size={12} className="mt-0.5 shrink-0 text-neon-violet" />
                    Paying in becomes a deposit, so it is what raises your float limit.
                  </li>
                  <li className="flex gap-1.5">
                    <IconInfo size={12} className="mt-0.5 shrink-0 text-amber-400" />
                    Nothing is charged unless the PIN is entered. If the balance is too low the
                    prompt is declined and nothing moves.
                  </li>
                </ul>
              </div>
            </>
          )}

          {/* ------------------------------------------------------ waiting --- */}
          {phase === 'waiting' && (
            <div className="py-2 text-center">
              <p className="text-[12.5px] font-bold text-white">
                Prompt sent to {pretty(phone)}
              </p>
              <p className="mt-0.5 text-[11.5px] text-slate-400">
                Enter your PIN on that phone to pay UGX {money(amount)}.
              </p>

              <div className="relative mx-auto mt-4 h-[168px] w-[168px]">
                <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90">
                  <circle cx="60" cy="60" r="52" fill="none" stroke="rgba(255,255,255,.07)" strokeWidth="8" />
                  <circle
                    cx="60"
                    cy="60"
                    r="52"
                    fill="none"
                    stroke={secondsLeft > 20 ? '#c6f24e' : '#fbbf24'}
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeDasharray={2 * Math.PI * 52}
                    strokeDashoffset={2 * Math.PI * 52 * (1 - secondsLeft / PROMPT_SECONDS)}
                    style={{ transition: 'stroke-dashoffset .25s linear, stroke .3s' }}
                  />
                </svg>
                <div className="absolute inset-0 grid place-items-center">
                  <div>
                    <p className="num text-[34px] font-black leading-none text-white">{secondsLeft}</p>
                    <p className="mt-1 text-[9.5px] font-bold uppercase tracking-[0.16em] text-slate-500">
                      seconds left
                    </p>
                  </div>
                </div>
              </div>

              <p className="mt-3 flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
                <IconClock size={12} className="animate-pulse" /> Watching for the PIN…
              </p>

              {secondsLeft === 0 && (
                <p className="mt-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-[11.5px] text-amber-200">
                  The prompt has expired. If the PIN was not entered, nothing was charged — you can
                  send a new one.
                </p>
              )}

              {reference && (
                <p className="mt-2 text-[10px] text-slate-600">
                  Reference {reference}
                </p>
              )}

              <button type="button" onClick={retry} className="btn-ghost mt-3 w-full !py-2 !text-[12px]">
                {secondsLeft === 0 ? 'Send a new prompt' : 'Cancel and edit'}
              </button>
            </div>
          )}

          {/* ------------------------------------------------------ success --- */}
          {phase === 'success' && (
            <div className="py-3 text-center">
              <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-emerald-500/15">
                <IconCheck size={26} className="text-emerald-400" />
              </div>
              <p className="mt-2.5 text-[15px] font-black text-white">
                UGX {money(amount)} paid in
              </p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-slate-400">
                It has been added to your balance. Your float limit updates with it.
              </p>

              <div className="mt-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3 text-left">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Next</p>
                <p className="mt-1 text-[11.5px] leading-relaxed text-slate-400">
                  {floatOpen
                    ? 'This went to your balance. Your open float still needs repaying before you can borrow again.'
                    : nowEligible
                      ? 'You are eligible to borrow. The float lands in your gaming balance and is repaid in three instalments inside 24 hours.'
                      : 'Your limit rises with your deposits. Keep paying in and the float unlocks.'}
                </p>
              </div>

              <button type="button" onClick={onDeposit} className="btn-primary mt-3 w-full !py-3 !text-[13px]">
                Go to your float
              </button>
              <button type="button" onClick={onBack} className="btn-ghost mt-1.5 w-full !py-2 !text-[12px]">
                Back to games
              </button>
            </div>
          )}

          {/* ------------------------------------------------------- failed --- */}
          {phase === 'failed' && (
            <div className="py-2">
              <div className="text-center">
                <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-rose-500/15">
                  <IconClose size={24} className="text-rose-400" />
                </div>
                <p className="mt-2.5 text-[15px] font-black text-white">Payment not completed</p>
              </div>

              {/*
                * The reason, verbatim from the gateway when there is one. "Payment
                * failed" on its own tells a player nothing and invites them to try
                * the identical thing again; "insufficient balance" tells them to
                * top up the phone first.
                */}
              <div className="mt-3 rounded-xl border border-rose-400/25 bg-rose-400/[0.07] px-3 py-2.5">
                <p className="text-[11.5px] leading-relaxed text-rose-200">
                  {failure
                    ? failure
                    : secondsLeft === 0
                      ? 'The prompt expired before a PIN was entered.'
                      : 'The prompt was declined or cancelled.'}
                </p>
              </div>

              <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
                Nothing was charged. If the phone's mobile money balance was too low, top it up
                first and send the prompt again.
              </p>

              <button type="button" onClick={retry} className="btn-primary mt-3 w-full !py-3 !text-[13px]">
                Try again
              </button>
              <button type="button" onClick={onBack} className="btn-ghost mt-1.5 w-full !py-2 !text-[12px]">
                Back to games
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
