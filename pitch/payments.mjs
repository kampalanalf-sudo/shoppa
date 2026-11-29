// How much of each deposit survives the payment rails.
//
// This is the number that decides whether a 2.1% hold rate can pay for itself,
// and it depends almost entirely on the PSP's payout fee shape. Ugandan PSPs
// publish both a flat per-payout fee (UGX 1,000–1,500) and a percentage
// (0.1–0.3%); they are wildly different at small ticket sizes.
const DEPOSIT = 10_000          // typical mobile-money top-up in UGX
const RECYCLE = 3               // turnover per shilling deposited
const HOLD = 0.0213             // blended, from game_base_rtp
const GGR_TAX = 0.30
const COLLECT_PCT = 0.025
const WITHDRAW_RATIO = 0.75     // of what they deposited, how much leaves again

const houseWin = DEPOSIT * RECYCLE * HOLD
const afterTax = houseWin * (1 - GGR_TAX)
const collectFee = DEPOSIT * COLLECT_PCT
const withdrawn = DEPOSIT * WITHDRAW_RATIO

const flat = (fee) => ({ label: `UGX ${fee.toLocaleString()} flat`, fee: fee })
const pct = (p) => ({ label: `${(p * 100).toFixed(2)}% of payout`, fee: withdrawn * p })

console.log(`per UGX ${DEPOSIT.toLocaleString()} deposited, recycled ${RECYCLE}x`)
console.log(`  turnover            ${(DEPOSIT * RECYCLE).toLocaleString()}`)
console.log(`  house win (2.13%)   ${Math.round(houseWin).toLocaleString()}`)
console.log(`  after 30% GGR tax   ${Math.round(afterTax).toLocaleString()}`)
console.log(`  collection fee 2.5% ${Math.round(collectFee).toLocaleString()}`)
console.log('')
for (const f of [flat(500), flat(1000), flat(1500), pct(0.001), pct(0.002), pct(0.003)]) {
  const contribution = afterTax - collectFee - f.fee
  const pctOfDeposit = (contribution / DEPOSIT) * 100
  console.log(`  payout fee ${f.label.padEnd(22)} ${Math.round(f.fee).toString().padStart(7)}  -> contribution ${Math.round(contribution).toString().padStart(6)}  (${pctOfDeposit.toFixed(1)}% of deposit)`)
}

// And the same table per 1,000,000 of TURNOVER, which is how investors think.
console.log('\nper UGX 1,000,000 of turnover:')
const perM = afterTax / RECYCLE, collectPerM = collectFee / RECYCLE, drawnPerM = withdrawn / RECYCLE
for (const f of [flat(500), flat(1000), flat(1500), pct(0.003)]) {
  const feePerM = f.label.includes('flat') ? (f.fee * (perM / DEPOSIT) * RECYCLE) : drawnPerM * (parseFloat(f.label) / 100)
  console.log(`  ${f.label.padEnd(22)} payment cost ${Math.round(collectPerM + feePerM).toString().padStart(6)}  contribution ${Math.round(perM - collectPerM - feePerM).toString().padStart(6)}`)
}
