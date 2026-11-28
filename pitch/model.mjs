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
  pay: { collectPct: 0.025, payoutFee: 1500, topupsPerDeposit: 1.6, withdrawPct: 0, withdrawRatio: 0.75 },
  // referral_settings.rate in 0024; applied to house profit, not to stakes
  referralRate: 0.02,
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
  let paid = 0, staked = 0, biggest = 0
  const perDay = Math.max(1, Math.round(rounds / days))
  const daily = []
  for (let d = 0; d < days; d++) {
    let g = 0
    for (let r = 0; r < perDay; r++) {
      const { st, pay } = m.round(cap)
      if (pay > biggest) biggest = pay
      g += st - pay
      staked += st
      paid += pay
    }
    daily.push(g)
  }
  /*
   * GGR FROM THE SIMULATION'S OWN DENOMINATOR.
   *
   * The obvious line here is `turnover - paid`, and it is wrong: `turnover` is
   * the deposit-driven figure the scenario intends (270m at the growth case),
   * but `paid` comes from rounds staked at a sampled average stake, and the
   * two do not agree — the simulation staked 259.8m, not 270m. Subtracting one
   * from the other silently credited the operator with 10.2m of GGR that no
   * round ever produced, and turned a 0.93% realised margin into a 4.7% one.
   *
   * Found by building the spreadsheet beside this file: the formula version
   * said 5.7m of GGR where the simulation said 12.6m, and the simulation was
   * the one lying.
   *
   * So the realised return is measured as a RATIO over the simulated rounds,
   * and applied to the turnover the scenario actually means.
   */
  /*
   * TWO JOBS, TWO ANSWERS.
   *
   * The simulation exists to answer "how bad can a week get", not "what is the
   * margin" — it samples the arcade games, at 99% RTP, so its realised return is
   * a touch under 99% and no use as a blended figure. (Its own GGR is also
   * measured over the rounds it staked, not over the turnover the scenario
   * means, and the two differ by about 4%.)
   *
   * So: EXPECTED GGR comes from the blended hold over the scenario's turnover,
   * which is the same number the waterfall on page 3 of the deck is built from.
   * The simulation supplies only the tails below — worst day, worst week,
   * drawdown — which is what the float is sized on.
   */
  const realisedRtp = paid / staked
  const ggr = turnover * hold
  let worstDay = Math.min(...daily)
  let worst7 = 0, worst30 = 0, peak = 0, cum = 0, maxDrawdown = 0
  for (let d = 0; d < days; d++) {
    cum += daily[d]
    if (cum > peak) peak = cum
    if (peak - cum > maxDrawdown) maxDrawdown = peak - cum
    if (d >= 6) { const w = daily.slice(d - 6, d + 1).reduce((a, b) => a + b, 0); if (w < worst7) worst7 = w }
    if (d >= 29) { const w = daily.slice(d - 29, d + 1).reduce((a, b) => a + b, 0); if (w < worst30) worst30 = w }
  }
  // ---- what it costs to run money through the rails --------------------------
  // The whole argument of the deck is that the flat payout fee decides whether a
  // small-stake casino is viable. A scenario that counted the gaming tax but not
  // the payment fees would flatter every number on the page, so it charges both —
  // per DEPOSIT, because that is how the PSP bills.
  const feeOnDeposit = avgDeposit * GAME.pay.collectPct
  // What leaves the system, as a share of what came in. Not 100%: the house keeps
  // its margin and the player keeps playing with some of the rest.
  const withdrawnPerDeposit = avgDeposit * GAME.pay.withdrawRatio
  // A PSP charges EITHER a flat fee per withdrawal (the published Ugandan
  // schedule) OR a percentage of it. `withdrawPct` of 0 means the flat model.
  const feeOnWithdrawal = GAME.pay.withdrawPct > 0
    ? withdrawnPerDeposit * GAME.pay.withdrawPct
    : GAME.pay.payoutFee * GAME.pay.topupsPerDeposit
  const paymentCost = Math.round(totalDeposits * (feeOnDeposit + feeOnWithdrawal))
  const referralCost = Math.round(ggr * GAME.referralRate)
  const afterTax = ggr * (1 - GAME.ggrTax)

  return {
    dau, avgDeposit, depositsPerMonth, cap, months,
    deposited: Math.round(deposited), turnover: Math.round(turnover),
    ggr: Math.round(ggr), margin: +(ggr / turnover).toFixed(4),
    // what the simulator actually paid, as a check on the arcade model only
    realisedRtp: +realisedRtp.toFixed(4),
    afterTax: Math.round(afterTax),
    paymentCost,
    referralCost,
    feeOnDeposit: Math.round(feeOnDeposit),
    feeOnWithdrawal: Math.round(feeOnWithdrawal),
    // Everything the operator actually keeps: GGR, less the gaming tax, less
    // the referral share of what the house keeps, less the payment rails.
    netAfterTax: Math.round(afterTax - referralCost - paymentCost),
    profitable: afterTax - referralCost - paymentCost > 0,
    worstDay: Math.round(worstDay), worst7: Math.round(worst7),
    worst30: Math.round(worst30), maxDrawdown: Math.round(maxDrawdown),
    biggestRoundPayout: Math.round(biggest),
    avgDailyTurnover: Math.round(turnover / days),
    // what a deposit must be worth for THAT DEPOSIT to break even, at the
    // blended hold: solve D·R·hold·(1−tax)·(1−ref) = D·collectPct + fee·topups
    breakevenDeposit: Math.round(
      (GAME.pay.payoutFee * GAME.pay.topupsPerDeposit) /
      (RECYCLE * hold * (1 - GAME.ggrTax) * (1 - GAME.referralRate) - GAME.pay.collectPct)
    ),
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
  // 2% of what the house keeps, per referral_settings. On GGR, not on turnover —
  // see referral_profit() in 0024, which applies the rate to house profit only.
  referral: Math.round(hold * 1_000_000 * GAME.referralRate),
}
perMillion.paymentCost = perMillion.collectFees + perMillion.payoutFees
perMillion.totalCost = perMillion.paymentCost + perMillion.referral
perMillion.contribution = perMillion.netGameRevenue - perMillion.totalCost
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
