// src/lib/room.ts
//
// The client side of the chat room: presence, floating the room, and the
// one-to-one line.
//
// The split of responsibility is deliberate and worth stating once:
//
//   * MONEY IS ALWAYS THE DATABASE'S. `float_room` decides who is in the room,
//     divides the total and takes the money. Nothing here computes a share or
//     sends an amount that reaches a wallet. This file's job is to ask.
//
//   * A CHAT MESSAGE IS NOT MONEY, so it goes straight to PostgREST and the RLS
//     policy decides who may post it. There is no server hop for a DM.
//
// Every function is null-safe on `supabase`, because the module is typed
// `SupabaseClient | null` and a build without a backend still renders the app.
import { supabase } from './supabase'

export type Seat = {
  user_id: string
  username: string
  avatar_url: string | null
  joined_at: string
}

export type RainResult = {
  rain: string
  seats: number
  share_px: number
  change_px: number
  total_px: number
  balance: number
}

export type PendingRains = { count: number; total_px: number }

/** How much this player may still receive today, and the ceiling it is measured against. */
export type RainAllowance = { cap_px: number; used_px: number; left_px: number }

export type DmThread = {
  thread_id: string
  other_id: string
  username: string
  avatar_url: string | null
  last_body: string | null
  last_at: string
  unread: number
}

export type DmMessage = {
  id: number
  thread_id: string
  sender_id: string
  body: string
  gift_id: string | null
  created_at: string
}

/** Take a seat, or keep the one you have alive. Returns the live seat count. */
export async function enterRoom(room = 'lobby'): Promise<{ seats: number; ttl_seconds: number }> {
  if (!supabase) return { seats: 0, ttl_seconds: 90 }
  const { data, error } = await supabase.rpc('enter_room', { p_room: room })
  if (error) throw new Error(error.message)
  const d = data as { seats?: number; ttl_seconds?: number } | null
  return { seats: Number(d?.seats ?? 0), ttl_seconds: Number(d?.ttl_seconds ?? 90) }
}

/** Give the seat back immediately, so a closed tab stops being a recipient. */
export async function leaveRoom(room = 'lobby'): Promise<void> {
  if (!supabase) return
  // Best-effort: a failure here costs a seat that expires on its own.
  await supabase.rpc('leave_room', { p_room: room })
}

/** Who the server considers to be in the room right now. */
export async function roomSeats(room = 'lobby'): Promise<Seat[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('room_seats', { p_room: room })
  if (error) return []
  return (data ?? []) as Seat[]
}

/**
 * Float the room: pay everyone seated an equal share of `totalPx`.
 *
 * The refusal messages here are the database's, verbatim, because they are
 * already written for a player ("nobody else is in the room right now").
 */
export async function floatRoom(totalPx: bigint | number, note?: string, room = 'lobby'): Promise<RainResult> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('float_room', {
    p_total_px: Number(totalPx),
    p_note: note?.trim() || null,
    p_room: room,
  })
  if (error) throw new Error(error.message)
  return data as RainResult
}

export async function claimRain(rainId: string): Promise<number> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('claim_rain', { p_rain: rainId })
  if (error) throw new Error(error.message)
  return Number(data ?? 0)
}

export async function pendingRains(): Promise<PendingRains> {
  if (!supabase) return { count: 0, total_px: 0 }
  const { data, error } = await supabase.rpc('my_pending_rains')
  if (error) return { count: 0, total_px: 0 }
  const d = data as { count?: number; total_px?: number } | null
  return { count: Number(d?.count ?? 0), total_px: Number(d?.total_px ?? 0) }
}

/**
 * The daily receiving allowance.
 *
 * Shown in the room BEFORE somebody floats it, because the alternative is a
 * player watching a rain land and then finding they cannot collect from it. The
 * cap is a laundering control, not a punishment, and a control that surprises
 * people reads as a bug.
 */
export async function myRainAllowance(): Promise<RainAllowance> {
  if (!supabase) return { cap_px: 0, used_px: 0, left_px: 0 }
  const { data, error } = await supabase.rpc('my_rain_allowance')
  if (error) return { cap_px: 0, used_px: 0, left_px: 0 }
  const d = data as { cap_px?: number; used_px?: number; left_px?: number } | null
  return {
    cap_px: Number(d?.cap_px ?? 0),
    used_px: Number(d?.used_px ?? 0),
    left_px: Number(d?.left_px ?? 0),
  }
}

/** Reclaim uncollected rain money. The sender's own safety valve. */
export async function refundRain(rainId: string): Promise<number> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('refund_rain', { p_rain: rainId })
  if (error) throw new Error(error.message)
  return Number(data ?? 0)
}

/** The uncollected shares themselves, for the collect button in the room. */
export async function myRainShares(): Promise<
  { rain_id: string; amount_px: number; created_at: string; note: string | null }[]
> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('rain_shares')
    .select('rain_id, amount_px, claimed_at, room_rains!inner(created_at, note, expires_at)')
    .is('claimed_at', null)
    .order('rain_id', { ascending: false })
    .limit(20)
  if (error || !data) return []
  return (data as unknown as {
    rain_id: string
    amount_px: number
    room_rains: { created_at: string; note: string | null; expires_at: string }
  }[])
    .filter((r) => new Date(r.room_rains.expires_at).getTime() > Date.now())
    .map((r) => ({
      rain_id: r.rain_id,
      amount_px: Number(r.amount_px),
      created_at: r.room_rains.created_at,
      note: r.room_rains.note,
    }))
}

// ------------------------------------------------------------ private line ---

export async function openDm(otherId: string): Promise<string> {
  if (!supabase) throw new Error('Backend is not configured.')
  const { data, error } = await supabase.rpc('open_dm', { p_other: otherId })
  if (error) throw new Error(error.message)
  return String(data)
}

export async function myDms(): Promise<DmThread[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('my_dms')
  if (error) return []
  return ((data ?? []) as DmThread[]).map((t) => ({ ...t, unread: Number(t.unread ?? 0) }))
}

export async function dmMessages(threadId: string, limit = 100): Promise<DmMessage[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('dm_messages')
    .select('id,thread_id,sender_id,body,gift_id,created_at')
    .eq('thread_id', threadId)
    .order('id', { ascending: false })
    .limit(limit)
  if (error || !data) return []
  return (data as DmMessage[]).reverse()
}

export async function sendDm(threadId: string, senderId: string, body: string, giftId?: string): Promise<void> {
  if (!supabase) throw new Error('Backend is not configured.')
  const text = body.trim()
  if (!text) return
  const { error } = await supabase
    .from('dm_messages')
    .insert({ thread_id: threadId, sender_id: senderId, body: text, gift_id: giftId ?? null })
  if (error) throw new Error(error.message)
}

export async function markDmRead(threadId: string): Promise<void> {
  if (!supabase) return
  await supabase.rpc('mark_dm_read', { p_thread: threadId })
}

/**
 * Subscribe to new messages in one private line.
 *
 * RLS applies to the realtime stream, so this only ever receives rows from a
 * thread the signed-in player is in — a player cannot subscribe their way into
 * somebody else's conversation.
 */
export function onDmMessage(threadId: string, handler: (row: DmMessage) => void): () => void {
  // Bind to a local: the guard above does not narrow inside the closure, and
  // TypeScript is right not to trust it across an await or a callback.
  const client = supabase
  if (!client) return () => {}
  const channel = client
    .channel(`dm-${threadId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'dm_messages', filter: `thread_id=eq.${threadId}` },
      (payload) => handler(payload.new as DmMessage),
    )
    .subscribe()
  return () => {
    void client.removeChannel(channel)
  }
}

/** Subscribe to incoming rain shares, for the badge and the toast. */
export function onRainShare(userId: string, handler: (row: { rain_id: string; amount_px: number }) => void): () => void {
  const client = supabase
  if (!client) return () => {}
  const channel = client
    .channel(`rain-${userId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'rain_shares', filter: `user_id=eq.${userId}` },
      (payload) => handler(payload.new as { rain_id: string; amount_px: number }),
    )
    .subscribe()
  return () => {
    void client.removeChannel(channel)
  }
}
