// supabase/functions/play/index.ts
//
// Server-settled arcade rounds.
//
// WHY THIS FUNCTION EXISTS
//
// The arcade used to settle in the browser. `settleRound` credited
// floor(wager * multiplier) with the multiplier supplied by the caller, and the
// result lived only in localStorage — so a refresh appeared to erase a win, the
// same deposit could be staked twice, and winnings were not real money.
//
// Now:
//
//   POST ?op=start   { game, wager, params }  -> debits the stake, opens a round
//   POST ?op=settle  { round, from, count? }  -> derives the outcome from the
//                                               SECRET seed and credits it
//
// The browser never sends a multiplier. It sends a game, a stake, and the
// parameters that describe the bet it wants (dice: a target; wheel: a segment).
// Everything that decides money is computed here from a seed the browser cannot
// read, using `_shared/games.ts` — the same file the browser imports, so the
// animation cannot disagree with the payout.
//
// The seed commitment is returned by `start` (the SHA-256 of the seed). The seed
// itself is not, and must not be: settlement is server-side, so it is never
// needed by the client, and withholding it is what stops a modified client from
// reading the result before deciding to "win".
import { json, preflight, readEnv } from '../_shared/http.ts'
// The slot maths the board draws with, so the reels and the payout cannot drift.
import { isSlot, resolveSlotSpin, slotFloats, type SlotId } from '../_shared/slots.ts'
import {
  SERVER_SETTLED,
  resolveBet,
  validateParams,
  floatsNeeded,
  mineLayout,
  minesMultiplier,
  MINE_CHOICES,
  MINE_GRID,
  towerLayout,
  towerCols,
  towerLevelMultiplier,
  TOWER_LEVELS,
  type GameId,
  type Params,
} from '../_shared/games.ts'

const SUPABASE_URL = readEnv('SUPABASE_URL')
const SERVICE_KEY = readEnv('SUPABASE_SERVICE_ROLE_KEY')

type User = { id: string }

/** The caller's own `Authorization` header, for RPCs that read `auth.uid()`. */
/**
 * The caller's Authorization header, made safe to put in a Bearer header.
 *
 * The header arrives as `Bearer eyJ…`. The first attempt at this fix passed that
 * whole string into `Authorization: Bearer ${as}`, which produced
 * `Bearer Bearer eyJ…` on every start call. The gateway cannot parse that — the
 * project signs with ES256 keys, and the garbled value is not a token at all — so
 * it rejected the request BEFORE the function ran, with its own message rather
 * than ours. That is the "JWT cryptographic token failed" the players saw.
 *
 * So strip the prefix here, once, and never build a double-Bearer again.
 */
const authOf = (req: Request) =>
  (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim()

/**
 * The player's own JWT, for an RPC that must run AS THEM.
 *
 * `authOf` already strips the prefix, which is what `svc`'s `as` wants. This is
 * a name because the free-spin functions read `auth.uid()` to decide whose spins
 * these are — passing the service key would make every player's spins look like
 * one account's, so the wrong-passing is worth not being able to make by typing.
 */
const asPlayer = (req: Request) => authOf(req)

async function requireUser(req: Request): Promise<User | null> {
  const auth = req.headers.get('Authorization') || ''
  if (!/^Bearer\s+\S+/i.test(auth)) return null
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: SERVICE_KEY },
  })
  if (!res.ok) return null
  const body = (await res.json().catch(() => null)) as { id?: string } | null
  return body?.id ? { id: body.id } : null
}

async function svc<T>(
  path: string,
  init?: { method?: string; body?: unknown; as?: string },
): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    method: init?.method || 'GET',
    headers: {
      // `apikey` is always the service key so PostgREST is reached at all. The
      // Authorization header decides WHO the call is: `init.as` carries the
      // player's own JWT when a function reads `auth.uid()`, and it is a BARE
      // token — the "Bearer " prefix is added here and nowhere else.
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${(init?.as || SERVICE_KEY).replace(/^Bearer\s+/i, '')}`,
      'Content-Type': 'application/json',
    },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await res.text()
  const parsed = text ? (JSON.parse(text) as unknown) : null
  if (!res.ok) {
    // The database's own words, never a guessed cause: a player reading
    // "insufficient balance" needs the real reason.
    const message =
      (parsed as { message?: string } | null)?.message ||
      (parsed as { error?: string } | null)?.error ||
      `HTTP ${res.status}`
    throw new Error(message)
  }
  return parsed as T
}

/**
 * Call an RPC.
 *
 * `as` is the caller's JWT. It is REQUIRED for anything that reads `auth.uid()`,
 * and `start_round` is one: it takes the player from `auth.uid()`, and under the
 * service key `auth.uid()` is null, so the function raised "not authenticated"
 * on every single spin. That is why the arcade could not be played at all — the
 * round was never opened, and the player saw "Spin refused: not authenticated".
 *
 * Ownership is enforced by the database from that same JWT, so passing it is
 * strictly safer than trusting a user id from the request body.
 */
const rpc = <T,>(fn: string, args: Record<string, unknown>, as?: string) =>
  svc<T>(`/rest/v1/rpc/${fn}`, { method: 'POST', body: args, as })

/**
 * The fraction of a winning multiplier this round pays.
 *
 * The board animates the multiplier it is handed, so if the rate lived only in
 * the database the reels would celebrate a 2.00x that paid 1.30x. The round is
 * stamped when it opens; this hands the same figure back. Null means no
 * adjustment.
 */
async function rateOf(roundId: string): Promise<number | null> {
  const rows = await svc<{ payout_rate: number | null }[]>(
    `/rest/v1/rounds?id=eq.${encodeURIComponent(roundId)}&select=payout_rate`,
  )
  const rate = Number(rows[0]?.payout_rate ?? 1)
  return Number.isFinite(rate) && rate > 0 && rate < 1 ? rate : null
}

/** Load a round the caller owns. Ownership is checked, not assumed. */
async function loadRound(roundId: string, userId: string) {
  const rows = await svc<
    { id: string; user_id: string; game: string; wager_px: number; nonce: number; status: string; params: Params | null }[]
  >(`/rest/v1/rounds?id=eq.${encodeURIComponent(roundId)}&select=id,user_id,game,wager_px,nonce,status,params`)
  const row = rows[0]
  if (!row) throw new Error('no such round')
  if (row.user_id !== userId) throw new Error('not your round')
  return row
}

/** The seed for this player, straightened out of the RPC's jsonb shape. */
async function seedFor(userId: string): Promise<{ seed: string }> {
  const rows = await svc<{ server_seed: string }[]>(
    `/rest/v1/fair_seeds?user_id=eq.${encodeURIComponent(userId)}&select=server_seed`,
  )
  const row = rows[0]
  if (!row) throw new Error('no seed for this player')
  return { seed: row.server_seed }
}

// ------------------------------------------------------------ determinism ----

const enc = new TextEncoder()

/**
 * The same HMAC-SHA256 derivation the arcade's fairness page already published:
 *   outcome = HMAC_SHA256(serverSeed, `${clientSeed}:${nonce}:${round}`)
 * 4 bytes per float, divided by 2^32.
 *
 * `clientSeed` is the fixed string 'server' for these rounds: the payout must be
 * reproducible by the server alone, and a player-supplied seed would let them
 * sweep seeds until they liked the result.
 */
async function floats(serverSeed: string, nonce: number, count: number): Promise<number[]> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(serverSeed),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const out: number[] = []
  let round = 0
  while (out.length < count) {
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`server:${nonce}:${round}`)))
    for (let i = 0; i + 3 < sig.length && out.length < count; i += 4) {
      const v = sig[i] * 2 ** 24 + sig[i + 1] * 2 ** 16 + sig[i + 2] * 2 ** 8 + sig[i + 3]
      out.push(v / 4294967296)
    }
    round++
  }
  return out
}

// ---------------------------------------------------------------- handlers ---

// ------------------------------------------------------------- free spins ---
//
// A free spin is a real payout on a stake that was never paid. 0034 made it a
// row (`free_spin_rounds`) with its own start and settle functions, because the
// client used to keep the counter in React state: it vanished on refresh, the
// spin could wedge the machine, and the winnings were settled in the browser —
// where the wallet correctly refuses a client-side settle and paid zero.
//
// Both ops below run AS THE PLAYER, so `auth.uid()` is the person spinning and
// the database decides what is theirs. The multiplier is derived here from the
// secret seed, exactly as a paid round's is; the player can start a spin but
// cannot name what it pays.

/** Consume one free spin and return the reels, already paid. */
async function freeSpin(req: Request, user: { id: string }): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { game?: string } | null
  const game = String(body?.game || '') as GameId
  if (!isSlot(game)) return json({ error: 'free spins exist only on the slots' }, 400)

  // Consume one. The database refuses when there are none, expired, or if they
  // belong to somebody else — so a hero who calls this directly gets nothing.
  let started: { batch: string; remaining_after: number; awarded: number; base_bet_px: number; nonce: number }
  try {
    started = await rpc<typeof started>('start_free_spin', { p_game: game }, asPlayer(req))
  } catch (e) {
    const msg = (e as Error).message || ''
    if (/no free spins left/i.test(msg)) return json({ error: 'no free spins left' }, 409)
    return json({ error: 'could not start a free spin' }, 502)
  }

  try {
    const { seed } = await seedFor(user.id)
    const fs = await floats(seed, Number(started.nonce), slotFloats(game as SlotId))
    const spin = resolveSlotSpin(game as SlotId, fs)

    // The round row is a historical record, not a stake: zero wager, settled by
    // settle_free_spin below.
    const round = await rpc<{ id: number }>(
      'start_free_spin_round',
      { p_batch: started.batch, p_game: game, p_nonce: Number(started.nonce) },
      asPlayer(req),
    ).catch(() => null)

    return json({
      batch: started.batch,
      round: round?.id ?? null,
      nonce: Number(started.nonce),
      remaining: started.remaining_after,
      awarded: started.awarded,
      base_bet_px: Number(started.base_bet_px),
      multiplier: spin.multiplier,
      detail: spin.detail,
      grid: spin.grid,
    })
  } catch (e) {
    // The spin was already consumed above. Give it back rather than charging a
    // player a free spin for our own failure.
    await rpc('refund_free_spin', { p_batch: started.batch }, asPlayer(req)).catch(() => null)
    return json({ error: (e as Error).message || 'could not resolve the spin' }, 502)
  }
}

/**
 * Settle a free spin.
 *
 * The multiplier is recomputed here from the seed rather than trusted from the
 * request, so the amount is the server's. `settle_free_spin` applies the max-win
 * cap and the float-session rate.
 */
async function freeSpinSettle(req: Request, user: { id: string }): Promise<Response> {
  const body = (await req.json().catch(() => null)) as
    | { game?: string; batch?: string; round?: number }
    | null
  if (!body?.batch) return json({ error: 'batch is required' }, 400)
  const game = String(body.game || '') as GameId
  if (!isSlot(game)) return json({ error: 'free spins exist only on the slots' }, 400)

  const { seed } = await seedFor(user.id)
  const roundRow = await loadRound(Number(body.round), user.id).catch(() => null)
  const nonce = roundRow?.nonce ?? 0
  const fs = await floats(seed, Number(nonce), slotFloats(game as SlotId))
  const spin = resolveSlotSpin(game as SlotId, fs)

  try {
    const settled = await rpc<{
      payout: number; multiplier: number; balance: number; capped?: boolean; cap_px?: number; remaining?: number; rate?: number
    }>('settle_free_spin', {
      p_batch: body.batch,
      p_round: Number(body.round),
      p_multiplier: spin.multiplier,
      p_u: fs[0] ?? 0,
      p_detail: spin.detail,
    }, asPlayer(req))

    return json({
      ...settled,
      grid: spin.grid,
      detail: spin.detail,
      remaining: Number(settled.remaining ?? 0),
    })
  } catch (e) {
    return json({ error: (e as Error).message || 'could not settle the free spin' }, 502)
  }
}

async function start(req: Request, user: { id: string }): Promise<Response> {
  const body = (await req.json().catch(() => null)) as
    | { game?: string; wager?: number; params?: Params }
    | null
  if (!body) return json({ error: 'invalid JSON body' }, 400)

  const game = String(body.game || '') as GameId
  if (!SERVER_SETTLED.includes(game)) {
    return json({ error: 'that game is not settled by the server' }, 400)
  }

  const wager = body.wager
  if (typeof wager !== 'number' || !Number.isInteger(wager) || wager <= 0) {
    return json({ error: 'wager must be a whole positive number of shillings' }, 400)
  }

  /*
   * The two gates that are not about money: age and self-exclusion.
   *
   * They live here rather than in a trigger on `rounds`, because a trigger
   * raises an exception and the player gets a 500 with no explanation. Here we
   * can answer 403 with a sentence they can act on.
   *
   * A self-excluded player must not be able to play by calling this endpoint
   * directly, and an under-25 account must not play at all — the age gate is
   * deliberately BEFORE `start_round`, so no round, nonce or wager is created
   * for a player who is not allowed to be here.
   */
  // Called as the PLAYER, not as service_role, so `auth.uid()` resolves and the
  // status is about them rather than about an anonymous service account.
  let allowed: { age_ok?: boolean; excluded?: boolean } | null = null
  let gateError = false
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/play_status`, {
      method: 'POST',
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${authOf(req) || ''}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    if (!res.ok) gateError = true
    else allowed = (await res.json()) as { age_ok?: boolean; excluded?: boolean }
  } catch {
    gateError = true
  }

  // A gate we cannot evaluate must not silently allow play. If the status call
  // fails we refuse the round and ask the player to retry — the wrong way round
  // here would mean an outage silently disables the age limit.
  if (gateError || !allowed) {
    return json({ error: 'We could not check your account just now. Please try again.' }, 503)
  }
  if (allowed.age_ok === false) {
    return json(
      { error: 'Gambling in Uganda is for people aged 25 and over.' },
      403,
    )
  }
  if (allowed.excluded === true) {
    return json(
      {
        error:
          'You have taken a break from playing, so playing is closed until it ends. Your balance is still yours and can be withdrawn.',
      },
      403,
    )
  }

  /*
   * Board games get their layout built HERE, from the secret seed, and stored on
   * the round. It is never returned: the player explores it one cell at a time.
   * A client that received the layout would simply never step on a mine.
   */
  if (game === 'mines' || game === 'tower') {
    const mines = Number(body.params?.mines ?? 3)
    const difficulty = Number(body.params?.difficulty ?? 1)
    if (game === 'mines' && !(MINE_CHOICES as readonly number[]).includes(mines)) {
      return json({ error: 'choose 1, 3, 5, 10, 15, 20 or 24 mines' }, 400)
    }
    if (game === 'tower' && ![1, 2, 3].includes(difficulty)) {
      return json({ error: 'difficulty must be 1, 2 or 3' }, 400)
    }

    const started = await rpc<{ round: number; nonce: number; server_hash: string; balance: number }>(
      'start_board_round',
      { p_game: game, p_wager_px: wager, p_mines: mines, p_difficulty: difficulty },
      authOf(req),
    )

    // Build the board from the same seed stream the settle step will re-derive,
    // so it is reproducible from the commitment and not invented here.
    const { seed } = await seedFor(user.id)
    const fs = await floats(seed, started.nonce, game === 'mines' ? 25 : 8)
    const layout = game === 'mines' ? mineLayout(fs, mines) : towerLayout(fs, difficulty)
    await svc(`/rest/v1/rounds?id=eq.${started.round}`, {
      method: 'PATCH',
      body: { board: { ...(await boardOf(started.round)), layout, mines, difficulty } },
    })

    return json({
      ...started,
      game,
      params: { mines, difficulty },
      // the rate this board's multipliers will PAY at, so the ladder can say so
      ...(await rateHint(started.round)),
      // Counts only. No layout, no positions.
      grid: game === 'mines' ? MINE_GRID : TOWER_LEVELS,
      cols: game === 'mines' ? 5 : towerCols(difficulty),
      levels: game === 'mines' ? 0 : TOWER_LEVELS,
    })
  }

  /*
   * Video slots settle on the server too.
   *
   * They were browser-settled, which is why the app refused them for money and
   * labelled them "demo". The rules were always portable; only the artwork tied
   * them to Vite. One spin, one float stream from the player's seed, and the
   * server derives the grid and pays it — the same maths the reels use.
   */
  if (isSlot(game)) {
    const started = await rpc<{ round: string; nonce: number; server_hash: string; balance: number }>(
      'start_round',
      { p_game: game, p_wager_px: wager, p_params: { slot: game } },
      authOf(req),
    )
    // Craters carries a free-spin round; its state lives on the round row and is
    // read back at settle, never taken from the caller.
    return json({ ...started, game, params: { slot: game } })
  }

  let params: Params
  try {
    params = validateParams(game, body.params || {})
  } catch (e) {
    return json({ error: (e as Error).message }, 400)
  }

  const started = await rpc<{ round: string; nonce: number; server_hash: string; balance: number }>('start_round', {
    p_game: game,
    p_wager_px: wager,
    p_params: params,
  }, authOf(req))

  return json({ ...started, game, params })
}

/** The stored board for a round, service_role only. */
async function boardOf(roundId: number): Promise<Record<string, unknown>> {
  const rows = await svc<{ board: Record<string, unknown> | null }[]>(
    `/rest/v1/rounds?id=eq.${roundId}&select=board`,
  )
  return rows[0]?.board ?? {}
}

async function settle(req: Request, user: User): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { round?: string } | null
  const roundId = String(body?.round || '').trim()
  if (!roundId) return json({ error: 'round is required' }, 400)

  const round = await loadRound(roundId, user.id)
  if (round.status !== 'open') return json({ error: `round already ${round.status}` }, 409)

  const game = round.game as GameId
  if (!SERVER_SETTLED.includes(game)) {
    return json({ error: 'that game is not settled by the server' }, 400)
  }

  if (isSlot(game)) {
    const { seed } = await seedFor(user.id)
    const fs = await floats(seed, round.nonce, slotFloats(game as SlotId))
    const board = await boardOf(roundId)
    const spin = resolveSlotSpin(game as SlotId, fs, {
      multiplier: Number(board.multiplier ?? 1),
      delivery: board.delivery === true,
    })
    try {
      const settled = await rpc<{ payout: number; balance: number; multiplier: number; rate?: number; capped?: boolean; cap_px?: number }>(
        'settle_round_server',
        { p_round: roundId, p_multiplier: spin.multiplier, p_u: fs[0] ?? 0, p_detail: spin.detail },
      )
      /*
       * THE AWARD IS WRITTEN HERE, not in the browser.
       *
       * `spin.extra.freeSpins` is what the resolver says was triggered. The old
       * code showed that number and kept it in React state, so it was real on
       * screen and non-existent everywhere else — which is why a refresh erased
       * it. Writing the row in the same request that paid the spin means the
       * counter and the award cannot disagree.
       *
       * Failure to write must not fail the paid spin: the win is already banked.
       * But it must not be silent either, so it is reported in the payload and
       * logged.
       */
      const awarded = Number(spin.extra?.freeSpins ?? 0)
      if (awarded > 0) {
        try {
          await rpc('award_free_spins', {
            p_user: user.id,
            p_game: game,
            p_count: awarded,
            p_base_bet: round.wager_px,
            p_trigger_round: Number(roundId),
          })
        } catch (e) {
          console.error('award_free_spins failed', (e as Error).message)
        }
      }

      const rate = Number(settled.rate ?? 1)
      return json({
        round: roundId,
        game,
        // What was PAID, not what the paytable says: while a float is
        // outstanding the two differ, and the board must animate the one the
        // player was credited.
        multiplier: settled.multiplier,
        payout: settled.payout,
        balance: settled.balance,
        detail: spin.detail,
        // The reels, from the server. The board animates THIS grid; it did not
        // choose it.
        payload: {
          ...spin.extra,
          // the number of free spins now held, read back from the database
          freeSpinsHeld: awarded > 0
            ? Number(await rpc<number>(
                'free_spins_for', { p_user: user.id, p_game: game },
              ).catch(() => 0) ?? 0)
            : undefined,
          grid: JSON.stringify(spin.grid),
          ...(rate < 1 ? { rate, table_multiplier: spin.multiplier } : {}),
        },
        ...capHint(settled),
      })
    } catch (e) {
      await rpc('cancel_round', { p_round: roundId }).catch(() => null)
      throw e
    }
  }

  let params: Params
  try {
    params = validateParams(game, round.params || {})
  } catch (e) {
    return json({ error: (e as Error).message }, 400)
  }

  const { seed } = await seedFor(user.id)
  const [u] = await floats(seed, round.nonce, 1)
  const outcome = resolveBet(game, params, u)

  // If settling throws, the stake must not stay stranded in an open round.
  try {
    const settled = await rpc<{ payout: number; balance: number; multiplier: number; rate?: number; capped?: boolean; cap_px?: number }>('settle_round_server', {
      p_round: roundId,
      p_multiplier: outcome.multiplier,
      p_u: outcome.u,
      p_detail: outcome.detail,
    })
    const rate = Number(settled.rate ?? 1)
    return json({
      round: roundId,
      game,
      // The paid multiplier. The database is the only place the float-session
      // rate can be applied, so this is authoritative even for dice, whose
      // outcome the server re-derives.
      multiplier: settled.multiplier,
      payout: settled.payout,
      balance: settled.balance,
      detail: outcome.detail,
      payload: {
        ...(outcome.payload ?? {}),
        ...(rate < 1 ? { rate, table_multiplier: outcome.multiplier } : {}),
      },
      ...capHint(settled),
    })
  } catch (e) {
    await rpc('cancel_round', { p_round: roundId }).catch(() => null)
    throw e
  }
}

/**
 * Reveal one cell, or cash out. The board is read here and nowhere else.
 *
 * This is the whole reason the layout lives server-side: the client learns one
 * cell per request, and only the cells it has already stepped on. It cannot see
 * the minefield, so it cannot walk it.
 */
async function reveal(req: Request, user: User): Promise<Response> {
  const body = (await req.json().catch(() => null)) as
    | { round?: string; cell?: number; cashout?: boolean }
    | null
  const roundId = Number(body?.round)
  if (!Number.isInteger(roundId) || roundId <= 0) return json({ error: 'round is required' }, 400)

  const round = await loadRound(String(roundId), user.id)
  if (round.status !== 'open') return json({ error: `round already ${round.status}` }, 409)

  const game = round.game as GameId
  if (game !== 'mines' && game !== 'tower') {
    return json({ error: 'not a board game' }, 400)
  }

  const board = await boardOf(roundId)
  const layout = (board.layout ?? []) as number[]
  const picks = (board.picks ?? []) as number[]
  const level = Number(board.level ?? 0)

  if (game === 'mines') {
    const mines = Number(board.mines ?? 3)
    const stepping = Number(body?.cell)
    const cashout = body?.cashout === true

    if (cashout) {
      if (picks.length === 0) return json({ error: 'reveal at least one tile first' }, 400)
      const mult = minesMultiplier(mines, picks.length)
      const settled = await settleBoard(roundId, mult, `${mines} mines · ${picks.length} gems`)
      return json({ ...settled, game, busted: false, mines, picks, done: true,
                    ...capHint(settled), ...(await rateHint(roundId)) })
    }

    if (!Number.isInteger(stepping) || stepping < 0 || stepping >= MINE_GRID) {
      return json({ error: 'pick a tile from 0 to 24' }, 400)
    }
    if (picks.includes(stepping)) return json({ error: 'already revealed' }, 400)

    if (layout.includes(stepping)) {
      // Busted. Nothing is paid, and the stake is already gone.
      const settled = await settleBoard(roundId, 0, `${mines} mines · hit a mine on pick ${picks.length + 1}`)
      return json({
        ...settled, game, busted: true, mines, picks, done: true,
        // Only now is the truth shown: this is the customary reveal, and it is
        // safe because the round is already closed.
        mines_at: layout,
      })
    }

    const next = [...picks, stepping]
    await saveBoard(roundId, { ...board, picks: next })
    return json({
      game, busted: false, mines, picks: next, done: false,
      multiplier: minesMultiplier(mines, next.length),
      next_multiplier: minesMultiplier(mines, next.length + 1),
    })
  }

  // ---- tower ----
  const difficulty = Number(board.difficulty ?? 1)
  const cols = towerCols(difficulty)
  const stepping = Number(body?.cell)
  const cashout = body?.cashout === true

  if (cashout) {
    if (level === 0) return json({ error: 'climb at least one floor first' }, 400)
    const mult = towerLevelMultiplier(difficulty, level)
    const settled = await settleBoard(roundId, mult, `Climbed ${level} floors`)
    return json({ ...settled, game, busted: false, level, done: true, ...(await rateHint(roundId)) })
  }

  const row = Math.floor(stepping / cols)
  const col = stepping % cols
  if (!Number.isInteger(stepping) || stepping < 0 || row !== level || col < 0 || col >= cols) {
    return json({ error: `pick a tile on floor ${level + 1}` }, 400)
  }

  if (layout[level] !== col) {
    const settled = await settleBoard(roundId, 0, `Fell on floor ${level + 1}`)
    return json({ ...settled, game, busted: true, level, done: true, safe_at: layout })
  }

  const next = level + 1
  const solved = next >= TOWER_LEVELS
  if (solved) {
    const mult = towerLevelMultiplier(difficulty, TOWER_LEVELS)
    const settled = await settleBoard(roundId, mult, `Cleared all ${TOWER_LEVELS} floors`)
    await saveBoard(roundId, { ...board, level: next })
    return json({ ...settled, game, busted: false, level: next, done: true, ...(await rateHint(roundId)) })
  }

  await saveBoard(roundId, { ...board, level: next })
  return json({
    game, busted: false, level: next, done: false,
    multiplier: towerLevelMultiplier(difficulty, next),
    next_multiplier: towerLevelMultiplier(difficulty, next + 1),
  })
}

/** `{ rate, table_multiplier? }` when a float session is in force, else `{}`. */
async function rateHint(roundId: string | number): Promise<Record<string, number>> {
  const rate = await rateOf(String(roundId))
  return rate === null ? {} : { rate }
}

/**
 * `{ capped, cap_px }` when the round hit the max-win ceiling.
 *
 * The board animates the multiplier the player rolled; the money stops at the
 * cap. Saying so is the difference between a limit and a cheat, so the screen is
 * told explicitly rather than being left to notice the payout did not match.
 */
const capHint = (settled: { capped?: boolean; cap_px?: number }) =>
  settled.capped ? { capped: true, cap_px: Number(settled.cap_px ?? 0) } : {}

const settleBoard = (roundId: number, multiplier: number, detail: string) =>
  rpc<{ payout: number; balance: number; multiplier: number; capped?: boolean; cap_px?: number }>('settle_board_round', {
    p_round: roundId,
    p_multiplier: multiplier,
    p_detail: detail,
  })

const saveBoard = (roundId: number, board: Record<string, unknown>) =>
  svc(`/rest/v1/rounds?id=eq.${roundId}`, { method: 'PATCH', body: { board } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return preflight()

  const user = await requireUser(req)
  if (!user) return json({ error: 'not authenticated' }, 401)

  const url = new URL(req.url)
  const op = url.searchParams.get('op') || ''

  try {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)
    if (op === 'start') return await start(req, user)
    if (op === 'settle') return await settle(req, user)
    if (op === 'reveal') return await reveal(req, user)
    if (op === 'free-spin') return await freeSpin(req, user)
    if (op === 'free-spin-settle') return await freeSpinSettle(req, user)
    return json({ error: 'unknown operation' }, 400)
  } catch (e) {
    return json({ error: (e as Error).message || 'that request failed' }, 502)
  }
})
