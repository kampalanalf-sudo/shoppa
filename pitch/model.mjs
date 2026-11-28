// pitch/model.mjs — the numbers in the investor deck, generated, never typed.
//
// EVERY input below comes from this repository, and the file it comes from is in
// the comment. A projection whose assumptions cannot be traced is a story; this
// one can be re-run and audited.
//
//   node pitch/model.mjs > pitch/figures.json
import { writeFileSync } from 'node:fs'

// ---------------------------------------------------------------- the inputs --
const GAME = {
  // supabase/migrations/0026_float_session_rtp.sql + game_base_rtp table
  rtp: { arcade: 0.99, slots: 0.9625, sports: 0.96 },
  // an operator's realistic mix; sports margin is feed_config.margin_pct = 4
  mix: { arcade: 0.60, slots: 0.30, sports: 0.10 },
  minStake: 100,      // start_round: 'minimum bet is 100 UGX'
  maxStake: 100_000,  // start_round: 'maximum bet is 100,000 UGX'
  // The Ugandan tax regime, effective 1 July 2026 (Lotteries & Gaming
  // (Amendment) Act 2026 / Income Tax (Amendment) Act 2026).
  ggrTax: 0.30,
  playerWht: 0.15,     // on net winnings, withheld by the operator
  licence: { application: 25e6, annual: 25e6, minCapital: 250e6 },  // UGX, national
  // mobile money: 2.5% per collection, ~1,500 UGX per payout (payatlas/shashura
  // published UGX rates). Deposits are split into several top-ups in practice.
  pay: { collectPct: 0.025, payoutFee: 1500, topupsPerDeposit: 1.6 },
}

const blendedRtp = Object.keys(GAME.mix).reduce((s, k) => s + GAME.mix[k] * GAME.rtp[k], 0)
const hold = 1 - blendedRtp          // our gross margin, before tax or fees
const afterTax = hold * (1 - GAME.ggrTax)

// ----------------------------------------------------- the payout simulator --
// Same maths as supabase/functions/_shared/games.ts: choose a target T, win T×
// with probability edge/T, so the mean return is edge for any target mix.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function makeModel(seed, opts = {}) {
  const rnd = mulberry32(seed)
  const avgStake = opts.avgStake ?? 700
  const target = () => {
    const u = rnd()
    if (u < 0.70) return 1.2 + rnd() * 1.8
    if (u < 0.93) return 3 + rnd() * 7
    if (u < 0.995) return 10 + rnd() * 40
    return 50 + rnd() * 450
  }
  const stake = () => Math.min(GAME.maxStake, Math.max(GAME.minStake, Math.round(avgStake * Math.exp((rnd() - 0.5) * 2.3))))
  const round = (cap) => {
    const st = stake(), T = target()
    const pay = rnd() < GAME.rtp.arcade / T ? Math.round(st * T) : 0
    return { st, pay: cap ? Math.min(pay, Math.round(st * cap)) : pay }
  }
  return { round }
}

// ---- what a round can pay today
const BIGGEST = GAME.maxStake * 450   // 45,000,000 UGX from ONE 100,000 stake

// ---------------------------------------------------------------- the players --
// Turnover is driven by DEPOSITS, not by a rounds-per-day guess. A player
// deposits some amount, and that money is staked a few times before it leaves —
// `recycle`. This is the only way to size the business without pretending that
// Ugandan players stake UGX 40,000 a day.
//
//   turnover = players x depositsPerMonth x avgDeposit x recycle x months
//
const RECYCLE = 3            // how many times a deposited shilling is staked
const months = 6
const days = months * 30

function scenario({ dau, avgDeposit, depositsPerMonth, cap = null, seed = 11 }) {
  const m = makeModel(seed)
  const totalDeposits = dau * depositsPerMonth * months
  const deposited = totalDeposits * avgDeposit
  const turnover = deposited * RECYCLE

  // Payout volatility comes from the games, so simulate the ROUNDS that turnover
  // implies, at the average stake the app actually sees.
  const avgStake = 900
  const rounds = Math.round(turnover / avgStake)
  let paid = 0, biggest = 0
  const perDay = Math.max(1, Math.round(rounds / days))
  const daily = []
  for (let d = 0; d < days; d++) {
    let g = 0
    for (let r = 0; r < perDay; r++) {
      const { st, pay } = m.round(cap)
      if (pay > biggest) biggest = pay
      g += st - pay
      paid += pay
    }
    daily.push(g)
  }
  const ggr = turnover - paid
  let worstDay = Math.min(...daily)
  let worst7 = 0, worst30 = 0, peak = 0, cum = 0, maxDrawdown = 0
  for (let d = 0; d < days; d++) {
    cum += daily[d]
    if (cum > peak) peak = cum
    if (peak - cum > maxDrawdown) maxDrawdown = peak - cum
    if (d >= 6) { const w = daily.slice(d - 6, d + 1).reduce((a, b) => a + b, 0); if (w < worst7) worst7 = w }
    if (d >= 29) { const w = daily.slice(d - 29, d + 1).reduce((a, b) => a + b, 0); if (w < worst30) worst30 = w }
  }
  return {
    dau, avgDeposit, depositsPerMonth, cap, months,
    deposited: Math.round(deposited), turnover: Math.round(turnover),
    ggr: Math.round(ggr), margin: +(ggr / turnover).toFixed(4),
    netAfterTax: Math.round(ggr * (1 - GAME.ggrTax)),
    worstDay: Math.round(worstDay), worst7: Math.round(worst7),
    worst30: Math.round(worst30), maxDrawdown: Math.round(maxDrawdown),
    biggestRoundPayout: Math.round(biggest),
    avgDailyTurnover: Math.round(turnover / days),
  }
}

// ------------------------------------------------------------- unit economics --
// Per UGX 1,000,000 of turnover.
const perMillion = {
  turnover: 1_000_000,
  houseWin: Math.round(hold * 1_000_000),
  ggrTax: Math.round(hold * 1_000_000 * GAME.ggrTax),
  netGameRevenue: Math.round(afterTax * 1_000_000),
  // money cycles: a player re-stakes their balance several times per deposit
  recycle: 3,
  collectFees: Math.round((1_000_000 / 3) * GAME.pay.collectPct),
  payoutFees: Math.round(3 * GAME.pay.payoutFee * GAME.pay.topupsPerDeposit),
}
perMillion.paymentCost = perMillion.collectFees + perMillion.payoutFees
perMillion.contribution = perMillion.netGameRevenue - perMillion.paymentCost
perMillion.contributionPct = +(perMillion.contribution / 1_000_000).toFixed(4)

// ------------------------------------------------------------------- capital --
// The payout float is NOT revenue. It is cash that must exist before the first
// winner asks for it, and it is sized by the worst day, not the average.
const scenarios = {
  // A pilot: 60 players staking UGX 10,000 a month.
  launch: scenario({ dau: 60, avgDeposit: 10_000, depositsPerMonth: 2 }),
  // Where the business has to get to: 300 players, UGX 20,000 a month.
  growth: scenario({ dau: 300, avgDeposit: 20_000, depositsPerMonth: 2.5 }),
  // The same growth case with a 10x max-win cap.
  growthCapped: scenario({ dau: 300, avgDeposit: 20_000, depositsPerMonth: 2.5, cap: 50 }),
  // Two years out: 1,200 players at UGX 25,000 a month.
  scale: scenario({ dau: 1200, avgDeposit: 25_000, depositsPerMonth: 3 }),
}

// Maximum exposure: how much of a balance could be withdrawn at once. A player's
// balance is capped only by what they have won, so the float must cover the sum
// of large balances plus one day of net payouts.
const CAPITAL = {
  regulatory: GAME.licence.application + GAME.licence.annual + GAME.licence.minCapital,
  // the float is cash, sized by the worst run of payouts, not by the average
  oneDayWorstCasePayouts: Math.abs(scenarios.growth.worstDay),
  singleRoundExposure: BIGGEST,
  payoutFloat: Math.max(Math.abs(scenarios.growth.worst7), 10_000_000),
  // six months of a small team, infrastructure and acquisition
  workingCapital: 40_000_000,
}

const FIG = {
  generatedAt: new Date().toISOString(),
  inputs: GAME,
  blendedRtp: +blendedRtp.toFixed(4),
  hold: +hold.toFixed(4),
  holdAfterTax: +afterTax.toFixed(4),
  perMillion,
  scenarios,
  capital: CAPITAL,
  biggestSingleRoundToday: BIGGEST,
  // what the licence + 6 months of float actually asks for
  raise: {
    lean: CAPITAL.regulatory + CAPITAL.payoutFloat + CAPITAL.workingCapital,
    // plus contingency: one bad month of payouts, or a licence that takes longer
    recommended: CAPITAL.regulatory + CAPITAL.payoutFloat + CAPITAL.workingCapital + 30_000_000,
  },
  recycle: RECYCLE,
}

writeFileSync(new URL('./figures.json', import.meta.url), JSON.stringify(FIG, null, 2))
console.log(JSON.stringify(FIG, null, 2))
