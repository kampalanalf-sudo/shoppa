# FloatBet — what it costs to get off the ground

**Short answer: UGX 380 million.**

Not because the software costs that — the software is built and live. It is
because a gambling licence in Uganda requires proof of UGX 250m in paid-up
capital, and because winners have to be paid on the day they win.

|  | UGX | Why it is that number |
|---|---|---|
| Regulatory capital | **300m** | UGX 25m application + UGX 25m annual licence + **UGX 250m paid-up capital** the NLGRB verifies with your bank |
| Payout float | **10m** | Cash held at the PSP so withdrawals are instant. Sized to the worst 7-day run at 300 players, rounded up |
| Operating runway | **40m** | Six months: small team, infrastructure, PSP integration, acquisition at UGX 20k+ deposits |
| Contingency | **30m** | One bad payout month, or a licence that takes longer than the plan |
| **Total** | **380m** | All of it is cash held or working capital — none of it is spend on building software |

---

## The part that decides whether it works

At a 99% RTP the house keeps 1% of what is staked. Across arcade games, slots
and a 4%-margin sportsbook the blended figure in the live database is **97.87%
RTP — a 2.13% hold**. Uganda then takes 30% of gross gaming revenue (from 1 July
2026, per the Lotteries & Gaming (Amendment) Act 2026).

| Per UGX 1,000,000 staked | UGX |
|---|---|
| House win | +21,250 |
| 30% gaming tax | −6,375 |
| Payment fees (2.5% collection + UGX 1,500 per payout, 1.6 withdrawals per deposit) | −15,533 |
| Referral rewards (2% of house profit) | −425 |
| **Left over** | **−1,083** |

**The margin is thinner than the transaction costs.** Every million staked loses
the operator about UGX 1,083, and that is the central fact of this business.

One thing towers over everything else: **the payout fee is a flat cost per
withdrawal**. It is nothing on a large ticket and fatal on a small one. The
break-even deposit — the point at which the house margin on a deposit covers the
cost of taking it in and paying it back out — is **UGX 128,120**. Below that, every
player is a loss no matter how many of them there are. The three commercial
priorities follow directly: negotiate **percentage payout pricing**, acquire
**deposits above UGX 20,000**, and raise **recycling above 3×**.

---

## What is already built (so the money is not for development)

14 games, all settled **server-side** against verifiable seeds. A sportsbook on a
live odds feed with a 4% margin. Mobile-money deposits and payouts. A float-credit
product with a 6% daily levy. Referrals. Support. An admin console that reconciles
the ledger to the wallet and shouts when it does not. Deployed, tested, in
production.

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

| At 300 players | Uncapped | 50× cap |
|---|---|---|
| Largest single payout | UGX 342,539 | UGX 107,256 |
| Worst day | −UGX 383,368 | −UGX 252,911 |
| Realised margin | 4.7% | 5.0% |

Capping is more profitable and a worse product for a jackpot hunter. We took
that trade deliberately and review it quarterly.

---

## Six-month projection

Turnover is built from the bottom — players × deposits per month × deposit size
× 3× recycling — not from a guess at taps per session.

| Scenario | Players | Deposit/mo | Turnover (6mo) | GGR | Payment cost | Net |
|---|---|---|---|---|---|---|
| Pilot | 60 | UGX 10,000 | UGX 21.6m | UGX 1.4m | UGX 1.9m | −UGX 982k |
| Growth | 300 | UGX 20,000 | UGX 270.0m | UGX 12.6m | UGX 13.1m | −UGX 4.5m |
| Growth, 50× cap | 300 | UGX 20,000 | UGX 270.0m | UGX 13.5m | UGX 13.1m | −UGX 3.8m |
| Scale (24mo) | 1,200 | UGX 25,000 | UGX 1.62bn | UGX 76.7m | UGX 65.3m | −UGX 13.2m |

**Every one of them loses money at today's PSP prices, and that is the honest
position.** The loss is almost entirely the flat withdrawal fee. It is not a
prediction that the business cannot work — it is a statement of what has to be
true before it does, and every one of those things is a negotiation or a
measurement, not a hope.

---

## The ask

**UGX 380m**, structured as partnership investment. None of it is development
spend: UGX 250m is the regulator's paid-up capital requirement and stays in the
company's bank account, verifiable at any time. What the partnership adds beyond
money: a Ugandan entity able to hold the licence, a banking relationship, and the
patience for a low-margin business to compound.

The equity split is a separate conversation. We would rather price it off a paid
pilot's real numbers than invent a valuation before the first paying player.

Three things we are explicitly *not* claiming: that a 2% hold is easy money,
that a PSP will definitely quote percentage payout pricing, or that the 2026 tax
regime will not get worse. If the 30% rate rises again, this model breaks and we
would say so before you found out.

---

*Every figure here is generated from the live codebase by `pitch/model.mjs` and
`pitch/payments.mjs`. Re-run them and the tables change. Full deck:
`pitch/FloatBet-Investor-Deck.pdf`. Tax position reflects the 2026 amendments —
confirm with a Ugandan tax adviser before close. 18+.*
