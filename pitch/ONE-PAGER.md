# FloatBet — what it costs to get off the ground

**Short answer: UGX 385 million.**

Not because the software costs that — the software is built and live. It is
because a gambling licence in Uganda requires proof of UGX 250m in paid-up
capital, and because winners have to be paid on the day they win.

|  | UGX | Why it is that number |
|---|---|---|
| Regulatory capital | **300m** | UGX 25m application + UGX 25m annual licence + **UGX 250m paid-up capital** the NLGRB verifies with your bank |
| Payout float | **15m** | Cash held at the PSP so withdrawals are instant — about a week of staked money, liquid |
| Operating runway | **40m** | Six months: small team, infrastructure, PSP integration, acquisition at UGX 20k+ deposits |
| Contingency | **30m** | One bad payout month, or a licence that takes longer than the plan |
| **Total** | **385m** | All of it is cash held or working capital — none of it is spend on building software |

---

## The two rates, and why they are what they are

The arcade returns **80%** to players on ordinary play and **65%** while a player
has a float outstanding. Both are disclosed: on the game screen, in the rules, and
in the fairness panel. The paytables behind them are 96–99%, so this is a
deliberate commercial decision, not a technical accident, and a reader should
treat it as the first thing to push back on.

It is also the difference between a business and a hole. At 99% the operator keeps
1% of turnover; after Uganda's 30% gross gaming revenue tax, mobile-money
collections and a flat payout fee, a million shillings staked *loses* money. At
80% it keeps this:

| Per UGX 1,000,000 staked | UGX |
|---|---|
| House win | +140,650 |
| 30% gaming tax | −42,195 |
| Payment fees (2.5% collection + UGX 1,500 per payout, 1.6 withdrawals per deposit) | −15,533 |
| Referral rewards (2% of house profit) | −2,813 |
| **Left over** | **+80,109** |

Blended across arcade play, slots at 96.25% and a 4%-margin sportsbook, that is
**85.93% RTP — a 14.07% hold**, and
9.85% after the gaming tax. The break-even return rate is
**98%**: below that, payment fees outrun the margin. That single number governs
the business more than any other, which is why it is the one chart we would talk
through first.

---

## What is already built (so the money is not for development)

14 games, all settled **server-side** against verifiable seeds, each with its
return rate stored in the database rather than buried in the paytable. A sportsbook
on a live odds feed with a 4% margin. Mobile-money deposits and payouts. A
float-credit product with a 6% daily levy — and a 65% session rate while it is
outstanding, applied as a multiplier scale so it lands exactly, per game. Referrals.
Support. An admin console that reconciles the ledger to the wallet and shouts when
it does not. Deployed, tested, in production.

---

## Payout exposure — the risk that was not in the model

Stakes are capped at UGX 100,000 per round; wins were **not** capped. At a 450×
target that was a **UGX 45,000,000 payout from one spin** — four and a half times
the float, possible in week one.

**We capped a round at 50× the stake** (UGX 5,000,000 at the maximum stake) and
shipped it. The cap is a database setting, not a constant, because it should rise
as the float grows. The multiplier the player rolled is still the multiplier the
board animates; a capped round is labelled capped on their screen and in the
ledger. Paying less than the board shows, silently, would be the one thing this
product must never do.

| At 300 players, 180 simulated days | Uncapped | 50× cap |
|---|---|---|
| Largest single payout | UGX 342,539 | UGX 104,150 |
| Worst day | −UGX 47,977 | +UGX 105,650 |
| Median day's profit | UGX 310,419 | UGX 310,850 |

Capping does not change the average — the house edge already saw to that — but it
cuts the tail, and the tail is what empties a young operator's float. With the cap
there is not a single losing day in 180; without it there is one, and it costs more
than a week's margin. It is also a worse product for a player chasing a jackpot, and
we took that trade deliberately.

---

## Six-month projection

Turnover is built from the bottom — players × deposits per month × deposit size
× 3× recycling — not from a guess at taps per session. Gaming tax, payment fees
and referrals are all charged.

| Scenario | Players | Deposit/mo | Turnover (6mo) | GGR | Payment cost | Net |
|---|---|---|---|---|---|---|
| Pilot | 60 | UGX 10,000 | UGX 21.6m | UGX 3.0m | UGX 1.9m | +UGX 158k |
| Growth | 300 | UGX 20,000 | UGX 270.0m | UGX 38.0m | UGX 13.1m | +UGX 12.8m |
| Scale (24mo) | 1,200 | UGX 25,000 | UGX 1.62bn | UGX 227.9m | UGX 65.3m | +UGX 89.6m |

The pilot clears its costs with **60 players**. That is the claim worth testing:
the unit economics are positive before there is a business to grow, so every
additional player is margin rather than a step toward profitability.

---

## The ask

**UGX 385m**, structured as partnership investment. None of it is development
spend: UGX 250m is the regulator's paid-up capital requirement and stays in the
company's bank account, verifiable at any time. What the partnership adds beyond
money: a Ugandan entity able to hold the licence, a banking relationship, and the
patience for a low-margin business to compound.

The equity split is a separate conversation. We would rather price it off a paid
pilot's real numbers than invent a valuation before the first paying player.

Four things we are explicitly *not* claiming: that an 80% return will hold players
used to 96%, that mobile-money fees will fall, that deposits will grow faster than
moderately, or that the 2026 tax regime will not get worse. If the 30% rate rises
again, this model breaks and we would say so before you found out.

---

*Every figure here is generated from the live codebase by `pitch/model.mjs` and
`pitch/payments.mjs`. Re-run them and the tables change. Full deck:
`pitch/FloatBet-Investor-Deck.pdf`. Tax position reflects the 2026 amendments —
confirm with a Ugandan tax adviser before close. 18+.*
