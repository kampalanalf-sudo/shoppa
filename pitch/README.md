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
```

Requires `matplotlib`, `reportlab` and `pillow` for the Python steps:

```bash
pip install --break-system-packages matplotlib reportlab pillow
```

## What is here

| File | What it is |
|---|---|
| `FloatBet-Investor-Deck.pdf` | The deck. Eight pages, send as-is. |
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

1. **Recycling — 3× per deposit.** How many times a deposited shilling is staked
   before it leaves. At 2× the business is close to unviable; at 5× it is
   comfortable. This is measurable from `rounds` and `payment_orders` after a
   month of real play, and should be replaced with the measured figure.
2. **The flat UGX 1,000 payout fee.** Published Ugandan PSP rates range from a
   flat fee to 0.1–0.3% of payout. At a percentage the entire economics change
   (`payments.mjs` shows both). Get a quote in writing before quoting this deck.

## The two numbers the whole deck rests on

**UGX 1,083.** What one million shillings staked loses, at the PSP prices we can
see today. House win 21,250 → 30% GGR tax −6,375 → 15,533 in payment fees →
425 in referrals. Every scenario in the deck is negative for this one reason.

**UGX 128,120.** The deposit at which a player stops being a loss. The withdrawal
fee is flat, so it does not shrink with the ticket; below this line the fee eats
the entire house margin on the deposit. At 0.3% of payouts instead of a flat fee,
it collapses to nothing and the business works at ordinary Ugandan ticket sizes.

Those two numbers are why the ask is what it is and why the first commercial task
is a PSP negotiation, not a marketing plan.

## Where the external figures come from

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
