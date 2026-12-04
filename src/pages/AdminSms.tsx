import React, { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../lib/auth'
import { money } from '../lib/format'
import { api, describeApiError } from '../lib/api'
import { IconChevronLeft, IconShield, IconCheck, IconClose } from '../components/Icons'

type Row = {
  id: string
  mtn_reference: string | null
  payer_phone: string | null
  payer_name: string | null
  amount_ugx: number | null
  status: string
  reason: string | null
  received_at: string
  user_id: string | null
  username: string | null
  /** who the NAME matched, when it matched one account. A proposal, not a fact. */
  proposed_user_id: string | null
}

type Recent = {
  id: string
  mtn_reference: string | null
  payer_phone: string | null
  amount_ugx: number | null
  status: string
  received_at: string
  credited_px: number
  user_id: string | null
}

type Preview = {
  parsed: {
    amount_ugx: number | null
    payer_name: string | null
    payer_phone: string | null
    reference: string | null
    problem: string | null
    evidence: string[]
  }
  claimable: 'yes' | 'already' | 'unknown'
  existing: { status: string; username: string | null } | null
}

type Settings = {
  sms_deposit_enabled: boolean
  sms_auto_credit: boolean
  sms_max_credit_px: number
  sms_daily_credit_px: number
  merchant_pay_code: string | null
}

/**
 * The SMS relay queue.
 *
 * The phone in the shop credits most deposits on its own. This is the rest — the
 * messages it could not resolve, and it is deliberately the interesting half:
 *
 *   UNMATCHED   the payer's number is on no account. Usually someone paid from a
 *               friend's phone, so the fix is to find the player, not the money.
 *   AMBIGUOUS   the number is on more than one account. Releasing must name the
 *               player, because the message itself cannot say which.
 *   OVER THE CEILING
 *               matched, but larger than the automatic limit. Attribution was
 *               never in doubt; a person just needs to look.
 *   UNPARSED    the parser could not read an amount or a number. The raw message
 *               is shown exactly as it arrived — that is the point of storing it.
 *
 * THE RAW MESSAGE IS SHOWN, unedited. Every decision here is about text a person
 * can read, and a summary written by the parser would hide the thing the parser
 * got wrong.
 */
export function AdminSms({ onHome }: { onHome: () => void }) {
  const { ready } = useAuth()

  const [rows, setRows] = useState<Row[]>([])
  const [recent, setRecent] = useState<Recent[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)
  const [tab, setTab] = useState<'waiting' | 'done'>('waiting')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [openId, setOpenId] = useState<string | null>(null)

  /*
   * Recovery of payments that predate the relay.
   *
   * Three states, in order, and they are deliberately separate: paste → read →
   * credit. The read costs nothing and shows what the parser found; the credit
   * moves money. Merging them into one button would mean the first time anyone
   * sees the parser's opinion is after the balance has changed.
   */
  const [oldText, setOldText] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [recoverNote, setRecoverNote] = useState('')
  const [recoverBusy, setRecoverBusy] = useState(false)
  const [recoverMsg, setRecoverMsg] = useState<string | null>(null)
  const [playerId, setPlayerId] = useState('')
  const [reason, setReason] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const body = await api<{ rows?: Row[]; recent?: Recent[]; settings?: Settings | null }>(
        '/api/admin/sms',
        { params: { limit: '100' } },
      )
      setRows(body.rows ?? [])
      setRecent(body.recent ?? [])
      setSettings(body.settings ?? null)
    } catch (e) {
      setRows([])
      setRecent([])
      setError(describeApiError(e, 'Could not load the SMS queue.'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { if (ready) void load() }, [ready, load])

  const open = (row: Row) => {
    setOpenId(row.id)
    // Prefill from the phone match if there is one, else from the name proposal.
    // The operator still has to press the button — a prefilled field is a
    // suggestion, and this one decides whose wallet is credited.
    setPlayerId(row.user_id ?? row.proposed_user_id ?? '')
    setReason('')
    setNote(null)
  }

  const release = async (row: Row) => {
    if (reason.trim().length < 8) {
      setNote('Say how you identified the payer — this note is what someone reads if the balance is disputed.')
      return
    }
    setBusy(true)
    setNote(null)
    try {
      const body = await api<{ payment?: { credited_px?: number; balance?: number; username?: string } }>(
        '/api/admin/actions',
        {
          method: 'POST',
          body: {
            action: 'release_sms',
            smsId: row.id,
            userId: playerId.trim() || undefined,
            reason: reason.trim(),
          },
        },
      )
      const p = body.payment
      setNote(
        `Credited ${p?.username ?? 'the player'} UGX ${money(row.amount_ugx ?? 0)}.` +
          (p?.balance !== undefined ? ` Balance now UGX ${money(Math.round(p.balance / 10))}.` : ''),
      )
      setOpenId(null)
      await load()
    } catch (e) {
      setNote(describeApiError(e, 'Could not release that payment.'))
    } finally {
      setBusy(false)
    }
  }

  const readOld = async () => {
    if (oldText.trim().length < 8) {
      setRecoverMsg('Paste the message from the merchant phone first.')
      return
    }
    setRecoverBusy(true)
    setRecoverMsg(null)
    setPreview(null)
    try {
      const body = await api<Preview>('/api/admin/sms-preview', {
        method: 'POST',
        body: { text: oldText.trim() },
      })
      setPreview(body)
    } catch (e) {
      setRecoverMsg(describeApiError(e, 'Could not read that message.'))
    } finally {
      setRecoverBusy(false)
    }
  }

  const recover = async () => {
    if (!preview) return
    if (!playerId.trim()) {
      setRecoverMsg('Choose the player whose money this is.')
      return
    }
    if (recoverNote.trim().length < 8) {
      setRecoverMsg('Say where you found this payment — that note is what someone reads if it is disputed.')
      return
    }
    setRecoverBusy(true)
    setRecoverMsg(null)
    try {
      const body = await api<{ payment?: { credited_px?: number; balance?: number; username?: string } }>(
        '/api/admin/actions',
        {
          method: 'POST',
          body: {
            action: 'recover_sms',
            text: oldText.trim(),
            userId: playerId.trim(),
            reason: recoverNote.trim(),
          },
        },
      )
      const p = body.payment
      setRecoverMsg(
        `Credited ${p?.username ?? 'the player'} UGX ${money(preview.parsed.amount_ugx ?? 0)}.` +
          (p?.balance !== undefined ? ` Balance now UGX ${money(Math.round(p.balance / 10))}.` : ''),
      )
      setOldText('')
      setPreview(null)
      setRecoverNote('')
      await load()
    } catch (e) {
      setRecoverMsg(describeApiError(e, 'Could not credit that payment.'))
      await load()
    } finally {
      setRecoverBusy(false)
    }
  }

  const reject = async (row: Row) => {
    if (reason.trim().length < 8) {
      setNote('A rejection needs a reason: it is the only record that this message was considered.')
      return
    }
    setBusy(true)
    setNote(null)
    try {
      await api('/api/admin/actions', {
        method: 'POST',
        body: { action: 'reject_sms', smsId: row.id, reason: reason.trim() },
      })
      setNote('Rejected. Nothing was credited.')
      setOpenId(null)
      await load()
    } catch (e) {
      setNote(describeApiError(e, 'Could not reject that payment.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-3 pb-24 pt-3">
      <div className="mb-3 flex items-center gap-2">
        <button type="button" onClick={onHome} className="grid h-9 w-9 place-items-center rounded-full text-slate-400 transition hover:bg-white/5 hover:text-white">
          <IconChevronLeft size={18} />
        </button>
        <div>
          <h1 className="text-[15px] font-black text-white">SMS deposits</h1>
          <p className="text-[11px] text-slate-500">
            Payments read from the merchant phone's messages
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="btn-ghost ml-auto !py-1.5 !text-[11.5px] disabled:opacity-50">
          Refresh
        </button>
      </div>

      {/* The switches, stated plainly: an operator looking at a queue of
          unmatched payments needs to know whether auto-credit is off before
          blaming the parser. */}
      {settings && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2 text-[10.5px] text-slate-400">
          <span className={`rounded-full px-2 py-0.5 font-bold ${settings.sms_deposit_enabled ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'}`}>
            {settings.sms_deposit_enabled ? 'Relay on' : 'Relay off'}
          </span>
          <span className={`rounded-full px-2 py-0.5 font-bold ${settings.sms_auto_credit ? 'bg-sky-500/15 text-sky-300' : 'bg-amber-500/15 text-amber-300'}`}>
            {settings.sms_auto_credit ? 'Auto-credit on' : 'Everything queued'}
          </span>
          <span className="num">ceiling UGX {money(Math.round((settings.sms_max_credit_px ?? 0) / 10))}/message</span>
          <span className="num">daily UGX {money(Math.round((settings.sms_daily_credit_px ?? 0) / 10))}</span>
          {settings.merchant_pay_code && <span className="num">code {settings.merchant_pay_code}</span>}
        </div>
      )}

      {/* ---------------------------------------------------------- recovery ---
          For money that arrived before the relay existed. The merchant phone's
          inbox still has those messages; this turns one of them into a payment
          without pretending it went through the queue. */}
      <details className="mb-3 rounded-xl border border-white/10 bg-white/[0.02]">
        <summary className="cursor-pointer px-3 py-2.5 text-[12px] font-bold text-slate-200">
          Recover an older payment
          <span className="ml-1 font-normal text-slate-500">— from the phone's message history</span>
        </summary>

        <div className="space-y-2.5 border-t border-white/[0.06] px-3 py-3">
          <p className="text-[11px] leading-relaxed text-slate-400">
            Copy the MTN message from the merchant phone and paste it below. It is read
            first and nothing is credited until you choose a player. A message whose
            transaction id is already on record is refused, so the same payment cannot
            be recovered twice.
          </p>

          <textarea
            value={oldText}
            onChange={(e) => { setOldText(e.target.value); setPreview(null); setRecoverMsg(null) }}
            rows={4}
            placeholder="You have received UGX 50,000 from JOHN OKELLO at ... Transaction ID: ..."
            className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-2 font-mono text-[11px] text-white placeholder:text-slate-600"
          />

          <button
            type="button"
            onClick={() => void readOld()}
            disabled={recoverBusy || !oldText.trim()}
            className="btn-ghost !py-1.5 !text-[11.5px] disabled:opacity-50"
          >
            {recoverBusy && !preview ? 'Reading…' : 'Read the message'}
          </button>

          {recoverMsg && (
            <div className="rounded-lg border border-amber-400/30 bg-amber-400/[0.08] px-2.5 py-2 text-[11.5px] text-amber-200">
              {recoverMsg}
            </div>
          )}

          {preview && (
            <div className="space-y-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-2.5 text-[11.5px]">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-300">
                <span>Amount <b className="num text-white">
                  {preview.parsed.amount_ugx !== null ? `UGX ${money(preview.parsed.amount_ugx)}` : '—'}
                </b></span>
                <span>Name <b className="text-white">{preview.parsed.payer_name ?? '—'}</b></span>
                <span>Tx <b className="num text-white">{preview.parsed.reference ?? '—'}</b></span>
              </div>

              {preview.parsed.evidence.length > 0 && (
                <p className="text-[10.5px] text-slate-500">{preview.parsed.evidence.join(' · ')}</p>
              )}

              {preview.parsed.problem && (
                <p className="rounded border border-rose-400/30 bg-rose-400/[0.08] px-2 py-1.5 text-rose-200">
                  The parser could not use this: {preview.parsed.problem}. Nothing will be credited.
                </p>
              )}

              {preview.claimable === 'already' && (
                <p className="rounded border border-amber-400/30 bg-amber-400/[0.08] px-2 py-1.5 text-amber-200">
                  Already recorded{preview.existing?.username ? ` for ${preview.existing.username}` : ''} as{' '}
                  <b>{preview.existing?.status}</b>. Recovering it again is refused.
                </p>
              )}

              {preview.claimable === 'unknown' && (
                <p className="rounded border border-white/15 bg-white/[0.04] px-2 py-1.5 text-slate-300">
                  No transaction id was found, so this cannot be checked for duplicates.
                  Copy the whole message, including the Transaction ID.
                </p>
              )}

              {/* The credit only appears once the message has been read and is
                  claimable. Someone who pastes and immediately wants to credit
                  has to read this first, and that pause is the point. */}
              {preview.parsed.amount_ugx && preview.claimable === 'yes' && !preview.parsed.problem && (
                <div className="space-y-2 border-t border-white/[0.06] pt-2">
                  <input
                    value={playerId}
                    onChange={(e) => setPlayerId(e.target.value)}
                    placeholder="Player id (from Players)"
                    className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-white placeholder:text-slate-600"
                  />
                  <input
                    value={recoverNote}
                    onChange={(e) => setRecoverNote(e.target.value)}
                    placeholder="Where you found it, e.g. MTN statement 3 Dec"
                    className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-600"
                  />
                  <button
                    type="button"
                    onClick={() => void recover()}
                    disabled={recoverBusy}
                    className="btn-primary !py-1.5 !text-[11.5px] disabled:opacity-50"
                  >
                    {recoverBusy ? 'Crediting…' : `Credit UGX ${money(preview.parsed.amount_ugx)}`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </details>

      <div className="mb-3 grid grid-cols-2 gap-1.5">
        {(['waiting', 'done'] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`rounded-xl border px-3 py-2 text-[12px] font-bold transition ${
              tab === k ? 'border-neon-lime bg-neon-lime/10 text-neon-lime' : 'border-white/10 bg-white/[0.02] text-slate-300'
            }`}
          >
            {k === 'waiting' ? `Needs a person${rows.length ? ` (${rows.length})` : ''}` : 'Recent'}
          </button>
        ))}
      </div>

      {note && (
        <div className="mb-3 rounded-lg border border-neon-lime/30 bg-neon-lime/[0.08] px-3 py-2 text-[11.5px] text-neon-lime">
          {note}
        </div>
      )}
      {error && (
        <div className="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-[11.5px] text-rose-200">
          {error}
        </div>
      )}
      {loading && <p className="py-6 text-center text-[12px] text-slate-500">Loading…</p>}

      {!loading && tab === 'waiting' && rows.length === 0 && (
        <div className="panel px-4 py-10 text-center">
          <p className="text-[13px] font-bold text-white">Nothing waiting</p>
          <p className="mt-1 text-[11.5px] text-slate-500">
            Every message the phone has read was matched to a player automatically.
          </p>
        </div>
      )}

      <div className="space-y-2">
        {tab === 'waiting' && rows.map((row) => (
          <div key={row.id} className="rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded-full px-2 py-0.5 text-[9.5px] font-black uppercase tracking-wider ${
                row.status === 'ambiguous' ? 'bg-amber-500/20 text-amber-300'
                : row.status === 'unmatched' ? 'bg-rose-500/20 text-rose-300'
                : 'bg-sky-500/20 text-sky-300'
              }`}>
                {row.status.replace('_', ' ')}
              </span>
              {row.amount_ugx !== null && (
                <span className="num text-[13px] font-black text-white">UGX {money(row.amount_ugx)}</span>
              )}
              {row.payer_phone
                ? <span className="num text-[11.5px] text-slate-400">{row.payer_phone}</span>
                : row.payer_name && <span className="text-[11.5px] font-bold text-amber-200">{row.payer_name}</span>}
              {row.username && (
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-white">{row.username}</span>
              )}
              <button
                type="button"
                onClick={() => (openId === row.id ? setOpenId(null) : open(row))}
                className="ml-auto text-[11.5px] font-bold text-neon-lime"
              >
                {openId === row.id ? 'Close' : 'Review'}
              </button>
            </div>

            <p className="mt-1 text-[11px] text-slate-500">{row.reason || 'no reason recorded'}</p>
            {row.mtn_reference && (
              <p className="num mt-0.5 text-[10px] text-slate-600">ref {row.mtn_reference}</p>
            )}

            {openId === row.id && (
              <div className="mt-2.5 space-y-2 border-t border-white/[0.07] pt-2.5">
                {/* Who to credit. Prefilled when the phone matched an account and
                    only the amount needed a second look. */}
                <label className="block">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                    Credit which player
                  </span>
                  <input
                    value={playerId}
                    onChange={(e) => setPlayerId(e.target.value)}
                    placeholder="player id — blank to use the matched phone number"
                    className="num mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11.5px] text-white placeholder:text-slate-600"
                  />
                  <span className="mt-1 block text-[10px] text-slate-600">
                    Leave blank only when the number on the message already belongs to exactly one account.
                  </span>
                </label>

                <label className="block">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                    How you identified the payer
                  </span>
                  <textarea
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    rows={2}
                    placeholder="e.g. player rang from 0772 445 118 and sent the MTN screenshot"
                    className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11.5px] text-white placeholder:text-slate-600"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void release(row)}
                    disabled={busy}
                    className="btn-primary flex items-center justify-center gap-1.5 !py-2 !text-[12px] disabled:opacity-50"
                  >
                    <IconCheck size={13} /> Credit it
                  </button>
                  <button
                    type="button"
                    onClick={() => void reject(row)}
                    disabled={busy}
                    className="btn-dark flex items-center justify-center gap-1.5 !py-2 !text-[12px] disabled:opacity-50"
                  >
                    <IconClose size={13} /> Not a deposit
                  </button>
                </div>

                {!row.payer_phone && row.payer_name && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-2.5 py-1.5 text-[10.5px] leading-relaxed text-amber-100/90">
                    This message has <b>no phone number</b> — MTN sends the payer&apos;s name instead.
                    A name is not proof: anyone can register a wallet under any name, and two players
                    can share one. Check the number with the player before you credit.
                  </p>
                )}

                <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-slate-500">
                  <IconShield size={11} className="mt-px shrink-0" />
                  Crediting cannot be undone from this screen — a mistake is reversed, and the reversal
                  stays beside the credit.
                </p>
              </div>
            )}
          </div>
        ))}
      </div>

      {!loading && tab === 'done' && (
        <div className="panel overflow-x-auto">
          <table className="w-full text-left text-[11.5px]">
            <thead className="border-b border-white/10 text-[9.5px] uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-2.5 py-2">When</th>
                <th className="px-2.5 py-2">Amount</th>
                <th className="px-2.5 py-2">Phone</th>
                <th className="px-2.5 py-2">Status</th>
                <th className="px-2.5 py-2">Credited</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((r) => (
                <tr key={r.id} className="border-b border-white/[0.04]">
                  <td className="px-2.5 py-1.5 text-slate-400">{new Date(r.received_at).toLocaleString()}</td>
                  <td className="num px-2.5 py-1.5 text-white">{r.amount_ugx !== null ? money(r.amount_ugx) : '—'}</td>
                  <td className="num px-2.5 py-1.5 text-slate-400">{r.payer_phone ?? '—'}</td>
                  <td className={`px-2.5 py-1.5 ${r.status === 'credited' ? 'text-emerald-300' : 'text-slate-500'}`}>{r.status}</td>
                  <td className="num px-2.5 py-1.5 text-slate-300">
                    {r.credited_px ? money(Math.round(r.credited_px / 10)) : '—'}
                  </td>
                </tr>
              ))}
              {recent.length === 0 && (
                <tr><td colSpan={5} className="px-2.5 py-6 text-center text-slate-500">Nothing yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
