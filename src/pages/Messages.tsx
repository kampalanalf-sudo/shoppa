// src/pages/Messages.tsx
//
// The player's messages: broadcasts from management, and anything sent to them
// personally.
//
// WHY THIS IS A PAGE AND NOT A TOAST
//
// A broadcast is sometimes "free spins tonight" and sometimes "withdrawals are
// paused while we fix the payout rail". The second kind has to survive being
// missed for an hour, so a message is a thing with a persistent state — read or
// unread — rather than a notification that disappears. The bell in the header is
// only a pointer to this page.
//
// Marking as read is deliberate: messages are marked read when this page is open
// and the reader has actually reached them, not on arrival of the list. A player
// who taps the bell and closes it again has not read anything, and a badge that
// cleared anyway would hide a message they never saw.
import React, { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { timeAgo } from '../lib/format'
import { sfx } from '../lib/sound'
import { IconBolt, IconCheck, IconChevronLeft, IconShield } from '../components/Icons'

export type PlayerMessage = {
  id: string
  title: string
  body: string
  tone: 'info' | 'success' | 'warning' | 'urgent'
  link: string | null
  created_at: string
  read_at: string | null
}

/**
 * Tone is colour + shape, never colour alone.
 *
 * A red border and a red title are indistinguishable to someone who cannot tell
 * red from green, and "withdrawals are blocked" is exactly the message that must
 * not be missed.
 */
const TONE: Record<PlayerMessage['tone'], { ring: string; text: string; label: string; glyph: string }> = {
  info: { ring: 'border-sky-500/30 bg-sky-500/[0.06]', text: 'text-sky-200', label: 'Notice', glyph: '•' },
  success: { ring: 'border-emerald-500/30 bg-emerald-500/[0.06]', text: 'text-emerald-200', label: 'Good news', glyph: '✓' },
  warning: { ring: 'border-amber-500/35 bg-amber-500/[0.07]', text: 'text-amber-200', label: 'Important', glyph: '!' },
  urgent: { ring: 'border-rose-500/40 bg-rose-500/[0.08]', text: 'text-rose-200', label: 'Urgent', glyph: '!!' },
}

export async function myMessages(): Promise<{ messages: PlayerMessage[]; unread: number }> {
  if (!supabase) return { messages: [], unread: 0 }
  const { data, error } = await supabase.rpc('my_messages')
  if (error || !data) return { messages: [], unread: 0 }
  const body = data as { messages?: PlayerMessage[]; unread?: number }
  return { messages: body.messages ?? [], unread: Number(body.unread ?? 0) }
}

export async function myUnreadCount(): Promise<number> {
  if (!supabase) return 0
  const { data, error } = await supabase.rpc('my_unread_messages')
  if (error) return 0
  return Number(data ?? 0)
}

export async function markMessageRead(id: string): Promise<void> {
  if (!supabase) return
  await supabase.rpc('mark_message_read', { p_id: id })
}

export async function markAllRead(): Promise<void> {
  if (!supabase) return
  await supabase.rpc('mark_all_messages_read')
}

export function Messages({ onBack }: { onBack: () => void }) {
  const { profile } = useAuth()
  const [rows, setRows] = useState<PlayerMessage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState<string | null>(null)

  const load = useCallback(async () => {
    const { messages } = await myMessages()
    setRows(messages)
  }, [])

  useEffect(() => { void load() }, [load])

  useEffect(() => {
    if (!profile) return
    void load()
  }, [profile, load])

  const open = async (m: PlayerMessage) => {
    sfx.click()
    setOpened((cur) => (cur === m.id ? null : m.id))
    if (!m.read_at) {
      // Mark read only once it is actually on screen — see the note at the top.
      await markMessageRead(m.id)
      setRows((cur) => cur?.map((r) => (r.id === m.id ? { ...r, read_at: new Date().toISOString() } : r)) ?? cur)
    }
  }

  const readAll = async () => {
    sfx.click()
    await markAllRead()
    setRows((cur) => cur?.map((r) => ({ ...r, read_at: r.read_at ?? new Date().toISOString() })) ?? cur)
  }

  const unread = rows?.filter((r) => !r.read_at).length ?? 0

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pb-24 pt-3">
      <div className="mb-3 flex items-center gap-2">
        <button type="button" onClick={onBack} className="grid h-9 w-9 place-items-center rounded-full text-slate-400 transition hover:bg-white/5 hover:text-white">
          <IconChevronLeft size={18} />
        </button>
        <div className="min-w-0">
          <h1 className="text-[15px] font-black text-white">Messages</h1>
          <p className="text-[11px] text-slate-500">
            {unread > 0 ? `${unread} unread` : 'All caught up'}
          </p>
        </div>
        {unread > 0 && (
          <button type="button" onClick={() => void readAll()} className="btn-ghost ml-auto !py-1.5 !text-[11.5px]">
            Mark all read
          </button>
        )}
      </div>

      {rows === null && (
        <p className="px-3 py-8 text-center text-[12px] text-slate-500">Loading…</p>
      )}

      {rows?.length === 0 && (
        <div className="panel px-4 py-10 text-center">
          <p className="text-[13px] font-bold text-white">No messages yet</p>
          <p className="mt-1 text-[11.5px] text-slate-500">
            Offers, results and account notices from FloatBet appear here.
          </p>
        </div>
      )}

      <div className="space-y-2">
        {(rows ?? []).map((m) => {
          const tone = TONE[m.tone] ?? TONE.info
          const isOpen = opened === m.id
          const isUnread = !m.read_at
          return (
            <div
              key={m.id}
              className={`rounded-xl border px-3 py-2.5 transition ${tone.ring} ${
                isUnread ? 'shadow-[0_0_0_1px_rgba(255,255,255,0.06)]' : 'opacity-80'
              }`}
            >
              <button type="button" onClick={() => void open(m)} className="w-full text-left">
                <div className="flex items-start gap-2">
                  <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full bg-white/10 text-[9px] font-black ${tone.text}`}>
                    {tone.glyph}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className={`truncate text-[12.5px] font-bold ${isUnread ? 'text-white' : 'text-slate-300'}`}>
                        {m.title}
                      </p>
                      {isUnread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-neon-lime" />}
                    </div>
                    <p className={`text-[10px] uppercase tracking-wider ${tone.text} opacity-70`}>
                      {tone.label} · {timeAgo(Date.parse(m.created_at))}
                    </p>
                    {!isOpen && (
                      <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-slate-400">{m.body}</p>
                    )}
                  </div>
                </div>
              </button>

              {isOpen && (
                <div className="mt-2 border-t border-white/[0.07] pt-2">
                  <p className="whitespace-pre-wrap text-[12px] leading-relaxed text-slate-200">{m.body}</p>
                  {m.link && (
                    <a
                      href={m.link}
                      onClick={() => sfx.click()}
                      className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-neon-lime/30 bg-neon-lime/10 px-2.5 py-1.5 text-[11.5px] font-bold text-neon-lime"
                    >
                      <IconBolt size={12} /> Open
                    </a>
                  )}
                  <p className="mt-2 flex items-center gap-1 text-[10px] text-slate-500">
                    {m.read_at ? <><IconCheck size={10} /> Read</> : <><IconShield size={10} /> Marked read just now</>}
                  </p>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {error && <p className="mt-3 text-center text-[11.5px] text-rose-300">{error}</p>}
    </div>
  )
}
