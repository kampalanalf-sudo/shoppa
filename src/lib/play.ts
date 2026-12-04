// src/lib/play.ts
//
// Starting and settling a real-money round.
//
// This file replaces the client's old `settleBet`, which credited
// floor(wager * multiplier) from a multiplier the caller supplied. That was a
// printer reachable from a console, and it meant a result lived only in one
// browser's localStorage.
//
// The browser now:
//
//   1. asks the server to open a round (it debits the stake),
//   2. gets back a nonce and the SEED HASH — never the seed,
//   3. asks the server to settle, and receives the outcome it must animate.
//
// It never sends a multiplier, and it cannot compute the result before asking:
// the seed is withheld precisely so that a modified client cannot peek.
//
// Free play is untouched. It has no server row and never will: fake credits that
// can turn into money are the defect this whole area keeps producing.
import { api } from './api'
import { supabase } from './supabase'
import type { GameId, Params } from '../../supabase/functions/_shared/games'

/** Games the server settles. Kept in step with _shared/games.ts. */
export const SERVER_SETTLED: readonly GameId[] = [
  'dice', 'limbo', 'wheel', 'plinko', 'roulette', 'crash', 'mines', 'tower',
  'bonni', 'craters', 'chape', 'bluemountain', 'bazaar', 'boda',
]

export const isServerSettled = (game: GameId) => SERVER_SETTLED.includes(game)

export type Started = {
  round: string
  nonce: number
  /** SHA-256 of the secret seed, so the bet can be shown to be pre-committed. */
  server_hash: string
  /** Already debited by the server. */
  balance: number
  game: GameId
  params: Params
}

export type Settled = {
  round: string
  game: GameId
  multiplier: number
  /** Total return including the stake, in whole shillings. */
  payout: number
  balance: number
  detail: string
  payload: Record<string, number | string>
  /**
   * True when the round would have paid more than the max-win ceiling.
   *
   * The multiplier is what the player actually rolled — the board animates it —
   * but the money stops at `cap_px`. Set by settle_round_server / settle_board_round.
   */
  capped?: boolean
  cap_px?: number
}

/**
 * Open a round. The stake is taken here, by the server, against the real wallet.
 *
 * Throws with the server's own wording, which is what the player should see:
 * "insufficient balance" is a real answer and far better than a guess.
 */
export function startRound(game: GameId, wager: number, params: Params = {}): Promise<Started> {
  return api<Started>('/api/play', { method: 'POST', params: { op: 'start' }, body: { game, wager, params } })
}

/** Settle the open round. The server decides the multiplier; we only render it. */
export function settleRound(round: string): Promise<Settled> {
  return api<Settled>('/api/play', { method: 'POST', params: { op: 'settle' }, body: { round } })
}

// ------------------------------------------------------------- board games ----

export type BoardStart = Started & {
  mines?: number
  difficulty?: number
  /** Mine tiles (25) or tower floors (8). Counts only — never the layout. */
  grid?: number
  cols?: number
}

/** Open a Mines or Tower round. The layout stays on the server. */
export function startBoardRound(
  game: 'mines' | 'tower',
  wager: number,
  params: { mines?: number; difficulty?: number },
): Promise<BoardStart> {
  return api<BoardStart>('/api/play', { method: 'POST', params: { op: 'start' }, body: { game, wager, params } })
}

export type Reveal = {
  game: GameId
  busted: boolean
  done: boolean
  /** Mines: the tiles revealed so far. Tower: the floor reached. */
  picks?: number[]
  level?: number
  mines?: number
  multiplier?: number
  next_multiplier?: number
  payout?: number
  balance?: number
  /** Revealed only once the round is closed. */
  mines_at?: number[]
  safe_at?: number[]
}

/**
 * Step on one cell, or cash out.
 *
 * The board never leaves the server, so this is the only way to learn a cell.
 * The answer to "was that a mine" comes back with the round already settled.
 */
export function revealCell(round: string, cell: number, cashout = false): Promise<Reveal> {
  return api<Reveal>('/api/play', {
    method: 'POST',
    params: { op: 'reveal' },
    body: { round, cell, cashout },
  })
}

// ------------------------------------------------------------- free spins ---
//
// Free spins live in the database (0034), not in a `useState`. The counter a
// player sees is read from `my_free_spins()`, which is why it is the same number
// after a refresh, on another device, and tomorrow.
//
// The old code kept them in component state, decremented them before doing any
// work, and settled their winnings in the browser — where `settleBet` correctly
// refuses to touch a real wallet. So the complaint that produced this was three
// bugs at once: the spins vanished on reload, a failed spin wedged the machine,
// and the ones that did play paid nothing.


export type FreeSpinCounter = {
  remaining: number
  awarded: number
  expires_at: string | null
}

/** What the machine shows before a spin. Zero when the player has none. */
export async function freeSpinCounter(game: GameId): Promise<FreeSpinCounter> {
  if (!supabase) return { remaining: 0, awarded: 0, expires_at: null }
  const { data, error } = await supabase.rpc('my_free_spins', { p_game: game })
  if (error || !data) return { remaining: 0, awarded: 0, expires_at: null }
  const d = data as { remaining?: number | null; awarded?: number | null; expires_at?: string | null }
  return {
    remaining: Number(d.remaining ?? 0),
    awarded: Number(d.awarded ?? 0),
    expires_at: d.expires_at ?? null,
  }
}

export type FreeSpinStart = {
  batch: string
  /** The history row this spin writes to. */
  round: number | null
  nonce: number
  /** Spins left AFTER this one was consumed. */
  remaining: number
  awarded: number
  base_bet_px: number
  multiplier: number
  detail: string
  /** The reels, from the server. The board animates these; it did not choose them. */
  grid: string[][]
}

/**
 * Consume one free spin and open its round.
 *
 * The consume happens in this one call, in the database, under a row lock. A
 * refusal costs nothing and a reload cannot lose what was never local.
 */
export function startFreeSpin(game: GameId): Promise<FreeSpinStart> {
  return api<FreeSpinStart>('/api/play', {
    method: 'POST',
    params: { op: 'free-spin' },
    body: { game },
  })
}

export type FreeSpinSettled = {
  payout: number
  multiplier: number
  balance: number
  capped?: boolean
  cap_px?: number
  remaining: number
  rate?: number
  grid: string[][]
  detail: string
}

/** Settle it: the server derives the multiplier and pays it, capped and scaled. */
export function settleFreeSpin(input: {
  game: GameId
  batch: string
  round: number
}): Promise<FreeSpinSettled> {
  return api<FreeSpinSettled>('/api/play', {
    method: 'POST',
    params: { op: 'free-spin-settle' },
    body: input,
  })
}
