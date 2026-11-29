import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'
import { money } from '../lib/format'
import { sfx } from '../lib/sound'
import {
  dmMessages, markDmRead, myDms, onDmMessage, openDm, sendDm,
  type DmMessage, type DmThread,
} from '../lib/room'
import { IconClose, IconBolt } from './Icons'

/**
 * The private line: one player to one player.
 *
 * What makes this different from the room is not the layout, it is the policy.
 * Every message here is readable only by the two people in the thread — enforced
 * by row-level security on `dm_messages`, not by this component choosing not to
 * render it. A player who opens devtools finds an empty result, because Postgres
 * refuses the rows rather than the UI hiding them.
 *
 * A gift can be attached to a message, so money appears inside the conversation
 * it was sent in. The gift itself still moves through `send_gift`; this screen
 * never touches a wallet.
 */
export function DmPanel({
  onClose,
  withUser,
}: {
  onClose: () => void
  /** Open straight into a conversation with this player, instead of the inbox. */
  withUser?: { user_id: string; username: string; avatar_url: string | null } | null
}) {
  const { user, configured } = useAuth()
  const [threads, setThreads] = useState<DmThread[]>([])
  const [active, setActive] = useState<DmThread | null>(null)
  const [msgs, setMsgs] = useState<DmMessage[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement>(null)

  const loadInbox = useCallback(async () => {
    setThreads(await myDms())
  }, [])

  useEffect(() => { void loadInbox() }, [loadInbox])

  /*
   * Tapping a seat should land in the conversation, not in an empty inbox with
   * one row to tap. The thread is opened through the RPC so the pair is created
   * if it does not exist yet, and the same row comes back if it does.
   */
  useEffect(() => {
    if (!withUser) return
    let alive = true
    void openDm(withUser.user_id)
      .then((id) => {
        if (!alive) return
        setActive({
          thread_id: id,
          other_id: withUser.user_id,
          username: withUser.username,
          avatar_url: withUser.avatar_url,
          last_body: null,
          last_at: new Date().toISOString(),
          unread: 0,
        })
      })
      .catch((e) => alive && setError((e as Error).message))
    return () => { alive = false }
  }, [withUser])

  // Open a conversation and listen to it.
  useEffect(() => {
    if (!active) return
    let alive = true
    void dmMessages(active.thread_id).then((m) => { if (alive) setMsgs(m) })
    void markDmRead(active.thread_id).then(() => void loadInbox())
    const off = onDmMessage(active.thread_id, (row) => {
      setMsgs((m) => (m.some((x) => x.id === row.id) ? m : [...m, row]))
      void markDmRead(active.thread_id).then(() => void loadInbox())
    })
    return () => { alive = false; off() }
  }, [active, loadInbox])

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })
  }, [msgs.length])

  const send = async () => {
    const body = text.trim()
    if (!body || !user || !active) return
    setBusy(true)
    setError(null)
    setText('')
    try {
      await sendDm(active.thread_id, user.id, body)
      sfx.click()
    } catch (e) {
      setError((e as Error).message)
      setText(body)
    } finally {
      setBusy(false)
    }
  }

  const gift = async (amount: number) => {
    if (!user || !active || !supabase) return
    setBusy(true)
    setError(null)
    try {
      const { error: err } = await supabase.rpc('send_gift', {
        p_recipient: active.other_id,
        p_amount_px: amount,
        p_note: null,
      })
      if (err) throw new Error(err.message)
      // announce it in the conversation, with the gift attached, so the message
      // and the money are one thing rather than a message about money
      const { data } = await supabase
        .from('gifts')
        .select('id')
        .eq('sender_id', user.id)
        .eq('recipient_id', active.other_id)
        .eq('amount_px', amount)
        .order('created_at', { ascending: false })
        .limit(1)
      await sendDm(active.thread_id, user.id, `🎁 sent you ${money(amount)}`, data?.[0]?.id)
      sfx.win()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <div className="flex h-[92vh] w-full max-w-[460px] animate-popIn flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-ink-850/98 shadow-pop sm:h-[80vh] sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-white/[0.07] px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            {active && (
              <button
                type="button"
                onClick={() => { setActive(null); setMsgs([]) }}
                className="text-[11px] font-bold text-slate-500 hover:text-white"
              >
                ←
              </button>
            )}
            <span className="text-[13px] font-bold text-white">
              {active ? active.username : 'Messages'}
            </span>
            {active && (
              <span className="chip !px-2 !py-0.5 !text-[9px] normal-case tracking-normal">
                private
              </span>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-500 hover:text-white">
            <IconClose size={16} />
          </button>
        </div>

        {!active ? (
          <div className="flex-1 overflow-y-auto">
            {!configured && (
              <p className="py-10 text-center text-[12px] text-slate-600">Messaging needs the backend configured.</p>
            )}
            {configured && threads.length === 0 && (
              <p className="py-10 text-center text-[12px] text-slate-600">
                No conversations yet. Tap somebody in the room to start one.
              </p>
            )}
            {threads.map((t) => (
              <button
                key={t.thread_id}
                type="button"
                onClick={() => setActive(t)}
                className="flex w-full items-center gap-2 border-b border-white/[0.05] px-3.5 py-2.5 text-left hover:bg-white/[0.04]"
              >
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-white/10 text-[11px] font-bold text-slate-300">
                  {t.username.slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    <span className="truncate text-[12px] font-bold text-white">{t.username}</span>
                    {t.unread > 0 && (
                      <span className="rounded-full bg-neon-lime px-1.5 text-[9px] font-black text-ink-950">
                        {t.unread}
                      </span>
                    )}
                  </span>
                  <span className="block truncate text-[10.5px] text-slate-500">
                    {t.last_body ?? '—'}
                  </span>
                </span>
                <span className="shrink-0 text-[9px] text-slate-600">
                  {new Date(t.last_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <>
            <div ref={scroller} className="flex-1 space-y-2 overflow-y-auto px-3.5 py-3">
              {msgs.length === 0 && (
                <p className="py-10 text-center text-[11.5px] text-slate-600">
                  No messages yet. Only you and {active.username} can read this.
                </p>
              )}
              {msgs.map((m) => {
                const mine = m.sender_id === user?.id
                return (
                  <div key={m.id} className={`text-[12.5px] leading-relaxed ${mine ? 'text-right' : ''}`}>
                    <div className={`inline-flex max-w-[85%] flex-col ${mine ? 'items-end' : 'items-start'}`}>
                      <p className={`rounded-xl px-2.5 py-1.5 text-left ${
                        mine ? 'bg-neon-lime/15 text-neon-lime' : 'bg-white/[0.05] text-slate-300'
                      }`}>
                        {m.body}
                      </p>
                      <span className="mt-0.5 text-[9px] text-slate-600">
                        {new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>

            {error && (
              <div className="border-t border-rose-500/20 bg-rose-500/10 px-3 py-1.5 text-[11px] text-rose-200">{error}</div>
            )}

            <div className="flex gap-1 border-t border-white/[0.07] px-2 py-1.5">
              <span className="self-center text-[9.5px] text-slate-600">gift:</span>
              {[1000, 5000].map((g) => (
                <button
                  key={g}
                  type="button"
                  disabled={busy}
                  onClick={() => void gift(g)}
                  className="rounded-md border border-gold/30 bg-gold/10 px-1.5 py-0.5 text-[10px] font-bold text-gold disabled:opacity-50"
                >
                  {money(g)}
                </button>
              ))}
            </div>

            <div className="flex gap-1.5 border-t border-white/[0.07] p-2.5">
              <input
                value={text}
                onChange={(e) => setText(e.target.value.slice(0, 1000))}
                onKeyDown={(e) => e.key === 'Enter' && void send()}
                placeholder="Message privately…"
                className="field !py-2 !text-[12px]"
              />
              <button
                type="button"
                onClick={() => void send()}
                disabled={busy || !text.trim()}
                className="btn-primary !px-3 !py-2 !text-[12px]"
              >
                <IconBolt size={13} />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** Open the line with somebody by id, for the "message" button on a seat. */
export async function startDmWith(otherId: string): Promise<string> {
  return openDm(otherId)
}
