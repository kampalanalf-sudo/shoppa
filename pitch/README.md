# pitch/

The investor materials, and the model behind them.

**The rule in this directory: no number is typed by hand.** Every figure in the
deck is generated from `figures.json`, which is generated from constants in this
repository — `game_base_rtp`, `start_round`'s stake limits, `feed_config.margin_pct`,
`referral_settings`, `float_levy_rate`. If the product changes, the pitch changes
with it, and the two cannot drift.

## Rebuild everything

```bash
node pitch/model.mjs       # figures.json — the whole model
python3 pitch/charts.py    # the four charts, in the app's palette
python3 pitch/deck.py      # FloatBet-Investor-Deck.pdf
python3 pitch/build_xlsx.py  # FloatBet-Model.xlsx
python3 pitch/brochure.py    # FloatBet-Brochure.pdf (player-facing)
```

Requires `matplotlib`, `reportlab` and `pillow` for the Python steps:

```bash
pip install --break-system-packages matplotlib reportlab pillow
```

## What is here

| File | What it is |
|---|---|
| `FloatBet-Brochure.pdf` | The PLAYER brochure. Three pages, A4, print- or WhatsApp-ready. |
| `brochure.py` | Builds it, from the app's own artwork in `public/art` |
| `FloatBet-Investor-Deck.pdf` | The investment deck. Ten pages, send as-is. |
| `ONE-PAGER.md` | The same argument in one page, for an email or a WhatsApp |
| `model.mjs` | Turnover, GGR, payout volatility, capital sizing |
| `payments.mjs` | The fee-waterfall model that decides whether a player is profitable |
| `charts.py` | The four charts |
| `deck.py` | Renders the PDF from `figures.json` |
| `FloatBet-Model.xlsx` | The same model with live formulas, so the partnership can change an assumption and watch the deck move |
| `build_xlsx.py` | Builds that workbook from `figures.json` |
| `figures.json` | Generated. Do not edit. |

## The two assumptions to attack first

Anyone reading this should push on these before anything else, because the whole
deck moves with them:

1. **The 80% return.** Whether players stay at 80% when the paytables advertise
   96–99% is the single biggest unknown in this document and the one the pilot
   measures. If retention collapses, nothing else here matters.
2. **Recycling — 3× per deposit.** How many times a deposited shilling is staked
   before it leaves. At 2× the business is close to unviable; at 5× it is
   comfortable. This is measurable from `rounds` and `payment_orders` after a
   month of real play, and should be replaced with the measured figure.
3. **The flat UGX 1,500 payout fee.** Published Ugandan PSP rates range from a
   flat fee to 0.1–0.3% of payout. At a percentage the entire economics change
   (`payments.mjs` shows both). Get a quote in writing before quoting this deck.

## Two audiences, one set of facts

The **investor deck** argues about the margin. The **brochure** sells the product.
They must not disagree on a single number, which is why both are generated and why
the brochure states the 80% / 65% return on the page in body type rather than
burying it in a footer. A brochure allowed to round the odds up would make every
other document here worthless — and it is the first thing a regulator would read.

The brochure's rule: it may be loud, but it may not be wrong.

## The two rates, and the number that follows

**80%** is what the arcade returns on ordinary play. **65%** is what it returns
while a player has a float outstanding (`gaming_settings.float_session_rtp`,
migration 0026, applied as a multiplier scale so it lands exactly per game). Both
are disclosed to the player on the game screen, in the rules and in the fairness
panel.

Neither is a technical property of the paytables — those are 96–99%. They are
commercial decisions, and this directory should be read as an argument about them
rather than a description of them.

**UGX 80,109.** What one million shillings staked keeps at that blended rate, after
the 30% GGR tax, mobile-money fees and referrals. At the old 99% arcade rate the
same million *lost* UGX 1,083, and the entire deck was an argument that a 1% hold
could not survive Uganda's cost structure. That argument is now settled the other
way, by charging more.

**98% is the break-even return rate.** Above it, payment fees outrun the margin.
The `breakeven.png` chart is that line, and it is the page to argue with first.

## Where the external figures come from## Where the external figures come from

- **Licence and capital:** NLGRB / Lotteries and Gaming (Fees) Regulations 2024 —
  UGX 25m application, UGX 25m annual for national operators, UGX 250m minimum
  paid-up capital.
- **Tax:** Lotteries & Gaming (Amendment) Act 2026 and Income Tax (Amendment) Act
  2026 — 30% of GGR, 15% withholding on players' net winnings, effective
  1 July 2026.
- **Payment fees:** published Ugandan PSP schedules (2.5% collections; UGX
  500–1,500 per payout, or 0.1–0.3%).

These move. Re-check them before sending, and put the date you checked in the
document.
