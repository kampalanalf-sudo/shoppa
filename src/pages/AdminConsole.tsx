import React, { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'
import { money } from '../lib/format'
import { api, describeApiError } from '../lib/api'
import { IconChevronLeft, IconShield, IconCheck, IconClock, IconLive } from '../components/Icons'

/**
 * The admin console: health, withdrawals, and the audit trail in one place.
 *
 * A note on why the destructive controls look the way they do.
 *
 * Adjusting a balance and settling a payout are irreversible in the sense that
 * matters — the money has moved. So neither is a single tap: the adjustment
 * needs a typed reason before the button enables, and every settle asks for a
 * confirmation that names the amount and the player. That is not friction for
 * its own sake; it is the two seconds that stops a mis-click becoming a payout
 * to the wrong person.
 *
 * Everything here is also recorded server-side in admin_actions, so the UI
 * being convenient never means the action being untraceable.
 */

type Check = { key: string; label: string; state: 'ok' | 'warn' | 'bad'; detail: string }

type Cashout = {
  id: string
  user_id: string
  kind: string
  amount_px: number
  ugx: number
  phone: string | null
  rail: string | null
  asset: string | null
  status: string
  failure_reason: string | null
  created_at: string
}

type AuditRow = {
  id: number
  action: string
  admin_name: string
  target_name: string | null
  detail: Record<string, unknown> | null
  created_at: string
}

type FloatInstallment = { n: number; due_at: string; amount: number; paid: number }

type FloatRow = {
  id: string
  username: string
  user_id: string
  status: 'active' | 'settled' | 'written_off'
  principal: number
  owed: number
  repaid: number
  fee_paid: number
  outstanding: number
  repaid_ratio: number
  issued_at: string
  due_at: string
  settled_at: string | null
  age_hours: number
  hours_overdue: number
  installments: FloatInstallment[]
}

type FloatTotals = {
  count: number
  active: number
  settled: number
  written_off: number
  lent_total: number
  repaid_total: number
  levies_total: number
  outstanding_total: number
  overdue_now: number
  oldest_active_hours: number
}

type Tab = 'health' | 'cashouts' | 'floats' | 'audit'

const ago = (iso: string): string => {
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const h = Math.floor(mins / 60)
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`
}

/**
 * A full date and time, in the operator's own locale.
 *
 * Deliberately not `ago()`: on this page the distance from the 24-hour boundary
 * is the fact that matters, so "issued Tue 14:03 · due Wed 14:03" is more useful
 * than "1d ago". Seconds are dropped — they add noise, not precision anyone acts on.
 */
const stamp = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })

const DOT: Record<Check['state'], string> = {
  ok: 'bg-emerald-400',
  warn: 'bg-amber-400',
  bad: 'bg-rose-400',
}

export function AdminConsole({ onHome }: { onHome: () => void }) {
  const { profile, ready } = useAuth()
  const [tab, setTab] = useState<Tab>('health')

  const [checks, setChecks] = useState<Check[]>([])
  const [healthBusy, setHealthBusy] = useState(true)

  const [cashouts, setCashouts] = useState<Cashout[]>([])
  const [players, setPlayers] = useState<Record<string, { username: string; phone_verified: boolean }>>({})
  const [totals, setTotals] = useState<{ count: number; ugx_due: number; oldest_hours: number } | null>(null)
  const [cashBusy, setCashBusy] = useState(false)
  const [cashStatus, setCashStatus] = useState('requested')

  const [floats, setFloats] = useState<FloatRow[]>([])
  const [floatTotals, setFloatTotals] = useState<FloatTotals | null>(null)
  const [floatBusy, setFloatBusy] = useState(false)
  const [floatStatus, setFloatStatus] = useState<'' | 'active' | 'settled' | 'written_off'>('')
  const [floatQuery, setFloatQuery] = useState('')

  const [audit, setAudit] = useState<AuditRow[]>([])
  const [auditBusy, setAuditBusy] = useState(false)

  const [note, setNote] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null)
  const [confirm, setConfirm] = useState<{ co: Cashout; action: 'paid' | 'failed' } | null>(null)
  const [reason, setReason] = useState('')

  const loadHealth = useCallback(async () => {
    setHealthBusy(true)
    try {
      const body = await api<{ checks?: Check[] }>('/api/admin/health')
      setChecks(body.checks ?? [])
      setNote(null)
    } catch (e) {
      setChecks([])
      setNote({ kind: 'bad', text: describeApiError(e, 'Could not run the health checks.') })
    } finally {
      setHealthBusy(false)
    }
  }, [])

  const loadCashouts = useCallback(async () => {
    setCashBusy(true)
    try {
      const body = await api<{
        rows?: Cashout[]
        players?: Record<string, { username: string; phone_verified: boolean }>
        totals?: { count: number; ugx_due: number; oldest_hours: number }
      }>('/api/admin/cashouts', { params: { status: cashStatus } })
      setCashouts(body.rows ?? [])
      setPlayers(body.players ?? {})
      setTotals(body.totals ?? null)
      setNote(null)
    } catch (e) {
      setCashouts([])
      setPlayers({})
      setTotals(null)
      setNote({ kind: 'bad', text: describeApiError(e, 'Could not load the withdrawal queue.') })
    } finally {
      setCashBusy(false)
    }
  }, [cashStatus])

  /**
   * The float ledger, read straight from Postgres rather than through the admin
   * edge function.
   *
   * `admin_float_ledger()` checks `is_admin` against the caller's own JWT and
   * raises for anyone else, so the authorisation is the database's, not this
   * page's — a player who calls the RPC by hand gets an exception, not a list.
   * Reading it directly also means this screen needs no edge-function deploy to
   * work, which is the difference between a ledger that exists and one that is
   * waiting on a release.
   */
  const loadFloats = useCallback(async () => {
    setFloatBusy(true)
    try {
      if (!supabase) throw new Error('Backend is not configured.')
      const { data, error } = await supabase.rpc('admin_float_ledger', {
        p_status: floatStatus || null,
        p_search: floatQuery.trim() || null,
        p_limit: 200,
      })
      if (error) throw error
      const body = (data ?? {}) as { rows?: FloatRow[]; totals?: FloatTotals }
      setFloats(body.rows ?? [])
      setFloatTotals(body.totals ?? null)
      setNote(null)
    } catch (e) {
      setFloats([])
      setFloatTotals(null)
      setNote({ kind: 'bad', text: describeApiError(e, 'Could not load the float ledger.') })
    } finally {
      setFloatBusy(false)
    }
  }, [floatStatus, floatQuery])

  const loadAudit = useCallback(async () => {
    setAuditBusy(true)
    try {
      const body = await api<{ rows?: AuditRow[] }>('/api/admin/audit', { params: { limit: '150' } })
      setAudit(body.rows ?? [])
      setNote(null)
    } catch (e) {
      setAudit([])
      setNote({ kind: 'bad', text: describeApiError(e, 'Could not load the action log.') })
    } finally {
      setAuditBusy(false)
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    if (tab === 'health') void loadHealth()
    if (tab === 'cashouts') void loadCashouts()
    if (tab === 'floats') void loadFloats()
    if (tab === 'audit') void loadAudit()
  }, [ready, tab, loadHealth, loadCashouts, loadFloats, loadAudit])

  const settle = useCallback(
    async (co: Cashout, action: 'paid' | 'failed' | 'cancelled') => {
      setNote(null)
      try {
        await api('/api/admin/actions', {
          method: 'POST',
          body: {
            action: 'settle_cashout',
            cashoutId: co.id,
            status: action,
            reason: reason.trim() || undefined,
          },
        })
        setNote({
          kind: 'ok',
          text:
            action === 'paid'
              ? `Paid ${money(co.ugx)} UGX to ${players[co.user_id]?.username ?? 'the player'}.`
              : `Cancelled — UGX ${money(co.amount_px)} returned to the player's wallet.`,
        })
      } catch (e) {
        setNote({ kind: 'bad', text: describeApiError(e, 'That did not go through.') })
      }
      setConfirm(null)
      setReason('')
      void loadCashouts()
    },
    [players, reason, loadCashouts],
  )

  if (ready && profile && !profile.is_admin) {
    return (
      <div className="mx-auto w-full max-w-[420px] px-4 py-16 text-center">
        <IconShield size={28} className="mx-auto mb-2 text-slate-600" />
        <p className="text-[14px] font-bold text-white">Admins only</p>
        <button type="button" onClick={onHome} className="btn-primary mt-3 !px-4 !py-2 !text-[12px]">
          Back to games
        </button>
      </div>
    )
  }

  const worst = checks.some((c) => c.state === 'bad')
    ? 'bad'
    : checks.some((c) => c.state === 'warn')
      ? 'warn'
      : 'ok'

  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-8">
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
          <h1 className="text-[15px] font-bold text-white">Admin console</h1>
          <p className="flex items-center gap-1.5 text-[10.5px] text-slate-500">
            <span className={`h-1.5 w-1.5 rounded-full ${DOT[worst]}`} />
            {tab === 'health'
              ? checks.length
                ? `${checks.filter((c) => c.state !== 'ok').length} of ${checks.length} need attention`
                : 'checking…'
              : `signed in as ${profile?.username ?? '—'}`}
          </p>
        </div>
      </div>

      <div className="mb-2 flex gap-1">
        {(
          [
            ['health', 'Health'],
            ['cashouts', 'Withdrawals'],
            ['floats', 'Floats'],
            ['audit', 'Audit'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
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
        <p
          className={`mb-2 rounded-lg border px-2.5 py-2 text-[11px] ${
            note.kind === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          }`}
        >
          {note.text}
        </p>
      )}

      {/* ------------------------------------------------------ health --- */}
      {tab === 'health' && (
        <div className="space-y-1.5">
          {healthBusy && <p className="py-8 text-center text-[12px] text-slate-500">Checking…</p>}
          {!healthBusy && checks.length === 0 && (
            <div className="panel px-3 py-4 text-center">
              <p className="text-[12px] font-bold text-white">No checks came back</p>
              <p className="mt-1 text-[10.5px] leading-relaxed text-slate-400">
                {note?.text ??
                  'The health route returned nothing. This is usually a deployed-function problem, not the database.'}
              </p>
            </div>
          )}
          {checks.map((c) => (
            <div key={c.key} className="panel flex items-start gap-2 px-3 py-2">
              <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${DOT[c.state]}`} />
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-bold text-white">{c.label}</p>
                <p className="text-[10.5px] leading-relaxed text-slate-400">{c.detail}</p>
              </div>
              {c.state === 'ok' ? (
                <IconCheck size={13} className="mt-0.5 shrink-0 text-emerald-400" />
              ) : (
                <IconClock size={13} className="mt-0.5 shrink-0 text-amber-400" />
              )}
            </div>
          ))}
          <button
            type="button"
            onClick={() => void loadHealth()}
            className="btn-ghost mt-2 w-full !py-1.5 !text-[11px]"
          >
            Re-check
          </button>
        </div>
      )}

      {/* --------------------------------------------------- cashouts --- */}
      {tab === 'cashouts' && (
        <>
          <div className="mb-2 flex gap-1">
            {['requested', 'pending_provider', 'paid', 'failed'].map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setCashStatus(s)}
                className={`flex-1 rounded-lg border py-1.5 text-[10px] font-bold capitalize transition ${
                  cashStatus === s
                    ? 'border-neon-lime bg-neon-lime/15 text-neon-lime'
                    : 'border-white/10 bg-white/[0.02] text-slate-400'
                }`}
              >
                {s.replace('_', ' ')}
              </button>
            ))}
          </div>

          {totals && totals.count > 0 && (
            <p className="mb-2 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] px-2.5 py-1.5 text-[10.5px] text-amber-200">
              {totals.count} to pay · {money(totals.ugx_due)} UGX outstanding
              {totals.oldest_hours > 24 && ` · oldest ${Math.floor(totals.oldest_hours / 24)}d old`}
            </p>
          )}

          {cashBusy && <p className="py-8 text-center text-[12px] text-slate-500">Loading…</p>}

          {!cashBusy && cashouts.length === 0 && (
            <div className="panel px-3 py-8 text-center">
              <p className="text-[13px] font-bold text-white">Nothing in this queue</p>
              <p className="mt-1 text-[11px] text-slate-500">
                {cashStatus === 'requested'
                  ? 'No player has asked for a withdrawal yet.'
                  : `No ${cashStatus.replace('_', ' ')} withdrawals.`}
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            {cashouts.map((co) => {
              const p = players[co.user_id]
              const open = co.status === 'requested' || co.status === 'pending_provider'
              return (
                <div key={co.id} className="panel px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1.5">
                        <span className="num text-[13px] font-bold text-white">{money(co.ugx)} UGX</span>
                        <span className="num text-[10px] text-slate-500">
                          UGX {money(co.amount_px)}
                        </span>
                        <span className="rounded bg-white/10 px-1 text-[8.5px] font-bold uppercase text-slate-300">
                          {co.kind}
                        </span>
                      </p>
                      <p className="truncate text-[10.5px] text-slate-500">
                        {p?.username ?? co.user_id.slice(0, 8)}
                        {co.phone && ` · ${co.phone}`}
                        {co.rail && ` · ${co.rail}`}
                        {co.asset && ` · ${co.asset}`}
                        {p && !p.phone_verified && (
                          <span className="ml-1 text-amber-400">· phone unverified</span>
                        )}
                      </p>
                    </div>
                    <span className="shrink-0 text-[9.5px] text-slate-600">{ago(co.created_at)}</span>
                  </div>

                  {co.failure_reason && (
                    <p className="mt-1 text-[10px] text-rose-300">{co.failure_reason}</p>
                  )}

                  {open && !confirm && (
                    <div className="mt-2 flex gap-1.5">
                      {co.kind === 'momo' && (
                        <button
                          type="button"
                          onClick={() => { setConfirm({ co, action: 'paid' }); setReason('') }}
                          className="btn-primary flex-1 !py-1.5 !text-[10.5px]"
                        >
                          Pay {money(co.ugx)} UGX via MoMo
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => { setConfirm({ co, action: 'failed' }); setReason('') }}
                        className="btn-ghost flex-1 !py-1.5 !text-[10.5px]"
                      >
                        Reject &amp; refund
                      </button>
                    </div>
                  )}

                  {open && confirm?.co.id === co.id && (
                    <div className="mt-2 rounded-lg border border-white/10 bg-black/20 p-2">
                      <p className="text-[10.5px] leading-relaxed text-slate-300">
                        {confirm.action === 'paid'
                          ? `Send ${money(co.ugx)} UGX to ${co.phone} on ${co.rail} now? This calls the payment provider and cannot be undone from here.`
                          : `Refuse this withdrawal and return $UGX {money(co.amount_px)} to ${p?.username ?? 'the player'}?`}
                      </p>
                      <input
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder={confirm.action === 'paid' ? 'Note (optional)' : 'Why (shown to nobody, kept in the log)'}
                        className="field mt-1.5 !py-1.5 !text-[11px]"
                      />
                      <div className="mt-1.5 flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => void settle(co, confirm.action)}
                          className={`flex-1 !py-1.5 !text-[10.5px] ${confirm.action === 'paid' ? 'btn-primary' : 'btn-ghost'}`}
                        >
                          {confirm.action === 'paid' ? 'Yes, send it' : 'Yes, refund it'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirm(null)}
                          className="btn-ghost !py-1.5 !text-[10.5px]"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}

      {/* ------------------------------------------------------ audit --- */}
      {tab === 'floats' && (
        <>
          {/*
            The float ledger.

            This page answers three questions an operator could not previously
            answer without a SQL console: how much have we lent in total, how much
            is still outstanding right now, and which player is late. The times
            are shown in full rather than as "3h ago", because the 24-hour window
            is the whole mechanism — a float at 23h50 is a different thing from
            one at 26h, and an operator needs to see which they are looking at.
          */}
          <div className="mb-2 flex flex-wrap gap-1">
            {(
              [
                ['', 'All'],
                ['active', 'Outstanding'],
                ['settled', 'Repaid'],
                ['written_off', 'Written off'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id || 'all'}
                type="button"
                onClick={() => setFloatStatus(id)}
                className={`rounded-md border px-2 py-1 text-[10.5px] font-bold transition ${
                  floatStatus === id
                    ? 'border-neon-lime bg-neon-lime/15 text-neon-lime'
                    : 'border-white/10 bg-white/[0.02] text-slate-400'
                }`}
              >
                {label}
              </button>
            ))}
            <input
              value={floatQuery}
              onChange={(e) => setFloatQuery(e.target.value)}
              placeholder="player…"
              className="ml-auto w-[110px] rounded-md border border-white/10 bg-white/[0.02] px-2 py-1 text-[10.5px] text-slate-200 placeholder:text-slate-600"
            />
            <button
              type="button"
              onClick={() => void loadFloats()}
              className="rounded-md border border-white/10 bg-white/[0.02] px-2 py-1 text-[10.5px] font-bold text-slate-300"
            >
              Refresh
            </button>
          </div>

          {floatTotals && (
            <div className="mb-2 grid grid-cols-2 gap-1 sm:grid-cols-4">
              {[
                ['Lent, all time', money(floatTotals.lent_total), 'text-white'],
                ['Still outstanding', money(floatTotals.outstanding_total), 'text-amber-300'],
                ['Repaid', money(floatTotals.repaid_total), 'text-emerald-400'],
                ['Levy earned', money(floatTotals.levies_total), 'text-neon-lime'],
              ].map(([label, value, tone]) => (
                <div key={label} className="panel px-2.5 py-2">
                  <p className="text-[9px] font-bold uppercase tracking-[.14em] text-slate-500">{label}</p>
                  <p className={`num mt-0.5 text-[13.5px] font-bold ${tone}`}>UGX {value}</p>
                </div>
              ))}
            </div>
          )}

          {floatTotals && Number(floatTotals.overdue_now) > 0 && (
            <div className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
              <b>{floatTotals.overdue_now}</b>{' '}
              {Number(floatTotals.overdue_now) === 1 ? 'float is' : 'floats are'} past the 24-hour
              window right now. The levy is still running on them at 6% a day.
            </div>
          )}

          {floatBusy && <p className="py-8 text-center text-[12px] text-slate-500">Loading…</p>}

          {!floatBusy && floats.length === 0 && (
            <div className="panel px-3 py-8 text-center">
              <p className="text-[13px] font-bold text-white">No floats here</p>
              <p className="mt-1 text-[11px] text-slate-500">
                {floatStatus === 'active'
                  ? 'Nobody owes the house money right now.'
                  : 'Nothing has been lent under this filter.'}
              </p>
            </div>
          )}

          {!floatBusy && floats.length > 0 && (
            <div className="space-y-1">
              {floats.map((f) => {
                const overdue = f.status === 'active' && Number(f.hours_overdue) > 0
                const pct = Math.round(Number(f.repaid_ratio) * 100)
                return (
                  <div
                    key={f.id}
                    className={`panel px-3 py-2 ${overdue ? 'border-amber-500/40' : ''}`}
                  >
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-[11.5px] font-bold text-white">{f.username}</span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[8.5px] font-bold uppercase tracking-wide ${
                          f.status === 'active'
                            ? overdue
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-neon-lime/15 text-neon-lime'
                            : f.status === 'settled'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-rose-500/15 text-rose-300'
                        }`}
                      >
                        {f.status === 'active' ? (overdue ? 'overdue' : 'active') : f.status}
                      </span>
                      <span className="num ml-auto shrink-0 text-[11.5px] font-bold text-white">
                        UGX {money(f.principal)}
                      </span>
                    </div>

                    {/* the times, in full */}
                    <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px] text-slate-500 sm:grid-cols-3">
                      <p>
                        Issued{' '}
                        <span className="text-slate-300">{stamp(f.issued_at)}</span>
                      </p>
                      <p>
                        Due <span className="text-slate-300">{stamp(f.due_at)}</span>
                      </p>
                      <p>
                        {f.settled_at ? (
                          <>
                            Repaid <span className="text-emerald-400">{stamp(f.settled_at)}</span>
                          </>
                        ) : (
                          <>
                            Owed{' '}
                            <span className={overdue ? 'text-amber-300' : 'text-slate-300'}>
                              UGX {money(f.outstanding)}
                            </span>
                          </>
                        )}
                      </p>
                    </div>

                    {/* repayment progress */}
                    <div className="mt-1.5 flex items-center gap-2">
                      <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                        <div
                          className={`h-full rounded-full ${
                            pct >= 100 ? 'bg-emerald-400' : overdue ? 'bg-amber-400' : 'bg-neon-lime'
                          }`}
                          style={{ width: `${Math.max(pct, 2)}%` }}
                        />
                      </div>
                      <span className="num shrink-0 text-[9.5px] text-slate-500">
                        {money(f.repaid)} / {money(f.principal)} repaid
                        {Number(f.fee_paid) > 0 && ` · levy ${money(f.fee_paid)}`}
                      </span>
                    </div>

                    {overdue && (
                      <p className="mt-1 text-[10px] text-amber-300/90">
                        {Number(f.hours_overdue).toFixed(1)}h past due
                      </p>
                    )}
                    {f.installments?.length > 0 && f.status === 'active' && (
                      <p className="mt-0.5 text-[9.5px] text-slate-600">
                        {f.installments
                          .map(
                            (i) =>
                              `${i.n}: ${money(i.amount)} ${Number(i.paid) >= Number(i.amount) ? '✓' : '—'}`,
                          )
                          .join('   ')}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {floats.length > 0 && floatTotals && (
            <p className="mt-3 text-center text-[9.5px] text-slate-600">
              Showing {floats.length} of {money(floatTotals.count)}. Totals cover every float
              matching the filter, not only this page. Outstanding includes levy accrued so far.
            </p>
          )}
        </>
      )}

      {tab === 'audit' && (
        <>
          {auditBusy && <p className="py-8 text-center text-[12px] text-slate-500">Loading…</p>}
          {!auditBusy && audit.length === 0 && (
            <div className="panel px-3 py-8 text-center">
              <p className="text-[13px] font-bold text-white">Nothing recorded yet</p>
              <p className="mt-1 text-[11px] text-slate-500">
                Every adjustment, suspension and payout decision appears here.
              </p>
            </div>
          )}
          <div className="space-y-1">
            {audit.map((a) => {
              const delta = a.detail?.delta_px
              return (
                <div key={a.id} className="panel flex items-center gap-2 px-3 py-1.5">
                  <IconLive size={11} className="shrink-0 text-slate-600" />
                  <span className="w-[104px] shrink-0 truncate text-[10.5px] font-bold text-violet-300">
                    {a.action}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[10.5px] text-slate-300">
                    {a.admin_name} → {a.target_name ?? '—'}
                    {typeof delta === 'number' && (
                      <span className={delta >= 0 ? ' text-emerald-400' : ' text-rose-400'}>
                        {' '}
                        {delta >= 0 ? '+' : ''}
                        UGX {money(delta)}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-[9.5px] text-slate-600">{ago(a.created_at)}</span>
                </div>
              )
            })}
          </div>
          {audit.length > 0 && (
            <p className="mt-3 text-center text-[9.5px] text-slate-600">
              Append-only. Written by the database, not by this page.
            </p>
          )}
        </>
      )}
    </div>
  )
}
