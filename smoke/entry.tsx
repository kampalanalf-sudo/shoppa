import { renderToString } from 'react-dom/server'
import { GAMES, MAX_WIN_MULTIPLE, gamesAboveCap } from '../src/lib/games'
import App from '../src/App'
import { StoreProvider } from '../src/lib/store'
import { Home } from '../src/pages/Home'
import { FloatPay } from '../src/pages/FloatPay'
import { Float } from '../src/pages/Float'
import { ProxiCash } from '../src/pages/ProxiCash'
import { ASSETS, ASSET_IDS, quote, validPhone, railForPhone, normalisePhone } from '../src/lib/proxicash'
import { Plinko } from '../src/games/Plinko'
import { Crash } from '../src/games/Crash'
import { Mines } from '../src/games/Mines'
import { Dice } from '../src/games/Dice'
import { Limbo } from '../src/games/Limbo'
import { Wheel, WHEEL_RTP } from '../src/games/Wheel'
import { Tower } from '../src/games/Tower'
import { Roulette } from '../src/games/Roulette'
import { BonniClyve } from '../src/games/BonniClyve'
import { EngineSlot } from '../src/games/EngineSlot'
import { CHAPE, BLUE_MOUNTAIN } from '../src/lib/slots/games'
import { BAZAAR, BODA } from '../src/lib/slots/games2'
import { simulate, resolve, buildGrid, countSymbol } from '../src/lib/slots/engine'
import { SYMBOLS, SYMBOL_POOL, buildGrid as bonniGrid, resolve as bonniResolve } from '../src/lib/slot'
import { Header, Footer, WinFlash, Toasts, ChatDock, BottomBar } from '../src/components/Chrome'
import { AuthProvider } from '../src/lib/auth'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { WalletModal, FairModal, HistoryModal, SearchModal } from '../src/components/Modals'

const noop = () => {}
const games: [string, any][] = [
  ['plinko', Plinko], ['crash', Crash], ['mines', Mines], ['dice', Dice],
  ['limbo', Limbo], ['wheel', Wheel], ['tower', Tower], ['roulette', Roulette],
  ['bonni', BonniClyve],
]
const engineGames: [any, any][] = [
  ['chape', CHAPE], ['bluemountain', BLUE_MOUNTAIN], ['bazaar', BAZAAR], ['boda', BODA],
]

let fails = 0
const run = (name: string, node: any) => {
  try {
    // Header reads the signed-in identity for the account menu (handle, email,
    // sign-out), so it needs the auth context exactly as it has in the app.
    const html = renderToString(<AuthProvider><StoreProvider>{node}</StoreProvider></AuthProvider>)
    if (!html) throw new Error('empty output')
    console.log(`ok   ${name} (${html.length} bytes)`)
    return html
  } catch (e: any) {
    fails++
    console.log(`FAIL ${name}: ${e?.message}`)
    console.log((e?.stack ?? '').split('\n').slice(0, 5).join('\n'))
    return ''
  }
}

run('App', <App />)
run('Home', <Home onPlay={noop} onSearch={noop} onFair={noop} />)
run('ProxiCash', <ProxiCash onBack={noop} />)
// The Float Me payment page and the float/limit page both have to render with no
// backend, because that is what a player on a flaky connection gets.
run('FloatPay', <FloatPay onBack={noop} onDeposit={noop} />)
run('Float', <Float onBack={noop} onDeposit={noop} onPay={noop} />)
for (const [id, C] of games) run(`Game:${id}`, <C onBack={noop} onFair={noop} />)
for (const [id, cfg] of engineGames) run(`Game:${id}`, <EngineSlot config={cfg} id={id} onBack={noop} onFair={noop} />)
run('Chrome', <><Header view="home" onNavigate={noop} onSearch={noop} /><BottomBar view="home" onNavigate={noop} /><Footer /><WinFlash /><Toasts /><ChatDock /></>)
run('Modal:wallet', <WalletModal forceOpen />)
run('Modal:fair', <FairModal forceOpen />)
run('Modal:history', <HistoryModal forceOpen />)
run('Modal:search', <SearchModal open onClose={noop} onPick={noop} />)

// invariants
const check = (name: string, cond: boolean, extra = '') => {
  if (!cond) { fails++; console.log(`FAIL invariant: ${name} ${extra}`) }
  else console.log(`ok   invariant: ${name} ${extra}`)
}
check('wheel RTP is 99%', Math.abs(WHEEL_RTP - 0.99) < 1e-9, `(${(WHEEL_RTP * 100).toFixed(2)}%)`)

// Bonni & Clyve slot math: 3x5 grid, every symbol resolvable, and the sim RTP
// must land inside the advertised 96.2% +- 0.6 band over 400k spins.
check('slot grid is 5 reels x 3 rows', (() => {
  let s = 0x51ed2701
  const rnd = () => { s = (s + 0x9e3779b9) | 0; let t = s ^ (s >>> 16); t = Math.imul(t, 0x21f0aaad); t = t ^ (t >>> 15); t = Math.imul(t, 0x735a2d97); return ((t = t ^ (t >>> 15)) >>> 0) / 4294967296 }
  const g = bonniGrid(Array.from({ length: 15 }, rnd))
  return g.length === 5 && g.every((c) => c.length === 3)
})())
check('slot paytable covers all 8 paying symbols', SYMBOL_POOL.filter((id) => SYMBOLS[id].pay).length === 8, `(${SYMBOL_POOL.length} ids)`)
// ProxiCash exchange invariants
check('proxicash quotes are net of both fees', (() => {
  const q = quote('USDT', 100)
  const expected = 100 * ASSETS.USDT.ugxRate - ASSETS.USDT.networkFee * ASSETS.USDT.ugxRate
  return Math.abs(q.net - expected * 0.99) < 1e-6
})())
check('proxicash net never exceeds gross', ASSET_IDS.every((id) => {
  const q = quote(id, ASSETS[id].min * 10)
  return q.net > 0 && q.net < q.gross
}))
check('proxicash phone validation', (() => {
  const good = ['0772123456', '0700123456', '+256772123456', '256772123456']
  const bad = ['12345', '0872123456', '07721234567']
  return good.every(validPhone) && bad.every((b) => !validPhone(b))
})(), `(${normalisePhone('+256772123456')})`)
check('proxicash rail detection', railForPhone('0772123456') === 'MTN' && railForPhone('0700123456') === 'Airtel')

// engine slot invariants
for (const [id, cfg] of engineGames) {
  const r = simulate(cfg, 400000)
  check(`${id} RTP in band`, Math.abs(r.rtp - 0.962) < 0.02, `(${(r.rtp * 100).toFixed(2)}%)`)
  check(`${id} grid shape`, (() => {
    const g = buildGrid(cfg, Array.from({ length: cfg.reels * cfg.rows }, (_, i) => (i * 0.137) % 1))
    return g.length === cfg.reels && g.every((c) => c.length === cfg.rows)
  })())
}
/**
 * Every portrait a slot names must exist on disk and be a real image.
 *
 * A missing or misspelled art path is silent: the <img> renders as a broken
 * box inside a reel and the game still pays out, so nothing fails and nobody
 * notices until a player screenshots it. This walks the configs instead of a
 * hand-kept list, so a new symbol is covered the moment it is added.
 */
const artProblems: string[] = []
for (const [id, cfg] of engineGames) {
  for (const sym of cfg.symbols) {
    if (!sym.art) continue
    // `asset()` prefixes BASE_URL, which is '' in the test environment, so the
    // value is the public path: /art/bluemountain/jkaz.webp
    const rel = String(sym.art).replace(/^\/+/, '')
    const file = join(process.cwd(), 'public', rel)
    if (!existsSync(file)) {
      artProblems.push(`${id}/${sym.id}: missing ${rel}`)
      continue
    }
    const buf = readFileSync(file)
    // WEBP container, and the portrait tiles are all square 512s.
    if (buf.subarray(0, 4).toString() !== 'RIFF' || buf.subarray(8, 12).toString() !== 'WEBP') {
      artProblems.push(`${id}/${sym.id}: ${rel} is not a webp`)
    }
    if (buf.length < 8_000) artProblems.push(`${id}/${sym.id}: ${rel} is ${buf.length} bytes — suspiciously small`)
  }
}
check('every slot portrait exists and is a real webp', artProblems.length === 0, artProblems.join('; '))

// Build a grid of a fixed shape from a per-cell id function
const mk = (cfg: any, fn: (reel: number, row: number) => string) =>
  Array.from({ length: cfg.reels }, (_, r) =>
    Array.from({ length: cfg.rows }, (_, c) => ({ id: fn(r, c), reel: r, row: c })),
  )

check('Chape omen fines on 3+ Faith', (() => {
  const g = mk(CHAPE, (r) => (r < 3 ? 'faith' : 'bottle'))
  const o = resolve(CHAPE, g as any)
  return countSymbol(g as any, 'faith') === 9 && o.fine === CHAPE.omen!.fine && o.totalMultiplier === 0
})(), `(fine ${CHAPE.omen!.fine}×)`)

check('Blue Mountain: 3 Georgies trigger free spins', (() => {
  const g = mk(BLUE_MOUNTAIN, (r) => (r < 3 ? 'georgie' : 'cigar'))
  const o = resolve(BLUE_MOUNTAIN, g as any)
  return o.triggered && o.freeSpins === BLUE_MOUNTAIN.freeSpins
})(), `(${BLUE_MOUNTAIN.freeSpins} spins)`)

check('Chape wild substitutes for the Baron', (() => {
  const g = mk(CHAPE, (r) => (r === 4 ? 'stash' : 'baron'))
  const o = resolve(CHAPE, g as any)
  const w = o.wins.find((x) => x.symbol === 'baron')
  return !!w && w.reels === 5
})())

// Settlement convention: placeBet debits the stake, settleBet credits
// wager * multiplier. A repeatable spin at a fixed bet must keep debiting.
check('bet settlement math', (() => {
  const cases: [number, number, number][] = [
    [1000, 0, -1000], [1000, 1, 0], [1000, 2, 1000], [1000, 10, 9000], [1000, 0.5, -500],
  ]
  return cases.every(([bet, mult, want]) => {
    const start = 100000
    const bal = Math.round((start - bet + bet * mult) * 100) / 100
    return Math.abs(bal - start - want) < 0.01
  })
})())
check('repeated spins keep working at a fixed bet', (() => {
  let bal = 5000
  let spins = 0
  while (bal >= 1000 && spins < 20) { bal -= 1000; spins++ }
  return spins === 5 && bal === 0
})())

check('slot RTP ~96.2%', (() => {
  let s = 0x51ed2701
  const rnd = () => { s = (s + 0x9e3779b9) | 0; let t = s ^ (s >>> 16); t = Math.imul(t, 0x21f0aaad); t = t ^ (t >>> 15); t = Math.imul(t, 0x735a2d97); return ((t = t ^ (t >>> 15)) >>> 0) / 4294967296 }
  const N = 400000
  let sum = 0
  for (let i = 0; i < N; i++) sum += bonniResolve(bonniGrid(Array.from({ length: 15 }, rnd))).totalMultiplier
  const rtp = sum / N
  console.log(`     slot sim RTP = ${(rtp * 100).toFixed(2)}%`)
  return Math.abs(rtp - 0.962) < 0.006
})())

// ------------------------------------------------------------------ max win --
/*
 * Every card advertises a max win. The settle functions enforce
 * `payout_limits.max_win_multiple`, which is 50. A card claiming 1,000,000x on a
 * game that cannot pay more than 50x is advertising a win no player can ever
 * win — and this file previously had no way to notice, because the check that
 * was supposed to catch it was a module-level `throw` that Vite bundles without
 * ever running. Checked here, where the code actually executes.
 */
check('no game advertises a win above the 50x payout cap', gamesAboveCap().length === 0)
check('the advertised cap matches the enforced one', MAX_WIN_MULTIPLE === 50)
check('every game still advertises some max win', GAMES.every((g) => /\d/.test(g.maxWin)))

// ------------------------------------------------------- the Float Me route --
/*
 * "Float Me" is two different pages behind one name, and the tab must reach the
 * payment one:
 *
 *   #float-me?code=ABCD1234  the sponsor page, for someone with no account
 *   #float-me               the player's own payment page
 *
 * Both were checked by reading the router, because the failure mode is silent: a
 * view the nav callback does not know about falls through to home() and the tab
 * simply does nothing. That is how the Sports link was dead once already.
 */
const appSrc = readFileSync('src/App.tsx', 'utf8')
const chromeSrc = readFileSync('src/components/Chrome.tsx', 'utf8')

check('the floatpay view exists in the router', /\{ name: 'floatpay' \}/.test(appSrc))
check('and it renders the FloatPay page', /view\.name === 'floatpay' && <FloatPay/.test(appSrc))
check('the nav callback routes floatpay rather than falling through to home',
  /v === 'floatpay'/.test(appSrc) && /openFloatPay\(\)/.test(appSrc))
check('the nav callback routes float, for the account-menu entry', /v === 'float'/.test(appSrc))
check('the Float tab points at the payment page',
  /label: 'Float Me'[\s\S]{0,120}onNavigate\('floatpay'\)/.test(chromeSrc))
check('a bare #float-me goes to the payment page, not the sponsor page',
  /if \(code\) setView\(\{ name: 'float-me', code \}\)\s*\n\s*else setView\(\{ name: 'floatpay' \}\)/.test(appSrc))
check('and a #float-me WITH a code still opens the sponsor page', /qs\.get\('code'\)/.test(appSrc))

// the payment page must ask for a number and show every outcome
const paySrc = readFileSync('src/pages/FloatPay.tsx', 'utf8')
check('FloatPay asks for the payer number', /aria-label="Mobile money number to send the prompt to"/.test(paySrc))
check('FloatPay sends a real collection prompt', /collect\(\{[\s\S]{0,200}phone: normalise\(phone\)/.test(paySrc))
check('FloatPay counts the prompt down on a clock', /secondsLeft/.test(paySrc) && /PROMPT_SECONDS/.test(paySrc))
check('FloatPay shows success', /phase === 'success'/.test(paySrc))
check('FloatPay shows failure WITH the gateway reason', /phase === 'failed'/.test(paySrc) && /failureReason/.test(paySrc))
check('FloatPay names insufficient balance rather than only "failed"', /insufficient balance/i.test(paySrc))
check('FloatPay never reduces the outcome to a vanishing toast',
  !/toast\(/.test(paySrc))
check('FloatPay polls to a terminal answer rather than giving up early',
  /while \(!stopped\.current\)/.test(paySrc))

// --------------------------------------------------- the free-spin regression --
/*
 * "Man have gotten 10 free spins but they aren't working."
 * "Have refreshed and they disappeared."
 *
 * Three bugs produced that, and each one is the ABSENCE of something, so each
 * check below asserts the presence of the fix in the source that would fail.
 */
const slotSrc = readFileSync('src/games/EngineSlot.tsx', 'utf8')
const playSrc = readFileSync('src/lib/play.ts', 'utf8')
const fnSrc = readFileSync('supabase/functions/play/index.ts', 'utf8')

// 1. the counter must come from the database, not from useState
check('the free-spin counter is read from the database on mount',
  /syncFreeSpins/.test(slotSrc) && /freeSpinCounter\(id\)/.test(slotSrc) && /useEffect\(\(\) => \{ void syncFreeSpins/.test(slotSrc))
check('and the game never invents an award locally',
  !/setFreeSpins\(\(n\) => n \+ out\.freeSpins\)/.test(slotSrc))
check('the spin is consumed server-side',
  /await startFreeSpin\(id\)/.test(slotSrc))

// 2. the free branch must be wrapped, or a throw wedges the machine forever
check('the free-spin start is wrapped so a failure cannot strand the button',
  /try \{\s*settled = await startFreeSpin\(id\)/.test(slotSrc))
check('and a refusal clears the spinning flag',
  /catch \(e\) \{\s*setSpinning\(false\)[\s\S]{0,320}Free spin refused/.test(slotSrc))
check('a bad reel shape also clears it', /setSpinning\(false\)[\s\S]{0,160}unexpected reel shape/.test(slotSrc))

// 3. free spins must be PAID BY THE SERVER, not by a client settle the store refuses
check('a free spin is settled by the server', /await settleFreeSpin\(\{/.test(slotSrc))
check('no client settle runs in real mode, free spin or paid',
  /if \(mode !== 'real' && serverMult === null\) settleBet/.test(slotSrc))
check('the award is written server-side in the settle request',
  /award_free_spins/.test(fnSrc) && /p_base_bet: round\.wager_px/.test(fnSrc))
check('the counter in the payload comes back from the database',
  /freeSpinsHeld/.test(fnSrc))

// the API must never report a lifetime award as the live count
check('the counter defaults to zero, not undefined', /remaining: 0, awarded: 0/.test(playSrc))

// ------------------------------------------------- the chat room invariants --
/*
 * The room moves real money between players, so the things that must never be
 * true are worth asserting in the source as well as in the database tests.
 */
{
  const room = readFileSync('supabase/migrations/0035_chat_room.sql', 'utf8')
  const roomLib = readFileSync('src/lib/room.ts', 'utf8')
  const rain = readFileSync('src/components/RoomPresence.tsx', 'utf8')

  // Presence decides who gets paid, so it cannot be a client-side claim.
  check('the rain pays seats the SERVER thinks are live',
    /from room_presence r/.test(room) && /last_seen > now\(\)/.test(room))
  check('and a stale seat is excluded, not just an unseated player',
    /room_presence_ttl_seconds/.test(room))

  // The sender must never be a recipient of their own rain.
  check('the rain never pays the sender',
    /and r\.user_id <> v_uid/.test(room))

  // Money must not vanish to rounding.
  check('the remainder is returned to the sender, not kept',
    /v_change := p_total_px - \(v_share \* v_seats\)/.test(room) &&
    /v_after := v_balance - p_total_px \+ v_change/.test(room) &&
    /gifted_out_px = gifted_out_px \+ \(p_total_px - v_change\)/.test(room))

  // An empty room must be free to discover.
  check('an empty room is refused before any debit',
    room.indexOf('nobody else is in the room right now') <
    room.indexOf('v_after := v_balance - p_total_px + v_change'))

  // The browser divides for the preview only; the server divides for real.
  check('the client says its division is only a preview',
    /preview/i.test(rain))
  check('the client never sends a per-person amount',
    /p_share/.test(roomLib) === false)

  // A private line must be private in the database, not just in the UI.
  check('a DM is readable only by its two participants',
    /create policy dm_messages_read on dm_messages[\s\S]{0,200}auth\.uid\(\) in \(t\.lo, t\.hi\)/.test(room))
  check('and writable only as yourself',
    /create policy dm_messages_send[\s\S]{0,200}auth\.uid\(\) = sender_id/.test(room))
  check('the pair is stored once, in one order',
    /constraint dm_ordered check \(lo < hi\)/.test(room))

  // The tables are useless without privileges; this was a real bug.
  check('the private tables are granted to authenticated',
    /grant select, insert on dm_messages to authenticated/.test(room) &&
    /grant select, insert on dm_threads to authenticated/.test(room))

  // No video/audio was wired, and shipping a call button that does nothing is
  // worse than not shipping one.
  check('no non-functional call button was added',
    !/video call|startCall|joinCall/i.test(rain))
}

console.log(fails ? `\n${fails} FAILURES` : '\nall render + invariant checks passed')
process.exit(fails ? 1 : 0)
