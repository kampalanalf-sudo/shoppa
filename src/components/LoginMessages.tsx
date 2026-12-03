// src/components/LoginMessages.tsx
//
// A message that greets the player the moment they sign in.
//
// WHY THIS EXISTS SEPARATELY FROM THE MESSAGE CENTRE
//
// The message centre requires the player to notice a bell and tap it. That is
// right for "free spins tonight" — an offer can wait. It is wrong for "withdrawals
// are paused while we fix the payout rail" or "your account needs attention",
// because the player who never notices is the one who finds out at the worst
// possible moment, from a failed withdrawal.
//
// So this shows ONCE, on the first render after sign-in, and only when something
// is unread. It is deliberately not a repeating popup: a modal that appears on
// every visit is dismissed without reading, which teaches people to ignore the
// exact channel reserved for things that matter.
//
// WHAT MAKES IT SAFE TO SHOW AT LOGIN
//
// It reads `my_messages()`, which is already filtered server-side by audience:
//   - a broadcast ('all') reaches everyone
//   - a direct message ('user') only ever reaches the one player it names
// The function runs as security definer with the caller's own id, so there is no
// parameter a client could use to ask for somebody else's mail. A screen that
// could be pointed at another player would be a privacy hole dressed as a feature.
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { sfx } from '../lib/sound'
import { IconBell, IconCheck, IconClose } from './Icons'
import type { PlayerMessage } from '../pages/Messages'

/** Shown in the login panel. Newest first, unread first, capped so it cannot fill the screen. */
const MAX_ON_LOGIN = 3

const TONE_STYLES: Record<PlayerMessage['tone'], { ring: string; text: string; label: string }> = {
  info: { ring: 'border-sky-500/30 bg-sky-500/[0.07]', text: 'text-sky-200', label: 'Notice' },
  success: { ring: 'border-emerald-500/30 bg-emerald-500/[0.07]', text: 'text-emerald-200', label: 'Good news' },
  warning: { ring: 'border-amber-500/35 bg-amber-500/[0.08]', text: 'text-amber-200', label: 'Important' },
  urgent: { ring: 'border-rose-500/40 bg-rose-500/[0.10]', text: 'text-rose-200', label: 'Urgent' },
}

/**
 * The login greeting.
 *
 * `onOpenAll` takes the player to the message centre, which is where anything
 * beyond the first few lives. The panel never pretends to be the whole inbox —
 * "2 more messages" with a way to reach them is honest; silently truncating is not.
 */
export function LoginMessages({ onOpenAll }: { onOpenAll: () => void }) {
  const { user, ready } = useAuth()

  const [rows, setRows] = useState<PlayerMessage[] | null>(null)
  const [unread, setUnread] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [busy, setBusy] = useState(false)

  /*
   * Shown once per sign-in, not once per page load.
   *
   * The key is the user id, so switching accounts shows their messages and
   * reloading the page does not re-show something already dismissed. It is
   * sessionStorage rather than localStorage because the next day's session should
   * see the next day's notice — a message dismissed last week must not be hidden
   * forever by a stale flag.
   */
  const key = user?.id ? `fb.loginmsgs.${user.id}` : null

  const load = useCallback(async () => {
    if (!supabase) return
    const { data, error } = await supabase.rpc('my_messages')
    if (error || !data) return
    const body = data as { messages?: PlayerMessage[]; unread?: number }
    setRows(body.messages ?? [])
    setUnread(Number(body.unread ?? 0))
  }, [])

  useEffect(() => {
    if (!ready || !user) return
    if (key) {
      try {
        if (sessionStorage.getItem(key) === 'seen') setDismissed(true)
      } catch {
        /* private mode: no sessionStorage. Showing is the safer failure. */
      }
    }
    void load()
  }, [ready, user, key, load])

  /*
   * Catch messages that arrive DURING a session.
   *
   * A broadcast sent while somebody is playing should reach them without a
   * reload — that is the whole point of "as soon as any player logs in" plus the
   * moments after. Polling is deliberately slow: this is a greeting, not a chat.
   */
  useEffect(() => {
    if (!user) return
    let live = true
    const tick = async () => {
      if (document.visibilityState !== 'visible') return
      const { data } = (await supabase?.rpc('my_unread_messages')) ?? { data: null }
      if (live && Number(data ?? 0) > unread) void load()
    }
    const timer = setInterval(() => void tick(), 60_000)
    return () => { live = false; clearInterval(timer) }
  }, [user, unread, load])

  const dismiss = async () => {
    sfx.click()
    setDismissed(true)
    if (key) {
      try { sessionStorage.setItem(key, 'seen') } catch { /* noop */ }
    }
    // Dismissing the panel means "I have seen these". Marking them read here is
    // what clears the bell, and it matches what the player just did — they read it.
    if (!supabase) return
    setBusy(true)
    try {
      await supabase.rpc('mark_all_messages_read')
    } finally {
      setBusy(false)
    }
  }

  const shown = useMemo(() => {
    if (!rows) return []
    const unreadRows = rows.filter((r) => !r.read_at)
    return (unreadRows.length ? unreadRows : rows).slice(0, MAX_ON_LOGIN)
  }, [rows])

  // Nothing to say, already dismissed, or not signed in.
  if (!ready || !user || dismissed || unread === 0 || shown.length === 0) return null

  const remaining = Math.max(0, (rows?.filter((r) => !r.read_at).length ?? 0) - shown.length)

  return (
    <div className="fixed inset-0 z-[45] grid place-items-center bg-black/60 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-white/10 bg-ink-900 shadow-2xl">
        <div className="flex items-center gap-2 border-b border-white/[0.07] px-4 py-3">
          <span className="grid h-6 w-6 place-items-center rounded-full bg-neon-lime/15 text-neon-lime">
            <IconBell size={13} />
          </span>
          <div className="min-w-0">
            <p className="text-[13px] font-black text-white">
              {unread === 1 ? 'You have a message' : `You have ${unread} messages`}
            </p>
            <p className="text-[10.5px] text-slate-500">From FloatBet</p>
          </div>
          <button
            type="button"
            onClick={() => void dismiss()}
            disabled={busy}
            aria-label="Dismiss"
            className="ml-auto grid h-7 w-7 place-items-center rounded-full text-slate-400 transition hover:bg-white/5 hover:text-white"
          >
            <IconClose size={14} />
          </button>
        </div>

        <div className="max-h-[60vh] space-y-2 overflow-y-auto px-4 py-3">
          {shown.map((m) => {
            const tone = TONE_STYLES[m.tone] ?? TONE_STYLES.info
            return (
              <div key={m.id} className={`rounded-xl border px-3 py-2.5 ${tone.ring}`}>
                <p className="text-[12.5px] font-bold text-white">{m.title}</p>
                <p className={`text-[9.5px] font-bold uppercase tracking-wider ${tone.text} opacity-80`}>
                  {tone.label}
                </p>
                <p className="mt-1 whitespace-pre-wrap text-[11.5px] leading-relaxed text-slate-300">
                  {m.body}
                </p>
                {m.link && (
                  <a
                    href={m.link}
                    onClick={() => void dismiss()}
                    className="mt-1.5 inline-block text-[11px] font-bold text-neon-lime underline"
                  >
                    Open
                  </a>
                )}
              </div>
            )
          })}

          {remaining > 0 && (
            <button
              type="button"
              onClick={() => { void dismiss(); onOpenAll() }}
              className="w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[11.5px] font-bold text-slate-300 transition hover:border-white/20 hover:text-white"
            >
              Read {remaining} more in your messages
            </button>
          )}
        </div>

        <div className="border-t border-white/[0.07] px-4 py-3">
          <button
            type="button"
            onClick={() => void dismiss()}
            disabled={busy}
            className="btn-primary flex w-full items-center justify-center gap-1.5 !py-2.5 !text-[12.5px] disabled:opacity-50"
          >
            <IconCheck size={13} /> {busy ? 'Saving…' : 'Got it'}
          </button>
        </div>
      </div>
    </div>
  )
}
