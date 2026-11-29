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
| `FloatBet-Brochure.pdf` | The PLAYER brochure. Four pages, A4, print- or WhatsApp-ready. The float leads it. Points at `floatbet.space`. |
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

### How the brochure handles the float

The float is the one thing a player cannot get from the site next door, so it
opens the brochure ("BROKE? PLAY ANYWAY.") and takes the whole of page 2.

Two claims are handled carefully, because both are the sort of claim that turns a
good product into a regulatory problem:

**"The only casino that lends players money."** Not printed as a bare
superlative. We have not surveyed every casino in the world and are not going to
say we have. Page 2 instead carries a four-row table comparing a float against a
deposit bonus, a free bet and a bookmaker advance on three testable columns —
whose money it is, whether you can withdraw it, and what it is repaid from — and
then states the honest version of the claim: *we could not find another operator
that hands a player real, non-withdrawable credit with no deposit first, and if
you know of one we would like to hear about it.* If evidence of a genuine
equivalent turns up, add a row; do not strengthen the sentence.

**"Only 18+."** Wrong, and was in the brochure three times. The Lotteries and
Gaming Act (No. 7 of 2016) sets **25** for casino games, sports betting and
bingo in Uganda — 18 applies only to the National Lottery — and the NLGRB's 2025
Responsible Gaming Directives require ID verification at registration. Every
reference in the brochure, including the footer, now says 25, and the closing
legal block says the ID check out loud. **Do not put 18+ back in.** The same
error was in `src/components/Chrome.tsx` (footer and "Audited RNG" chip) and in
`float_offer()`'s `age_confirmed` gate, which is an 18-level checkbox rather than
a verified 25; those are outstanding, see below.

### The age and the safety controls — now real

Both gaps this section used to record are closed, in migration
`0029_float_safety.sql`. The brochure can claim them because they exist:

1. **Age 25, against a date of birth.** `player_age_ok()` reads
   `profiles.date_of_birth` and refuses outright when it puts the player under
   25. `float_offer()` checks it first, before any other rule, and
   `request_float()` refuses because it asks `float_offer()`.
   The edge function gates `start_round` on it too, so no round or wager is
   created for an under-25 account.

   **The bug behind the old gap:** `Auth.tsx` has always collected a date of
   birth and sent it to `signUp({ data: { date_of_birth } })`. The
   `handle_new_user()` trigger read the username, name and avatar from that
   metadata and never read the date. The column sat on `profiles` since 0001,
   permanently null, read by nothing. The date was collected, checked in the
   browser, and discarded — so the only gate was the self-declared checkbox.
   `handle_new_user()` is replaced in 0029 and now stores it.

2. **Deposit limits and self-exclusion.** `play_limits` and `self_exclusions`
   tables, `set_play_limits()`, `apply_pending_limits()`, `deposit_headroom()`,
   `self_exclude()` and `blocked_for_play()`. Lowering a limit is immediate;
   raising one waits 24 hours. `float_offer()` refuses credit to a
   self-excluded player and to anyone who has hit a limit they set. The UI is
   `src/pages/Responsible.tsx`, reachable from the footer's "Responsible Gaming"
   and "Self Exclusion" links, which previously went to the support agents.

**Still outstanding, and honestly small:** the fallback in `player_age_ok()` for
accounts with no date of birth — those fall back to `age_confirmed` so the
migration would not switch off a running pilot. Every new signup stores a date,
so the set of such accounts only shrinks. Require a date of birth at
registration and the fallback can be deleted.

### Applied to production

`0029_float_safety.sql` was applied to the live project (`dtroufrfavmjldtlprpn`,
eu-west-1, Postgres 17) on 2026-11-14 via a Supabase migration, together with
`verify0029`-style checks. Before it ran, the live `float_offer()` and
`handle_new_user()` definitions were compared to this repo's 0023/0001
baselines and matched exactly, so nothing written only on the server was
overwritten. `supabase/rollback/0029_down.sql` restores both, captured from the
live database rather than retyped from the repo.

**The fallback earned its place on day one.** Of 19 live accounts, **zero** had
a date of birth — the old trigger had been discarding it since launch. Had
`player_age_ok()` required a date, applying this would have frozen every player
on the site. Two accounts are blocked: `arenaprobe` and `cloudafara`, both
`age_confirmed = false`, both with zero rounds and zero floats — accounts that
never completed the age acknowledgement, so the gate is correct to stop them.
The other 17 continue exactly as before.

Every account still reports `age_verified: false`, which is the honest state:
nobody on the platform has an evidenced date of birth yet. New signups now
store one. Until the existing 17 add theirs, the age gate is still effectively
the checkbox for them — which is why requiring a date of birth in the app, not
just accepting it, is the next piece of work.

**Drift found between the repo and production, unrelated to 0029:**

| Repo | Live | Consequence |
|---|---|---|
| `0027_player_sessions.sql` | absent | session address recording is not deployed |
| `0028_max_win_cap.sql` | absent from history, **present in the schema** | see below |
| — | `cashout_gates_remove_age_and_phone` | live cashout has no age or phone gate |

**Correction, and it matters.** I first reported that the 50× win cap was not
enforced in production. That was wrong. 0028 is not in the migration *history*
table, so `list_migrations` does not show it — but it was applied by another
route and the schema has it: `payout_limits` exists with
`max_win_multiple = 50`, `max_win_px()`, `max_win_multiple()` and
`set_max_win_multiple()` all exist, and both live settle functions compute
`v_cap := public.max_win_px(v_round.wager_px)`, clamp to it, and record
`capped`. Verified live: the cap computes to 50,000 on a 1,000 stake and
5,000,000 on the 100,000 maximum, and 0 of 41 settled rounds exceed it (largest
payout so far: 1,504 on a 100 stake).

The lesson is the general one: a migration missing from the history table is
evidence that the history is incomplete, not evidence that the change is
missing. Check `information_schema` and `pg_proc`, not the history listing.

The remaining real drift is `0027` (session addresses) — that one does look
genuinely undeployed, and it holds the privacy disclosure in
`src/pages/Privacy.tsx` together.

### How the database is tested

The SQL is not shipped on trust. `supabase/test/harness.mjs` runs every
migration against PGlite (Postgres 16 in WASM) with Supabase's platform layer
shimmed — `auth.users`, `auth.uid()`, the anon/authenticated/service_role roles,
`uuid-ossp`, and no-op `pg_cron`/realtime so the migrations load.
`supabase/test/float_safety.test.mjs` then tests behaviour, not just syntax:

```
npm run test:safety     # 42 assertions, all passing
npm run test:sql        # apply migrations only
```

It covers the age ladder (a 20-year-old refused with 60,000 deposited), the
ladder itself (2,000/5,000/15,000 unchanged), that `request_float()` cannot be
called directly by an ineligible player and does not credit the wallet, that a
limit raise is parked for 24 hours while a cut is instant, that a float is
refused at a deposit limit, and that signup persists a date of birth but stores
a malformed one as null.

**Five migrations still fail here and are not caused by 0029:** `0011` fails
because its function references `support_agents`, a table no migration creates,
so `support_route_score()` never lands and `0012`/`0013` cascade. `0016` has a
`b.balance_px` alias typo in a one-time peg migration and `0026` calls a
`game_edge()` that does not exist. They were already broken; they are recorded
here rather than quietly fixed in someone else's migration.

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
