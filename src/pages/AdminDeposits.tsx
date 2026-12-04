import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '../lib/auth'
import { money } from '../lib/format'
import { api, describeApiError } from '../lib/api'
import { IconChevronLeft, IconShield, IconCheck, IconClose } from '../components/Icons'

type QueueRow = {
  code: string
  username: string
  amount_ugx: number
  created_at: string
  expires_at: string
  phone: string | null
}

type RecentRow = {
  code: string
  user_id: string
  /** what the player asked for, in shillings */
  amount_ugx: number
  /** what was actually credited, in the internal unit (10 per shilling) */
  credited_px: number
  mtn_reference: string | null
  credited_at: string | null
  status: 'credited' | 'reversed'
}

/**
 * Merchant-code deposits: the operator's queue.
 *
 * This page exists because a merchant payment has no callback. A player is told
 * to send UGX 20,000 into 19183723 and quote a code; the only record the payment
 * happened is a line on the MTN statement. Somebody has to read it, find the
 * code, and release the money.
 *
 * Three rules are visible in the layout rather than buried in prose:
 *
 *   1. TWO FIELDS ARE REQUIRED, and they are the two a person can get wrong: the
 *      player's reference (which account) and the statement's transaction id
 *      (which payment). The database refuses a credit without both, and refuses
 *      a statement id that has already paid someone else.
 *   2. THE AMOUNT IS EDITABLE, defaulting to what the player said. People top up
 *      odd amounts; refusing that would strand real money, and using the
 *      requested figure would credit a number nobody sent. The difference is
 *      recorded.
 *   3. A MISTAKE IS REVERSED, NOT DELETED. The reversal asks for a reason and
 *      appears beside the credit forever.
 */
export function AdminDeposits({ onHome }: { onHome: () => void }) {
  const { profile, ready } = useAuth()

  const [rows, setRows] = useState<QueueRow[]>([])
  const [recent, setRecent] = useState<RecentRow[]>([])
  const [tab, setTab] = useState<'waiting' | 'done'>('waiting')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // the row being credited, and what the admin types into it
  const [openCode, setOpenCode] = useState<string | null>(null)
  const [ref, setRef] = useState('')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')

  // the row being reversed
  const [reversing, setReversing] = useState<string | null>(null)
  const [reverseReason, setReverseReason] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const body = await api<{ rows?: QueueRow[]; recent?: RecentRow[] }>('/api/admin/deposits', {
        params: { limit: '100' },
      })
      setRows(body.rows ?? [])
      setRecent(body.recent ?? [])
    } catch (e) {
      setRows([])
      setRecent([])
      setError(describeApiError(e, 'Could not load the deposit queue.'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (ready) void load()
  }, [ready, load])

  const open = (row: QueueRow) => {
    setOpenCode(row.code)
    setRef('')
    setAmount(String(row.amount_ugx))
    setReason('')
    setNote(null)
  }

  const credit = async (row: QueueRow) => {
    const ugx = Math.trunc(Number(amount))
    if (!ref.trim()) { setNote('Type the transaction reference from the MTN statement.'); return }
    if (!Number.isFinite(ugx) || ugx <= 0) { setNote('Enter the amount that was actually sent.'); return }

    setBusy(true)
    setNote(null)
    try {
      const body = await api<{ deposit?: { credited_px: number; balance: number; mismatch_ugx: number } }>(
        '/api/admin/actions',
        {
          method: 'POST',
          body: {
            action: 'credit_deposit',
            depositCode: row.code,
            reference: ref.trim(),
            amountUgx: ugx,
            reason: reason.trim() || undefined,
          },
        },
      )
      const d = body.deposit
      const mismatch = d?.mismatch_ugx ?? 0
      // Everything the operator reads is in shillings: a statement is in
      // shillings, the player spoke in shillings, and a second unit in the middle
      // is one more thing to divide by ten at the wrong moment.
      setNote(
        `Credited ${row.username} UGX ${money(ugx)}.` +
          (mismatch !== 0 ? ` They asked for UGX ${money(row.amount_ugx)}; the difference is recorded.` : '') +
          ` Balance now UGX ${money(Math.round((d?.balance ?? 0) / 10))}.`,
      )
      setOpenCode(null)
      await load()
    } catch (e) {
      setNote(describeApiError(e, 'That credit did not go through.'))
    } finally {
      setBusy(false)
    }
  }

  const reverse = async (row: RecentRow) => {
    if (reverseReason.trim().length < 8) {
      setNote('A reversal needs a reason of at least 8 characters — it is the record.')
      return
    }
    setBusy(true)
    setNote(null)
    try {
      const body = await api<{ deposit?: { recovered_px: number; shortfall_px: number; balance: number } }>(
        '/api/admin/actions',
        { method: 'POST', body: { action: 'reverse_deposit', depositCode: row.code, reason: reverseReason.trim() } },
      )
      const d = body.deposit
      setNote(
        `Reversed ${row.code} — recovered UGX ${money(Math.round((d?.recovered_px ?? 0) / 10))}.` +
          ((d?.shortfall_px ?? 0) > 0
            ? ` UGX ${money(Math.round((d?.shortfall_px ?? 0) / 10))} had already been played and is recorded as a shortfall.`
            : ''),
      )
      setReversing(null)
      setReverseReason('')
      await load()
    } catch (e) {
      setNote(describeApiError(e, 'That reversal did not go through.'))
    } finally {
      setBusy(false)
    }
  }

  const waitingUgx = useMemo(() => rows.reduce((n, r) => n + Number(r.amount_ugx), 0), [rows])

  // Cosmetic gate only: requireAdmin() on the edge function is the real one.
  if (ready && profile && !profile.is_admin) {
    return (
      <div className="mx-auto w-full max-w-[420px] px-4 py-16 text-center">
        <IconShield size={28} className="mx-auto mb-2 text-slate-600" />
        <p className="text-[14px] font-bold text-white">Admins only</p>
        <p className="mt-1 text-[11.5px] text-slate-500">This account does not have admin access.</p>
        <button type="button" onClick={onHome} className="btn-primary mt-3 !px-4 !py-2 !text-[12px]">
          Back to games
        </button>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-[720px] px-4 py-8">
      <div className="mb-3 flex items-center gap-2">
        <button
          type="button"
          onClick={onHome}
          aria-label="Back to games"
          className="grid h-9 w-9 place-items-center rounded-xl border border-white/[0.07] bg-white/[0.03] text-slate-300 transition hover:bg-white/10"
        >
          <IconChevronLeft size={17} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-bold text-white">Merchant deposits</h1>
          <p className="text-[10.5px] text-slate-500">
            Money paid into the MTN merchant code, waiting to be matched
          </p>
        </div>
        <button type="button" onClick={() => void load()} className="btn-ghost !px-3 !py-1.5 !text-[11px]">
          Refresh
        </button>
      </div>

      <div className="mb-2 flex gap-1">
        {([['waiting', `Waiting (${rows.length})`], ['done', 'Credited']] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => { setTab(id); setOpenCode(null); setReversing(null); setNote(null) }}
            className={`flex-1 rounded-lg border py-1.5 text-[11px] font-bold transition ${
              tab === id
                ? 'border-neon-lime bg-neon-lime/15 text-neon-lime'
                : 'border-white/10 bg-white/[0.02] text-slate-400'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {note && (
        <p className="mb-2 rounded-lg border border-neon-cyan/30 bg-neon-cyan/10 px-2.5 py-2 text-[11px] text-neon-cyan">
          {note}
        </p>
      )}
      {error && (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-200">
          <IconShield size={13} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && <p className="py-8 text-center text-[12px] text-slate-500">Loading…</p>}

      {!loading && !error && tab === 'waiting' && rows.length === 0 && (
        <div className="panel px-3 py-8 text-center">
          <p className="text-[13px] font-bold text-white">Nothing waiting</p>
          <p className="mt-1 text-[11px] text-slate-500">
            Every reference has been accounted for. Check back after a payment comes in.
          </p>
        </div>
      )}

      {!loading && !error && tab === 'waiting' && rows.length > 0 && (
        <p className="mb-2 text-[10.5px] text-slate-500">
          {rows.length} waiting · UGX {money(waitingUgx)} claimed. Oldest first.
        </p>
      )}

      {/* ------------------------------------------------ waiting queue --- */}
      {!loading && tab === 'waiting' && (
        <div className="space-y-1.5">
          {rows.map((row) => {
            const isOpen = openCode === row.code
            const ms = new Date(row.expires_at).getTime() - Date.now()
            const expired = ms <= 0
            return (
              <div key={row.code} className="panel overflow-hidden">
                <button
                  type="button"
                  onClick={() => (isOpen ? setOpenCode(null) : open(row))}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="num text-[14px] font-black tracking-wider text-white">{row.code}</span>
                      <span className="num text-[12px] font-bold text-neon-lime">
                        UGX {money(row.amount_ugx)}
                      </span>
                      {expired && (
                        <span className="rounded bg-rose-500/15 px-1 text-[9px] font-bold text-rose-300">
                          expired
                        </span>
                      )}
                    </div>
                    <p className="truncate text-[10.5px] text-slate-500">
                      {row.username}
                      {row.phone ? ` · ${row.phone.startsWith('256') ? `0${row.phone.slice(3)}` : row.phone}` : ''}
                      {' · '}
                      {new Date(row.created_at).toLocaleString()}
                    </p>
                  </div>
                  <span className="shrink-0 text-[10px] font-bold text-slate-400">
                    {isOpen ? 'Close' : 'Credit'}
                  </span>
                </button>

                {isOpen && (
                  <div className="border-t border-white/[0.07] px-3 py-2.5">
                    <p className="mb-2 text-[10.5px] leading-relaxed text-slate-400">
                      Find the line on the MTN statement that carries reference{' '}
                      <b className="num tracking-wider text-white">{row.code}</b>. Check the payer
                      number against {row.username}'s before releasing anything.
                    </p>

                    <p className="label">MTN transaction reference</p>
                    <input
                      value={ref}
                      onChange={(e) => setRef(e.target.value)}
                      placeholder="e.g. 1234567890"
                      className="field num !py-1.5 !text-[11.5px]"
                      aria-label="MTN transaction reference"
                    />

                    <p className="label mt-1.5">Amount actually sent (UGX)</p>
                    <input
                      value={amount}
                      onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ''))}
                      inputMode="decimal"
                      className="field num !py-1.5 !text-[11.5px]"
                      aria-label="Amount actually sent"
                    />
                    <p className="mt-0.5 text-[9.5px] text-slate-600">
                      {Number(amount) > 0 && Number(amount) !== Number(row.amount_ugx)
                        ? `Differs from the UGX ${money(row.amount_ugx)} the player asked for — the difference is recorded.`
                        : `Credits UGX ${money(Number(amount) || 0)} to the player's balance.`}
                    </p>

                    <p className="label mt-1.5">Note (optional)</p>
                    <input
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="anything worth remembering about this payment"
                      className="field !py-1.5 !text-[11.5px]"
                      aria-label="Note"
                    />

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void credit(row)}
                      className="btn-primary mt-2 w-full !py-2 !text-[12px] disabled:opacity-40"
                    >
                      {busy ? 'Crediting…' : `Credit ${row.username} UGX ${money(Number(amount) || 0)}`}
                    </button>
                    <p className="mt-1.5 text-[9.5px] leading-relaxed text-slate-600">
                      This puts real money in the player's balance immediately and records you as the
                      approver. There is no undo — a mistake is reversed, with a reason, and stays on
                      the record.
                    </p>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* ------------------------------------------------- credited list --- */}
      {!loading && tab === 'done' && (
        <div className="space-y-1.5">
          {recent.length === 0 && (
            <div className="panel px-3 py-8 text-center">
              <p className="text-[13px] font-bold text-white">Nothing credited yet</p>
              <p className="mt-1 text-[11px] text-slate-500">Credits appear here permanently.</p>
            </div>
          )}
          {recent.map((row) => {
            const isOpen = reversing === row.code
            return (
              <div key={row.code} className="panel overflow-hidden">
                <button
                  type="button"
                  disabled={row.status === 'reversed'}
                  onClick={() => { setReversing(isOpen ? null : row.code); setReverseReason(''); setNote(null) }}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left disabled:opacity-60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="num text-[13px] font-black tracking-wider text-white">{row.code}</span>
                      <span className="num text-[11.5px] font-bold text-slate-300">
                        UGX {money(row.amount_ugx)}
                      </span>
                      <span className="num text-[10px] text-emerald-300">
                        +UGX {money(Math.round(row.credited_px / 10))}
                      </span>
                      {row.status === 'reversed' && (
                        <span className="rounded bg-rose-500/15 px-1 text-[9px] font-bold text-rose-300">
                          reversed
                        </span>
                      )}
                    </div>
                    <p className="num truncate text-[9.5px] text-slate-500">
                      MTN {row.mtn_reference || '—'}
                      {row.credited_at ? ` · ${new Date(row.credited_at).toLocaleString()}` : ''}
                    </p>
                  </div>
                  {row.status === 'credited' && (
                    <span className="shrink-0 text-[10px] font-bold text-rose-300">
                      {isOpen ? 'Close' : 'Reverse'}
                    </span>
                  )}
                </button>

                {isOpen && (
                  <div className="border-t border-white/[0.07] px-3 py-2.5">
                    <p className="mb-2 text-[10.5px] leading-relaxed text-slate-400">
                      Reversing takes the credit back out of the wallet. If the player has already
                      played some of it, only what is left can be recovered, and the shortfall is
                      recorded — the balance never goes negative.
                    </p>
                    <p className="label">Why is this being reversed?</p>
                    <input
                      value={reverseReason}
                      onChange={(e) => setReverseReason(e.target.value)}
                      placeholder="e.g. payment never appeared on the statement"
                      className="field !py-1.5 !text-[11.5px]"
                      aria-label="Reversal reason"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void reverse(row)}
                      className="btn-ghost mt-2 w-full !py-2 !text-[12px] text-rose-200 disabled:opacity-40"
                    >
                      <IconClose size={11} className="mr-1 inline" />
                      {busy ? 'Reversing…' : 'Reverse this credit'}
                    </button>
                  </div>
                )}
              </div>
            )
          })}
          <p className="flex items-start gap-1.5 px-1 pt-1 text-[9.5px] leading-relaxed text-slate-600">
            <IconCheck size={10} className="mt-0.5 shrink-0 text-emerald-500" />
            Every credit and reversal is also in the audit log with your name and the time.
          </p>
        </div>
      )}
    </div>
  )
}
