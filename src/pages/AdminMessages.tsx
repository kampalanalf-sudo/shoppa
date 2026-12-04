import React, { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../lib/auth'
import { timeAgo } from '../lib/format'
import { api, describeApiError } from '../lib/api'
import { IconChevronLeft, IconBell, IconShield, IconClose } from '../components/Icons'

type LogRow = {
  id: string
  title: string
  body: string
  tone: string
  audience: 'all' | 'user'
  username: string | null
  created_at: string
  withdrawn_at: string | null
  read_count: number
  recipients: number
}

type Lookup = { id: string; username: string; display_name: string | null }

/**
 * Composing a message for players.
 *
 * THE AUDIENCE IS THE DANGEROUS CONTROL
 *
 * "Everyone" and "one player" sit next to each other on this screen, and the
 * mistake between them cannot be recalled: a message to everyone is on everyone's
 * screen the moment it is sent. So the send button for a single player requires an
 * explicit confirmation showing the name it will go to, and the broadcast says how
 * many people that is before you press it.
 *
 * WITHDRAWING, NOT DELETING
 *
 * A sent message can be withdrawn — it disappears from players' lists — but it
 * stays in this log with its read count. "Did they see the notice about the outage"
 * is a question people ask later, and a deleted row cannot answer it.
 */
export function AdminMessages({ onHome }: { onHome: () => void }) {
  const { ready } = useAuth()

  const [log, setLog] = useState<LogRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [audience, setAudience] = useState<'all' | 'user'>('all')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [tone, setTone] = useState<'info' | 'success' | 'warning' | 'urgent'>('info')
  const [expiresHours, setExpiresHours] = useState('')

  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<Lookup[]>([])
  const [chosen, setChosen] = useState<Lookup | null>(null)
  const [confirmed, setConfirmed] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await api<{ rows?: LogRow[] }>('/api/admin/messages', { params: { limit: '100' } })
      setLog(res.rows ?? [])
    } catch (e) {
      setLog([])
      setError(describeApiError(e, 'Could not load the message log.'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { if (ready) void load() }, [ready, load])

  // Look a player up by name, because an operator knows who they mean and not
  // their uuid. Debounced, and it does nothing until there is something to find.
  useEffect(() => {
    if (audience !== 'user' || query.trim().length < 3) { setHits([]); return }
    let live = true
    const t = setTimeout(async () => {
      try {
        const res = await api<{ rows?: Lookup[] }>('/api/admin/lookup', { params: { q: query.trim() } })
        if (live) setHits((res.rows ?? []).slice(0, 8))
      } catch { if (live) setHits([]) }
    }, 300)
    return () => { live = false; clearTimeout(t) }
  }, [audience, query])

  const reset = () => {
    setTitle(''); setBody(''); setTone('info'); setExpiresHours('')
    setQuery(''); setHits([]); setChosen(null); setConfirmed(false)
  }

  const send = async () => {
    if (!title.trim()) return setNote('Give it a title — an untitled notice is easy to ignore.')
    if (!body.trim()) return setNote('Write the message.')
    if (audience === 'user' && !chosen) return setNote('Choose the player this goes to.')
    if (audience === 'user' && !confirmed) return setNote('Tick the confirmation — this cannot be recalled.')

    setBusy(true)
    setNote(null)
    try {
      const res = await api<{ message?: { recipients?: number } }>('/api/admin/actions', {
        method: 'POST',
        body: {
          action: 'send_message',
          title: title.trim(),
          body: body.trim(),
          audience,
          userId: audience === 'user' ? chosen?.id : undefined,
          tone,
          expiresHours: expiresHours.trim() ? Number(expiresHours) : undefined,
          confirmAudience: audience === 'user' ? true : undefined,
        },
      })
      const n = res.message?.recipients
      setNote(
        audience === 'all'
          ? `Sent to ${n ?? 'every'} player${n === 1 ? '' : 's'}.`
          : `Sent to ${chosen?.username ?? 'the player'}.`,
      )
      reset()
      await load()
    } catch (e) {
      setNote(describeApiError(e, 'Could not send that message.'))
    } finally {
      setBusy(false)
    }
  }

  const withdraw = async (row: LogRow) => {
    if (!window.confirm(`Withdraw "${row.title}"? It disappears from players' lists. The record stays here.`)) return
    setBusy(true)
    try {
      await api('/api/admin/actions', {
        method: 'POST',
        body: { action: 'withdraw_message', messageId: row.id },
      })
      setNote('Withdrawn.')
      await load()
    } catch (e) {
      setNote(describeApiError(e, 'Could not withdraw that message.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pb-24 pt-3">
      <div className="mb-3 flex items-center gap-2">
        <button type="button" onClick={onHome} className="grid h-9 w-9 place-items-center rounded-full text-slate-400 transition hover:bg-white/5 hover:text-white">
          <IconChevronLeft size={18} />
        </button>
        <div>
          <h1 className="text-[15px] font-black text-white">Messages</h1>
          <p className="text-[11px] text-slate-500">Broadcast to everyone, or write to one player</p>
        </div>
      </div>

      <div className="panel mb-3 space-y-2.5 p-3">
        {/* Audience first, because it changes everything below it. */}
        <div className="grid grid-cols-2 gap-1.5">
          {(['all', 'user'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => { setAudience(k); setConfirmed(false); setNote(null) }}
              className={`rounded-xl border px-3 py-2 text-left transition ${
                audience === k ? 'border-neon-lime bg-neon-lime/10' : 'border-white/10 bg-white/[0.02]'
              }`}
            >
              <p className={`text-[12px] font-bold ${audience === k ? 'text-neon-lime' : 'text-white'}`}>
                {k === 'all' ? 'Everyone' : 'One player'}
              </p>
              <p className="text-[10px] text-slate-500">
                {k === 'all' ? 'Appears in every message centre' : 'Private to the person you pick'}
              </p>
            </button>
          ))}
        </div>

        {audience === 'user' && (
          <div>
            {chosen ? (
              <div className="flex items-center gap-2 rounded-lg border border-neon-lime/30 bg-neon-lime/[0.08] px-2.5 py-2">
                <IconBell size={13} className="text-neon-lime" />
                <span className="text-[12px] font-bold text-white">{chosen.username}</span>
                <button type="button" onClick={() => { setChosen(null); setConfirmed(false) }} className="ml-auto text-[11px] text-slate-400 hover:text-white">
                  change
                </button>
              </div>
            ) : (
              <>
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Find a player by username…"
                  className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600"
                />
                {hits.length > 0 && (
                  <div className="mt-1 space-y-1">
                    {hits.map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => { setChosen(h); setHits([]); setQuery('') }}
                        className="block w-full rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-left text-[11.5px] text-white hover:border-neon-lime/40"
                      >
                        {h.username}
                        {h.display_name && <span className="ml-1.5 text-slate-500">{h.display_name}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <label className="block">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Title</span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={80}
            placeholder="e.g. Withdrawals are paused for an hour"
            className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600"
          />
        </label>

        <label className="block">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Message</span>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={3}
            maxLength={600}
            placeholder="Say what happened and what the player should do."
            className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600"
          />
          <span className="mt-0.5 block text-right text-[10px] text-slate-600">{body.length}/600</span>
        </label>

        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Tone</span>
            <select
              value={tone}
              onChange={(e) => setTone(e.target.value as typeof tone)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[12px] text-white"
            >
              <option value="info">Notice</option>
              <option value="success">Good news</option>
              <option value="warning">Important</option>
              <option value="urgent">Urgent</option>
            </select>
          </label>
          <label className="block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
              Hide after (hours, optional)
            </span>
            <input
              value={expiresHours}
              onChange={(e) => setExpiresHours(e.target.value.replace(/[^0-9]/g, ''))}
              placeholder="e.g. 24"
              className="num mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600"
            />
          </label>
        </div>

        {audience === 'user' && chosen && (
          <label className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-2.5 py-2">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span className="text-[11px] leading-relaxed text-amber-100/90">
              Confirm this is a private message to <b>{chosen.username}</b>, not a broadcast.
            </span>
          </label>
        )}

        {note && (
          <p className={`rounded-lg px-2.5 py-2 text-[11.5px] ${
            /could not|give it|write the|choose the|tick/i.test(note)
              ? 'border border-rose-500/30 bg-rose-500/10 text-rose-200'
              : 'border border-neon-lime/30 bg-neon-lime/10 text-neon-lime'
          }`}>
            {note}
          </p>
        )}

        <button
          type="button"
          onClick={() => void send()}
          disabled={busy}
          className="btn-primary w-full !py-2.5 !text-[12.5px] disabled:opacity-50"
        >
          {audience === 'all' ? 'Send to everyone' : `Send to ${chosen?.username ?? 'one player'}`}
        </button>
      </div>

      <div className="mb-1.5 flex items-center gap-2 px-1">
        <h2 className="text-[12px] font-black text-white">Sent</h2>
        <button type="button" onClick={() => void load()} className="ml-auto text-[11px] text-slate-400 hover:text-white">Refresh</button>
      </div>

      {error && (
        <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-[11.5px] text-rose-200">{error}</div>
      )}
      {loading && <p className="py-6 text-center text-[12px] text-slate-500">Loading…</p>}

      <div className="space-y-1.5">
        {log.map((row) => (
          <div key={row.id} className={`rounded-xl border px-3 py-2 ${row.withdrawn_at ? 'border-white/[0.06] bg-white/[0.01] opacity-60' : 'border-white/10 bg-white/[0.02]'}`}>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={`rounded px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider ${
                row.audience === 'all' ? 'bg-sky-500/20 text-sky-300' : 'bg-violet-500/20 text-violet-300'
              }`}>
                {row.audience === 'all' ? 'everyone' : row.username ?? 'one player'}
              </span>
              <span className="truncate text-[12px] font-bold text-white">{row.title}</span>
              {row.withdrawn_at && <span className="text-[10px] text-rose-300">withdrawn</span>}
              <span className="ml-auto text-[10px] text-slate-500">{timeAgo(Date.parse(row.created_at))}</span>
            </div>
            <p className="mt-0.5 line-clamp-1 text-[11px] text-slate-400">{row.body}</p>
            <div className="mt-1 flex items-center gap-3 text-[10px] text-slate-500">
              <span className="flex items-center gap-1"><IconBell size={9} /> {row.read_count} read</span>
              <span>{row.recipients} reached</span>
              {!row.withdrawn_at && (
                <button
                  type="button"
                  onClick={() => void withdraw(row)}
                  disabled={busy}
                  className="ml-auto flex items-center gap-1 text-rose-300 hover:text-rose-200 disabled:opacity-50"
                >
                  <IconClose size={9} /> withdraw
                </button>
              )}
            </div>
          </div>
        ))}
        {!loading && log.length === 0 && (
          <p className="py-8 text-center text-[12px] text-slate-500">Nothing sent yet.</p>
        )}
      </div>

      <p className="mt-4 flex items-start gap-1.5 px-1 text-[10px] leading-relaxed text-slate-600">
        <IconShield size={11} className="mt-px shrink-0" />
        A withdrawn message disappears for players but stays in this log with its read count.
      </p>
    </div>
  )
}
