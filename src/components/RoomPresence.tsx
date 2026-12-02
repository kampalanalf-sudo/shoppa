import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '../lib/auth'
import {
  onRainShare, pendingRains, roomSeats, enterRoom, leaveRoom, myRainShares,
  claimRain, floatRoom, myRainAllowance, type Seat, type RainAllowance,
} from '../lib/room'
import { money } from '../lib/format'
import { sfx } from '../lib/sound'
import { IconClose, IconUser, IconBolt } from './Icons'

/**
 * The people in the room, and the button that pays all of them.
 *
 * WHY A SEPARATE PANEL FROM THE MESSAGES
 *
 * "Float the room" is the one thing in here that spends a lot of money at once,
 * and it spends it on people the sender can see. Putting the roster in a strip
 * above the rain button is what makes "everyone" mean something concrete: you
 * are looking at the exact list that will be split, and the amount per person is
 * shown BEFORE the tap.
 *
 * The list is the SERVER's (`room_seats`), not a client-side guess. A player
 * cannot show up here without a live seat, and a stale seat is not counted —
 * see 0035 for why that distinction decides who gets paid.
 */
export function RoomPresence({
  onOpenDm,
  onRain,
}: {
  onOpenDm: (seat: Seat) => void
  onRain?: () => void
}) {
  const { user } = useAuth()
  const [seats, setSeats] = useState<Seat[]>([])
  const [expanded, setExpanded] = useState(false)
  const [pending, setPending] = useState({ count: 0, total_px: 0 })
  const [shares, setShares] = useState<{ rain_id: string; amount_px: number }[]>([])
  const [allowance, setAllowance] = useState<RainAllowance | null>(null)
  const [busy, setBusy] = useState(false)

  /** Seats have to be refreshed on a timer: the TTL is what makes them real. */
  const refresh = useCallback(async () => {
    const [roster, p, s, a] = await Promise.all([
      roomSeats('lobby'), pendingRains(), myRainShares(), myRainAllowance(),
    ])
    setSeats(roster)
    setPending(p)
    setShares(s)
    setAllowance(a)
  }, [])

  useEffect(() => {
    if (!user) return
    let alive = true
    const beat = () => {
      if (!alive) return
      void enterRoom('lobby').catch(() => null)
      void refresh()
    }
    beat()
    // A third of the server TTL, so a heartbeat is never the thing that lapses.
    const t = window.setInterval(beat, 30_000)
    return () => {
      alive = false
      window.clearInterval(t)
      // Give the seat back so a closed tab stops being a recipient at once.
      void leaveRoom('lobby')
    }
  }, [user, refresh])

  useEffect(() => {
    if (!user) return
    return onRainShare(user.id, () => {
      sfx.win()
      void refresh()
    })
  }, [user, refresh])

  const others = useMemo(() => seats.filter((s) => s.user_id !== user?.id), [seats, user])

  const collect = async (rainId: string) => {
    setBusy(true)
    try {
      const after = await claimRain(rainId)
      sfx.bigwin()
      setPending((p) => ({ count: Math.max(0, p.count - 1), total_px: Math.max(0, p.total_px - Number(shares.find((x) => x.rain_id === rainId)?.amount_px ?? 0)) }))
      void after
      await refresh()
    } catch {
      /* the share was already collected on another device; a refresh settles it */
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="border-b border-white/[0.07] bg-white/[0.02]">
      {/* uncollected rain */}
      {pending.count > 0 && (
        <div className="space-y-1 border-b border-gold/20 bg-gold/[0.08] px-3 py-1.5">
          <p className="text-[10.5px] font-bold text-gold">
            ☔ {money(pending.total_px)} in rain waiting for you
          </p>
          <div className="flex flex-wrap gap-1">
            {shares.map((s) => (
              <button
                key={s.rain_id}
                type="button"
                disabled={busy}
                onClick={() => void collect(s.rain_id)}
                className="rounded-md bg-gold px-2 py-0.5 text-[10px] font-black text-ink-950 disabled:opacity-50"
              >
                Collect {money(s.amount_px)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/*
        The allowance, shown only once it starts to matter. A player who can
        receive their full daily amount does not need a number in their face; one
        who is halfway through does, before a rain lands they cannot collect.
      */}
      {allowance && allowance.cap_px > 0 && allowance.left_px < allowance.cap_px && (
        <div className={`px-3 py-1 text-[9.5px] ${
          allowance.left_px === 0 ? 'bg-amber-500/10 text-amber-300' : 'text-slate-500'
        }`}>
          {allowance.left_px === 0
            ? 'You have reached today\'s limit for receiving floats. It resets on a rolling 24 hours.'
            : `You can still receive ${money(allowance.left_px)} of floats today.`}
        </div>
      )}

      {/* who is here */}
      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <span className="flex items-center gap-1 text-[10.5px] font-bold text-emerald-400">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          {seats.length} in the room
        </span>
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="ml-auto text-[10px] font-bold text-slate-500 hover:text-white"
        >
          {expanded ? 'hide' : 'who?'}
        </button>
        {onRain && (
          <button
            type="button"
            onClick={onRain}
            className="rounded-md bg-neon-cyan/15 px-2 py-0.5 text-[10px] font-black uppercase text-neon-cyan hover:bg-neon-cyan/25"
          >
            float room
          </button>
        )}
      </div>

      {expanded && (
        <div className="max-h-[132px] space-y-0.5 overflow-y-auto px-2 pb-1.5">
          {seats.length === 0 && (
            <p className="px-1 py-1 text-[10.5px] text-slate-600">
              Nobody yet — this list is what "the room" means when you float it.
            </p>
          )}
          {others.map((s) => (
            <button
              key={s.user_id}
              type="button"
              onClick={() => onOpenDm(s)}
              className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left hover:bg-white/[0.06]"
              title={`Message ${s.username}`}
            >
              <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-white/10 text-[10px] text-slate-300">
                {s.username.slice(0, 1).toUpperCase()}
              </span>
              <span className="flex-1 truncate text-[11px] text-slate-300">{s.username}</span>
              <IconBolt size={10} className="text-slate-600" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * The rain composer.
 *
 * It shows the per-person amount as you type, because that is the number the
 * player actually cares about ("50,000 each"), and it shows what the remainder
 * does. The division shown here is a PREVIEW; the server divides again inside
 * the transaction, and its answer is the one that pays. If the room changes
 * between the preview and the tap the server is right and this is stale — which
 * is why the result screen reports the server's numbers, not the preview's.
 */
export function RainComposer({
  seats,
  balance,
  onDone,
  onClose,
}: {
  seats: number
  balance: number
  onDone: () => void
  onClose: () => void
}) {
  const [total, setTotal] = useState(20000)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ seats: number; share_px: number; change_px: number } | null>(null)

  const recipients = Math.max(0, seats)
  const share = recipients > 0 ? Math.floor(total / recipients) : 0
  const change = recipients > 0 ? total - share * recipients : 0
  const affordable = total > 0 && total <= balance && recipients > 0

  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await floatRoom(total, note)
      setDone({ seats: r.seats, share_px: r.share_px, change_px: r.change_px })
      sfx.bigwin()
      onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="border-t border-neon-cyan/25 bg-neon-cyan/[0.07] px-3 py-2.5">
        <p className="text-center text-[12px] font-black text-neon-cyan">
          🌧 {money(done.share_px)} to each of {done.seats}
        </p>
        {done.change_px > 0 && (
          <p className="mt-0.5 text-center text-[10px] text-slate-400">
            {money(done.change_px)} came back to you — it did not divide evenly.
          </p>
        )}
        <button
          type="button"
          onClick={onClose}
          className="mt-1.5 w-full rounded-lg border border-white/15 py-1.5 text-[11px] font-bold text-slate-300"
        >
          Done
        </button>
      </div>
    )
  }

  return (
    <div className="border-t border-neon-cyan/25 bg-neon-cyan/[0.05] px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between">
        <p className="text-[11px] font-bold text-neon-cyan">Float the room</p>
        <button type="button" onClick={onClose} className="text-slate-500 hover:text-white">
          <IconClose size={13} />
        </button>
      </div>

      <div className="mb-1.5 flex gap-1">
        {[10000, 20000, 50000, 100000].map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => setTotal(v)}
            className={`num flex-1 rounded-md border px-1 py-1 text-[10.5px] font-bold ${
              total === v ? 'border-neon-cyan bg-neon-cyan/20 text-neon-cyan' : 'border-white/10 text-slate-400'
            }`}
          >
            {money(v)}
          </button>
        ))}
      </div>

      <input
        inputMode="numeric"
        value={total}
        onChange={(e) => setTotal(Math.max(0, Math.round(Number(e.target.value.replace(/[^0-9]/g, '')) || 0)))}
        className="num field mb-1.5 !py-1.5 text-center !text-[13px] font-bold"
      />

      {/* the number that actually matters */}
      <div className="mb-1.5 rounded-lg bg-black/20 px-2 py-1.5 text-center">
        {recipients === 0 ? (
          <p className="text-[11px] text-amber-300">Nobody else is here — there is nobody to float.</p>
        ) : (
          <>
            <p className="num text-[15px] font-black text-white">{money(share)}</p>
            <p className="text-[9.5px] text-slate-400">
              each, to {recipients} {recipients === 1 ? 'player' : 'players'}
              {change > 0 ? ` · ${money(change)} stays with you` : ''}
            </p>
          </>
        )}
      </div>

      <input
        value={note}
        onChange={(e) => setNote(e.target.value.slice(0, 140))}
        placeholder="Say something (optional)"
        className="field mb-1.5 !py-1.5 !text-[11.5px]"
      />

      {error && <p className="mb-1 text-[10.5px] text-rose-300">{error}</p>}

      <button
        type="button"
        onClick={() => void go()}
        disabled={busy || !affordable}
        className="w-full rounded-lg bg-neon-cyan py-2 text-[12px] font-black text-ink-950 disabled:opacity-40"
      >
        {recipients === 0
          ? 'Nobody to float'
          : total > balance
            ? 'Not enough balance'
            : busy
              ? 'Floating…'
              : `Float ${money(total)}`}
      </button>
      <p className="mt-1 text-center text-[9px] text-slate-600">
        Real money. {recipients > 0 ? `${money(share)} each` : '—'} · they collect it from the room.
      </p>
    </div>
  )
}

/** A one-line summary of who is online, for the dock badge. */
export function useRoomCount(): number {
  const { user } = useAuth()
  const [n, setN] = useState(0)
  useEffect(() => {
    if (!user) return
    let alive = true
    const load = () => void roomSeats('lobby').then((s) => alive && setN(s.length))
    load()
    const t = window.setInterval(load, 30_000)
    return () => {
      alive = false
      window.clearInterval(t)
    }
  }, [user])
  return n
}

/** Kept for the roster header: a seat's initial, so the list reads as people. */
export function SeatAvatar({ seat }: { seat: Seat }) {
  return seat.avatar_url ? (
    <img src={seat.avatar_url} alt="" className="h-5 w-5 rounded-full object-cover" />
  ) : (
    <IconUser size={11} className="text-slate-500" />
  )
}
