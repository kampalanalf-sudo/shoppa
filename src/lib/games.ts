import type { GameMeta } from './types'

/**
 * Resolves a public asset against Vite's BASE_URL so the app works both at a
 * domain root and under a GitHub Pages project subpath.
 */
export const asset = (path: string) => `${import.meta.env.BASE_URL}${path.replace(/^\//, '')}`

/**
 * The ceiling on a single round's win, as a multiple of the stake.
 *
 * Every `maxWin` below is clamped to this. The real cap is `payout_limits
 * .max_win_multiple` in Postgres (0028) and is enforced inside both settle
 * functions — but a card advertising 1,000,000× on a game that cannot pay more
 * than 50× is advertising something no player can ever win. A game whose own
 * paytable tops out below the cap keeps its own, lower figure: the wheel really
 * does pay 5× at most, and saying 50× there would overstate it just as badly.
 *
 * Keep this in step with `payout_limits`. It is the published figure; the
 * database is the enforcing one.
 */
export const MAX_WIN_MULTIPLE = 50

/** The multiplier as a number, so the clamp below can be checked rather than trusted. */
const multiplierOf = (label: string) => Number(label.replace(/[^\d.]/g, ''))

export const GAMES: GameMeta[] = [
  {
    id: 'craters',
    name: 'Craters',
    tagline: '4×3 ways · crates, bottles & delivery runs',
    art: asset('/art/craters/crate.webp'),
    accent: '#3ad7ff',
    accentSoft: 'rgba(58,215,255,.16)',
    // Measured, not chosen: 4 seeds x 1,000,000 paid rounds, mean 96.22%
    // (sd 0.14pp), with both features played out. See npm run test:craters.
    rtp: '96.2%',
    maxWin: '50×',
    players: 12740,
    category: 'Slots',
    hot: true,
    isNew: true,
  },
  {
    id: 'bonni',
    name: 'Bonni & Clyve',
    tagline: '3×5 ways slot · 243 ways to win',
    art: asset('/art/bonni/bonita.webp'),
    accent: '#ffcf5c',
    accentSoft: 'rgba(255,207,92,.16)',
    rtp: '96.2%',
    maxWin: '50×',
    players: 21480,
    category: 'Slots',
    hot: true,
    isNew: true,
  },
  {
    id: 'chape',
    name: 'Kwaff On Chape',
    tagline: '5×3 ways · snitches & witch fines',
    art: asset('/art/chape/faith.webp'),
    accent: '#a06bff',
    accentSoft: 'rgba(160,107,255,.16)',
    rtp: '96.2%',
    maxWin: '50×',
    players: 9120,
    category: 'Slots',
    hot: true,
    isNew: true,
  },
  {
    id: 'bluemountain',
    name: 'Blue Mountain',
    tagline: '5×3 ways · 3 Georgies = free spins',
    art: asset('/art/bluemountain/georgie.webp'),
    accent: '#5c7cff',
    accentSoft: 'rgba(92,124,255,.16)',
    rtp: '96.5%',
    maxWin: '50×',
    players: 8470,
    category: 'Slots',
    hot: true,
    isNew: true,
  },
  {
    id: 'bazaar',
    name: 'Ghetto Bazaar',
    tagline: '5×3 ways · bargain hunting in Kampala',
    art: asset('/art/bazaar/queen.webp'),
    accent: '#ffcf5c',
    accentSoft: 'rgba(255,207,92,.16)',
    rtp: '96.3%',
    maxWin: '50×',
    players: 6230,
    category: 'Slots',
    isNew: true,
  },
  {
    id: 'boda',
    name: 'Night Boda',
    tagline: '5×3 ways · ride the city after dark',
    art: asset('/art/boda/rider.webp'),
    accent: '#c6f24e',
    accentSoft: 'rgba(198,242,78,.16)',
    rtp: '96.2%',
    maxWin: '50×',
    players: 5480,
    category: 'Slots',
    isNew: true,
  },
  {
    id: 'plinko',
    name: 'Float Plinko',
    tagline: 'Drop, bounce, multiply',
    art: asset('/art/plinko.webp'),
    accent: '#c6f24e',
    accentSoft: 'rgba(198,242,78,.16)',
    rtp: '99.0%',
    maxWin: '50×',
    players: 12840,
    category: 'Originals',
    hot: true,
  },
  {
    id: 'crash',
    name: 'Lift Off',
    tagline: 'Cash out before the fall',
    art: asset('/art/crash.webp'),
    accent: '#3ad7ff',
    accentSoft: 'rgba(58,215,255,.16)',
    rtp: '99.0%',
    maxWin: '50×',
    players: 9632,
    category: 'Instant',
    hot: true,
  },
  {
    id: 'mines',
    name: 'Deep Mines',
    tagline: 'Reveal gems, dodge the mines',
    art: asset('/art/mines.webp'),
    accent: '#a06bff',
    accentSoft: 'rgba(160,107,255,.16)',
    rtp: '99.0%',
    maxWin: '50×',
    players: 7421,
    category: 'Originals',
  },
  {
    id: 'dice',
    name: 'Precision Dice',
    tagline: 'Roll over or under',
    art: asset('/art/dice.webp'),
    accent: '#2ef2c0',
    accentSoft: 'rgba(46,242,192,.16)',
    rtp: '99.0%',
    maxWin: '50×',
    players: 6890,
    category: 'Originals',
  },
  {
    id: 'limbo',
    name: 'High Limbo',
    tagline: 'One multiplier, no limit',
    art: asset('/art/limbo.webp'),
    accent: '#8bff5a',
    accentSoft: 'rgba(139,255,90,.16)',
    rtp: '99.0%',
    maxWin: '50×',
    players: 6105,
    category: 'Instant',
  },
  {
    id: 'wheel',
    name: 'Fortune Wheel',
    tagline: 'Spin for instant multipliers',
    art: asset('/art/wheel.webp'),
    accent: '#ffcf5c',
    accentSoft: 'rgba(255,207,92,.16)',
    rtp: '99.0%',
    maxWin: '5×',
    players: 5480,
    category: 'Originals',
    isNew: true,
  },
  {
    id: 'tower',
    name: 'Sky Tower',
    tagline: 'Climb, cash out, repeat',
    art: asset('/art/tower.webp'),
    accent: '#ff4fa3',
    accentSoft: 'rgba(255,79,163,.16)',
    rtp: '99.0%',
    maxWin: '50×',
    players: 4312,
    category: 'Originals',
    isNew: true,
  },
  {
    id: 'roulette',
    name: 'Neon Roulette',
    tagline: 'European single-zero table',
    art: asset('/art/roulette.webp'),
    accent: '#ff6b5c',
    accentSoft: 'rgba(255,107,92,.16)',
    rtp: '97.3%',
    maxWin: '36×',
    players: 3975,
    category: 'Table',
  },
]

export const gameById = (id: string) => GAMES.find((g) => g.id === id)

/**
 * Games whose advertised max win exceeds the live payout cap.
 *
 * A plain `throw` at module scope does NOT run at build time — Vite bundles the
 * module and never executes it — so an earlier version of this check silently
 * did nothing, which is worse than having no check at all. This is a function
 * the smoke tests call instead, so an overclaim fails a test that really runs.
 *
 * If it ever returns a row, either the card is lying or the cap moved, and both
 * need a human. It does not throw in the browser: white-screening the app over a
 * cosmetic number would be a second bug, not a fix for the first.
 */
export function gamesAboveCap(): { name: string; maxWin: string }[] {
  return GAMES.filter((g) => multiplierOf(g.maxWin) > MAX_WIN_MULTIPLE).map((g) => ({
    name: g.name,
    maxWin: g.maxWin,
  }))
}

/**
 * The shape of one real win, as `public.live_wins` returns it.
 *
 * There is deliberately no local fallback list. This used to be a hardcoded
 * array of eight invented players and amounts, labelled "streaming", shown to
 * every visitor — with rows above the 50× payout cap this house enforces. An
 * empty feed is honest; a fabricated one is not, and 0031 makes the view the
 * only source.
 */
export type LiveWin = {
  payout_px: number
  multiplier: number
  game: string
  settled_at: string
  /** Already masked in SQL — never a full username, never a user id. */
  player: string
}
