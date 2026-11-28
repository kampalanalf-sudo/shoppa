import React, { useCallback, useEffect, useState } from 'react'
import { IconChevronLeft, IconShield } from '../components/Icons'
import { money } from '../lib/format'
import {
  playStatus,
  setPlayLimits,
  selfExclude,
  type PlayStatus,
} from '../lib/deposits'
import { sfx } from '../lib/sound'

/**
 * Responsible play — the controls the brochure promises.
 *
 * WHY THIS PAGE EXISTS
 *
 * The marketing has said "you can set a deposit limit, take a timeout or close
 * your account" since the first brochure. Until this page, none of that was
 * real: there was no table, no function and no trigger, only FAQ text. A safety
 * feature that exists in the copy and not in the product is worse than none,
 * because the player who needs it stops looking.
 *
 * THREE RULES THIS SCREEN FOLLOWS
 *
 *   1. It decides nothing. Every number shown comes from `play_status()`, and
 *      every action is a database function. A limit the client enforces is a
 *      limit that can be argued with.
 *   2. It tells the truth about timing before the player commits. Lowering a
 *      limit is instant; raising one waits 24 hours. That is stated next to the
 *      buttons, not discovered afterwards.
 *   3. Excluding is hard to do by accident and impossible to undo here. The
 *      player must confirm, and the permanent option says "permanent".
 *
 * The one thing it does NOT do is show a player their losses as a number to beat.
 * There is no "total wagered" badge on this page on purpose.
 */

const Block = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="panel mb-2 px-3.5 py-3">
    <h2 className="mb-1.5 text-[12.5px] font-bold text-white">{title}</h2>
    <div className="space-y-1.5 text-[11.5px] leading-relaxed text-slate-400">{children}</div>
  </section>
)

/** A limit is in shillings; the input takes thousands to keep it typeable. */
const preset = [5000, 10000, 20000, 50000, 100000, 200000]

export function Responsible({ onBack }: { onBack: () => void }) {
  const [status, setStatus] = useState<PlayStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [daily, setDaily] = useState('')
  const [weekly, setWeekly] = useState('')
  const [excludeDays, setExcludeDays] = useState<number | null | undefined>(undefined)

  const load = useCallback(async () => {
    try {
      setStatus(await playStatus())
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (which: 'daily' | 'weekly') => {
    const raw = which === 'daily' ? daily : weekly
    const value = Number(raw.replace(/[^0-9]/g, ''))
    if (!value) {
      setError('Enter an amount in shillings.')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await setPlayLimits(
        which === 'daily' ? value : null,
        which === 'weekly' ? value : null,
      )
      if (r.pending) {
        const when = r.takes_effect_at ? new Date(r.takes_effect_at) : null
        setNotice(
          `That is a raise, so it takes effect ${
            when ? when.toLocaleString() : 'in 24 hours'
          }. Your current limit stays until then — lowering one is instant, raising one is not.`,
        )
      } else {
        setNotice(`Your ${which} limit is now ${money(value)}. This applies immediately.`)
      }
      sfx.win()
      setDaily('')
      setWeekly('')
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const doExclude = async () => {
    if (excludeDays === undefined) return
    setBusy(true)
    setError(null)
    try {
      const r = await selfExclude(excludeDays, 'chosen in the app')
      setNotice(
        r.permanent
          ? 'You have closed play on this account permanently. If that was a mistake, contact support — but please let it stand if you meant it.'
          : `You are excluded until ${new Date(r.until as string).toLocaleString()}. Playing and borrowing are off; your balance is still yours and can be withdrawn.`,
      )
      setExcludeDays(undefined)
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const h = status?.headroom

  return (
    <div className="mx-auto w-full max-w-[640px] px-4 py-8">
      <div className="mb-3 flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="grid h-9 w-9 place-items-center rounded-xl border border-white/[0.07] bg-white/[0.03] text-slate-300 transition hover:bg-white/10"
        >
          <IconChevronLeft size={17} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-bold text-white">Responsible play</h1>
          <p className="text-[10.5px] text-slate-500">Your limits, your break, your call</p>
        </div>
      </div>

      {error && (
        <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="mb-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11.5px] text-emerald-200">
          {notice}
        </div>
      )}

      {loading ? (
        <div className="panel px-3.5 py-6 text-center text-[11.5px] text-slate-500">Loading…</div>
      ) : !status ? (
        <Block title="Could not load your settings">
          <p>Sign in again and reopen this page. Nothing has changed.</p>
        </Block>
      ) : (
        <>
          {status.excluded && (
            <div className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-200">
              You are currently taking a break. Playing and borrowing are off
              {status.age_ok ? '' : ''} — your balance is still yours and can be withdrawn.
            </div>
          )}

          <Block title="Deposit limits">
            <p>
              A cap on how much money can go <span className="font-semibold text-slate-200">in</span>{' '}
              — not on what you win. Set one and the app will refuse a top-up that would pass it,
              with the numbers in the message.
            </p>
            {h && (h.daily_limit !== null || h.weekly_limit !== null) ? (
              <ul className="mt-1 space-y-0.5">
                {h.daily_limit !== null && (
                  <li>
                    Today: <span className="font-semibold text-slate-200">{money(h.daily_used)}</span>{' '}
                    of {money(h.daily_limit)} used
                    {h.daily_left !== null && h.daily_left === 0 ? ' — at your limit' : ''}
                  </li>
                )}
                {h.weekly_limit !== null && (
                  <li>
                    This week:{' '}
                    <span className="font-semibold text-slate-200">{money(h.weekly_used)}</span> of{' '}
                    {money(h.weekly_limit)} used
                  </li>
                )}
                {status.limits?.daily_pending !== null &&
                  status.limits?.daily_pending !== undefined && (
                    <li className="text-amber-300/90">
                      A daily limit of {money(status.limits.daily_pending)} is pending and takes
                      effect 24 hours after it was requested.
                    </li>
                  )}
              </ul>
            ) : (
              <p className="text-slate-500">No limit set. You can add one below at any time.</p>
            )}

            <div className="mt-2 rounded-lg border border-white/10 bg-white/[0.02] p-2.5">
              <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[.16em] text-slate-500">
                Daily limit (UGX)
              </p>
              <div className="mb-1.5 flex flex-wrap gap-1.5">
                {preset.map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setDaily(String(v))}
                    className="rounded-md border border-white/10 bg-white/[0.03] px-2 py-1 text-[10.5px] text-slate-300 transition hover:bg-white/10"
                  >
                    {money(v)}
                  </button>
                ))}
              </div>
              <input
                value={daily}
                onChange={(e) => setDaily(e.target.value.replace(/[^0-9]/g, ''))}
                inputMode="numeric"
                placeholder="e.g. 20000"
                className="field mb-1.5"
              />
              <button
                type="button"
                disabled={busy || !daily}
                onClick={() => void save('daily')}
                className="btn-primary w-full !py-2 !text-[12px]"
              >
                Set daily limit
              </button>
              <p className="mt-1.5 text-[10.5px] leading-relaxed text-slate-500">
                Lowering takes effect immediately. Raising it takes 24 hours — that delay is the
                point, because the moment a limit matters is the moment you want it gone.
              </p>
            </div>

            <div className="mt-2 rounded-lg border border-white/10 bg-white/[0.02] p-2.5">
              <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[.16em] text-slate-500">
                Weekly limit (UGX)
              </p>
              <input
                value={weekly}
                onChange={(e) => setWeekly(e.target.value.replace(/[^0-9]/g, ''))}
                inputMode="numeric"
                placeholder="e.g. 100000"
                className="field mb-1.5"
              />
              <button
                type="button"
                disabled={busy || !weekly}
                onClick={() => void save('weekly')}
                className="btn-primary w-full !py-2 !text-[12px]"
              >
                Set weekly limit
              </button>
            </div>
          </Block>

          <Block title="Take a break">
            <p>
              This locks you out of playing <span className="font-semibold text-slate-200">and</span>{' '}
              of borrowing a float for the period you choose. It cannot be undone early from the
              app — that is deliberate. Your balance stays yours and can be withdrawn at any time.
            </p>
            <div className="mt-2 grid grid-cols-2 gap-1.5">
              {[
                { days: 1, label: '24 hours' },
                { days: 7, label: '7 days' },
                { days: 30, label: '30 days' },
                { days: null, label: 'Permanently' },
              ].map((o) => (
                <button
                  key={String(o.days)}
                  type="button"
                  onClick={() => setExcludeDays(o.days)}
                  className={`rounded-lg border px-2 py-2 text-[11.5px] font-semibold transition ${
                    excludeDays === o.days
                      ? 'border-[#c6f24e]/60 bg-[#c6f24e]/10 text-[#c6f24e]'
                      : 'border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/10'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
            {excludeDays !== undefined && (
              <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] p-2.5">
                <p className="text-[11px] leading-relaxed text-amber-100/90">
                  {excludeDays === null
                    ? 'This closes play on your account permanently. It cannot be reversed from the app. Only choose this if you mean it.'
                    : `You will not be able to play or borrow for ${excludeDays === 1 ? '24 hours' : `${excludeDays} days`}. You cannot undo this from the app.`}
                </p>
                <div className="mt-2 flex gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void doExclude()}
                    className="btn-primary flex-1 !py-2 !text-[12px]"
                  >
                    {excludeDays === null ? 'Close my account to play' : 'Start my break'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExcludeDays(undefined)}
                    className="rounded-lg border border-white/10 px-3 py-2 text-[12px] text-slate-300 transition hover:bg-white/10"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </Block>

          <Block title="If it stops being fun">
            <p>
              Talk to someone. The National Lotteries and Gaming Regulatory Board runs a free line
              on{' '}
              <a href="tel:0800285800" className="font-semibold text-slate-200 underline">
                0800 285 800
              </a>
              , and our own support chat is open every day — no judgement, no script.
            </p>
            <p className="text-slate-500">
              Two things worth knowing before you borrow: a float costs nothing for 24 hours and
              6% a day on what is still owed after that, and it is repaid out of your balance, not
              your next deposit.
            </p>
          </Block>

          <Block title="Why we can tell you this">
            <p>
              Your age is checked against the date of birth on your account, not a tick box. The
              legal age for casino and betting in Uganda is{' '}
              <span className="font-semibold text-slate-200">25</span> under the Lotteries and
              Gaming Act 2016. If your date of birth is missing, support can add it.
            </p>
          </Block>
        </>
      )}
    </div>
  )
}
