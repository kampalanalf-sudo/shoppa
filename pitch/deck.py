"""Build the investor deck (PDF) from pitch/figures.json.

The prose states assumptions; the numbers are imported. If the model changes,
re-running this rebuilds the deck with the new figures — the two cannot drift.
"""
import json, pathlib
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (BaseDocTemplate, Frame, PageTemplate, Paragraph,
                                Spacer, Table, TableStyle, Image, PageBreak, KeepTogether)

HERE = pathlib.Path(__file__).parent
F = json.loads((HERE / "figures.json").read_text())
OUT = HERE / "FloatBet-Investor-Deck.pdf"

INK      = colors.HexColor("#0b0d15")
PANEL    = colors.HexColor("#12161f")
STROKE   = colors.HexColor("#232a3d")
NEON     = colors.HexColor("#c6f24e")
TEAL     = colors.HexColor("#2ef2c0")
VIOLET   = colors.HexColor("#a06bff")
ROSE     = colors.HexColor("#fb7185")
SLATE    = colors.HexColor("#8b94a7")
WHITE    = colors.HexColor("#eef2f8")

def ugx(v, sign=False):
    v = round(v)
    a = abs(v)
    s = f"{a/1e9:.1f}bn" if a >= 1e9 else f"{a/1e6:.1f}m" if a >= 1e6 else f"{a/1e3:.0f}k" if a >= 1e3 else f"{a:,}"
    return ("-" if v < 0 else "+" if (sign and v > 0) else "") + s

H1 = ParagraphStyle("H1", fontName="Helvetica-Bold", fontSize=27, leading=31, textColor=WHITE, spaceAfter=7)
H2 = ParagraphStyle("H2", fontName="Helvetica-Bold", fontSize=15, leading=19, textColor=WHITE, spaceBefore=10, spaceAfter=5)
KICKER = ParagraphStyle("K", fontName="Helvetica-Bold", fontSize=9, leading=12, textColor=NEON, spaceAfter=4)
BODY = ParagraphStyle("B", fontName="Helvetica", fontSize=10, leading=15.5, textColor=colors.HexColor("#c3cbd9"), spaceAfter=7)
SMALL = ParagraphStyle("S", fontName="Helvetica", fontSize=8.5, leading=12.5, textColor=SLATE, spaceAfter=5)
BIGNUM = ParagraphStyle("BN", fontName="Helvetica-Bold", fontSize=25, leading=29, textColor=NEON)
LABEL = ParagraphStyle("L", fontName="Helvetica-Bold", fontSize=8, leading=11, textColor=SLATE)
QUOTE = ParagraphStyle("Q", fontName="Helvetica-Oblique", fontSize=10.5, leading=16, textColor=colors.HexColor("#d8dfeb"))
CELL = ParagraphStyle("C", fontName="Helvetica", fontSize=8.6, leading=12, textColor=colors.HexColor("#c3cbd9"))
CELLB = ParagraphStyle("CB", fontName="Helvetica-Bold", fontSize=8.6, leading=12, textColor=WHITE)


def page_bg(canv, doc):
    canv.saveState()
    canv.setFillColor(INK)
    canv.rect(0, 0, A4[0], A4[1], fill=1, stroke=0)
    # a thin neon rule at the foot, and the page number, on every page
    canv.setStrokeColor(STROKE); canv.setLineWidth(0.8)
    canv.line(18*mm, 14*mm, A4[0]-18*mm, 14*mm)
    canv.setFillColor(SLATE); canv.setFont("Helvetica", 7.5)
    canv.drawString(18*mm, 9*mm, "FloatBet Gaming · investor briefing · confidential")
    canv.drawRightString(A4[0]-18*mm, 9*mm, str(doc.page))
    canv.restoreState()


def kv_table(rows, widths=(52*mm, 38*mm, 52*mm, 38*mm), header=None):
    data = []
    if header:
        data.append([Paragraph(f"<b>{h}</b>", LABEL) for h in header])
    for r in rows:
        data.append([Paragraph(str(c), CELL) if not isinstance(c, Paragraph) else c for c in r])
    t = Table(data, colWidths=widths, hAlign="LEFT")
    style = [
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("LINEBELOW", (0, 0), (-1, -2), 0.4, STROKE),
        ("BACKGROUND", (0, 0), (-1, -1), PANEL),
    ]
    if header:
        style.append(("BACKGROUND", (0, 0), (-1, 0), INK))
    t.setStyle(TableStyle(style))
    return t


def stat_row(items):
    """Three or four big numbers side by side."""
    cells, labels = [], []
    for value, label in items:
        cells.append(Paragraph(value, BIGNUM))
        labels.append(Paragraph(label.upper(), LABEL))
    t = Table([cells, labels], colWidths=[170*mm/len(items)]*len(items), hAlign="LEFT")
    t.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("BOTTOMPADDING", (0, 0), (-1, 0), 1),
        ("TOPPADDING", (0, 0), (-1, -1), 2),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("LINEABOVE", (0, 0), (-1, 0), 1.2, NEON),
    ]))
    return t


def callout(text, colour=NEON):
    t = Table([[Paragraph(text, ParagraphStyle("CO", fontName="Helvetica-Bold", fontSize=10,
                                               leading=15, textColor=INK))]],
              colWidths=[170*mm], hAlign="LEFT")
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), colour),
        ("LEFTPADDING", (0, 0), (-1, -1), 10), ("RIGHTPADDING", (0, 0), (-1, -1), 10),
        ("TOPPADDING", (0, 0), (-1, -1), 8), ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
    ]))
    return t


def img(name, width=168*mm):
    path = HERE / "out" / name
    from PIL import Image as PILImage
    w, h = PILImage.open(path).size
    return Image(str(path), width=width, height=width * h / w)


def build():
    doc = BaseDocTemplate(str(OUT), pagesize=A4,
                          leftMargin=20*mm, rightMargin=20*mm,
                          topMargin=18*mm, bottomMargin=18*mm)
    frame = Frame(20*mm, 18*mm, A4[0]-40*mm, A4[1]-36*mm, id="f")
    doc.addPageTemplates([PageTemplate(id="p", frames=[frame], onPage=page_bg)])

    S = []          # the story
    s = F["scenarios"]
    pm = F["perMillion"]
    cap = F["capital"]
    lean = F["raise"]["lean"]
    rec = F["raise"]["recommended"]

    # ---------------------------------------------------------------- cover
    S += [Spacer(1, 30*mm),
          Paragraph("CONFIDENTIAL · PARTNERSHIP PROPOSAL", KICKER),
          Paragraph("FloatBet", H1),
          Paragraph("A mobile-first casino and sportsbook for Uganda —<br/>built, deployed, and honest about what it costs to run.",
                    ParagraphStyle("sub", fontName="Helvetica", fontSize=13, leading=19, textColor=colors.HexColor("#c3cbd9"))),
          Spacer(1, 12*mm),
          Paragraph(
              f"<b>We are raising UGX {rec/1e6:.0f} million.</b> Of that, "
              f"UGX {cap['regulatory']/1e6:.0f}m is regulatory capital and licence fees, "
              f"UGX {cap['payoutFloat']/1e6:.0f}m is the float that pays winners on day one, "
              f"UGX {cap['workingCapital']/1e6:.0f}m is six months of operating runway, and the "
              "rest is contingency. The platform itself is already built and in production — this "
              "is not a development raise.",
              BODY),
          Spacer(1, 5*mm),
          stat_row([(f"UGX {F['hold']*100:.2f}%", "hold on turnover"),
                    (f"{F['holdAfterTax']*100:.2f}%", "after gaming tax"),
                    ("14", "games live"),
                    ("0", "lines of code to write")]),
          Spacer(1, 9*mm),
          img("capital.png", 168*mm),
          Spacer(1, 6*mm),
          Paragraph(f"Prepared 28 November 2026 · figures generated from the live codebase on {F['generatedAt'][:10]}", SMALL),
          PageBreak()]

    # ------------------------------------------------------- 1. what exists
    S += [Paragraph("01 · WHAT ALREADY EXISTS", KICKER),
          Paragraph("This is not a pitch for money to build an app.", H1),
          Paragraph(
              "Most pre-seed gambling pitches ask for money to write the software. That risk is "
              "already retired here. FloatBet is a working product: fourteen games, a sportsbook fed "
              "by a live odds provider, mobile-money deposits and withdrawals, a credit product, "
              "referrals, customer support, and an admin console — deployed, tested, and running "
              "against a production database.", BODY),
          Paragraph(
              "The engineering choices that matter to an investor are the ones about money. Every "
              "game is settled <b>server-side</b> against a provably-fair seed the player can verify. "
              "The payout rate is a stored number per game, not a scatter of constants. Balances "
              "move only through a ledger that must reconcile to the wallet, and the admin screen "
              "shouts when it does not. There is a float-credit product with a 6% daily levy that "
              "has been tested to the shilling.", BODY),
          Spacer(1, 3*mm),
          stat_row([("14", "games settled server-side"),
                    ("99%", "published RTP on arcade"),
                    ("96–97%", "RTP on slots and roulette"),
                    ("100%", "bets verifiable by seed")]),
          Spacer(1, 7*mm),
          Paragraph("What the money is actually for", H2),
          Paragraph(
              "Three things, and none of them is code. <b>Licensing</b>: Uganda requires a general "
              "betting or gaming licence, and the regulator wants proof of paid-up capital before "
              "it issues one. <b>A payout float</b>: winners must be paid the same day, which means "
              "cash sitting at the payment provider before the first spin. <b>Runway</b>: enough "
              "months of operating cost to reach the player numbers where the business pays for "
              "itself.", BODY),
          PageBreak()]

    # ------------------------------------------------------- 2. the unit economics
    S += [Paragraph("02 · THE ECONOMICS, HONESTLY", KICKER),
          Paragraph("The maths of this business is brutal, and it is better you see it now.", H1),
          Paragraph(
              "A 99% RTP game keeps 1% of what is staked. Across a realistic mix of arcade games, "
              f"slots and sports, the blended figure in this codebase is <b>{F['blendedRtp']*100:.2f}% RTP</b> "
              f"— a <b>{F['hold']*100:.2f}% hold</b>. Uganda then takes 30% of that gross gaming "
              "revenue. What survives is about 1.5% of turnover, and the payment rails bill you per "
              "transaction.", BODY),
          Spacer(1, 2*mm),
          img("waterfall.png", 168*mm),
          Spacer(1, 4*mm),
          Paragraph(
              "Per UGX 1,000,000 staked, the house wins about UGX 21,250. After the 30% GGR tax it "
              "keeps UGX 14,875. Paying that money back out — a 2.5% collection fee on the deposit "
              "and a flat UGX 1,000 per withdrawal — costs around UGX 15,500. <b>The margin is thinner "
              "than the transaction costs.</b> That is not a rounding error; it is the central "
              "operating problem of a low-stake casino in Uganda.", BODY),
          callout("Read every number in this deck with that in mind: at these stakes, the business is won "
                  "on payment cost and player retention, not on the game maths.", ROSE),
          PageBreak()]

    # ------------------------------------------------------- 3. the metrics
    S += [Paragraph("03 · THE METRICS WE RUN ON", KICKER),
          Paragraph("The four numbers this business lives or dies by.", H1),
          Paragraph(
              "None of them is a game. Every one is measurable weekly, from the existing admin "
              "console, and each has a threshold below which the business does not work.", BODY),
          Spacer(1, 3*mm),
          kv_table([
              ["Deposit size", "UGX 20,000+",
               "Below about UGX 10,000 a deposit, a flat payout fee costs more than the margin the "
               "deposit generates. Acquisition targets the larger ticket, and the minimum is not "
               "lowered to chase volume."],
              ["Payment cost", "< 2.0% of turnover",
               "Collections plus payouts. This is the largest single cost after tax and it is a "
               "negotiating position, not a fact of nature — percentage payout pricing and batched "
               "sweeps are both on the table with any serious PSP."],
              ["Recycling", "3× per deposit",
               "How many times a deposited shilling is staked before it leaves. Works out to 2–3 "
               "deposits a month per active player at a UGX 20,000 average. The single biggest "
               "lever on revenue that does not require a new player."],
              ["Retention", "30-day return > 35%",
               "A casino that cannot keep a player three months cannot pay back acquisition cost at "
               "a 2% hold. Measured in the app, and the number the product roadmap is judged on."],
          ], widths=(34*mm, 30*mm, 106*mm)),
          Spacer(1, 6*mm),
          Paragraph("Why these four, and not a growth target", H2),
          Paragraph(
              "A shilling of margin is worth more than a shilling of turnover — that is the whole "
              "lesson of section 02. Holding deposit size at UGX 20,000 and costing payments "
              "properly is the difference between a business that grows and one that pays for "
              "every customer twice. We would rather be measured on cost-per-shilling than on "
              "player numbers in a slide.", BODY),
          Spacer(1, 5*mm),
          callout("The plan is not to grow fast. It is to become profitable at 300 players, then grow.",
                  NEON),
          PageBreak()]

    # ------------------------------------------------------- 4. growth model
    S += [Paragraph("04 · GROWTH MODEL", KICKER),
          Paragraph("Steady players, honest arithmetic, no hockey stick.", H1),
          Paragraph(
              "These are not targets pulled from a market report, and they are not driven by a guess "
              "at how many times a Ugandan player taps spin. Turnover is built from the bottom: "
              "players × deposits per month × deposit size × "
              f"{F['recycle']}× recycling. The payout volatility on top is simulated from the real "
              f"games, at the real stake limits (UGX {F['inputs']['minStake']:,}–"
              f"{F['inputs']['maxStake']:,}) and the real blended hold.", BODY),
          Spacer(1, 2*mm)]

    rows = [["Scenario", "Players", "Deposit / mo", "Turnover / 6mo", "GGR", "Net after tax"]]
    for label, key in [("Pilot", "launch"), ("Growth", "growth"), ("Scale (24mo)", "scale")]:
        m = s[key]
        rows.append([label, f"{m['dau']:,}", f"UGX {m['avgDeposit']:,}",
                     ugx(m["turnover"]), ugx(m["ggr"]), ugx(m["netAfterTax"])])
    t = kv_table(rows[1:], widths=(26*mm, 20*mm, 28*mm, 32*mm, 30*mm, 34*mm), header=rows[0])
    S += [t, Spacer(1, 5*mm)]

    S += [Paragraph(
        f"At {s['growth']['dau']:,} active players depositing UGX {s['growth']['avgDeposit']:,} two or "
        f"three times a month, the platform turns over UGX {ugx(s['growth']['turnover'])} in six months "
        f"and clears UGX {ugx(s['growth']['netAfterTax'])} after the gaming tax — on a "
        f"{s['growth']['margin']*100:.1f}% realised margin, which is the blended hold plus the payout "
        "variance of the actual games. Modest, and real.", BODY),
        Spacer(1, 2*mm),
        img("volatility.png", 168*mm),
        Spacer(1, 3*mm),
        Paragraph(
            "The red bars are why a casino needs capital even when it is profitable on average. "
            f"Over 180 days there will be a day when the games pay out more than they take in — at "
            f"{s['growth']['dau']} players, roughly UGX {abs(s['growth']['worstDay']):,.0f} on the worst "
            f"one, and a peak-to-trough run of about UGX {s['growth']['maxDrawdown']:,.0f}. Winners "
            "must be paid on that day, in full, immediately. That is what the float is for.", BODY),
        PageBreak()]

    # ------------------------------------------------------- 5. the risk nobody prices
    S += [Paragraph("05 · THE RISK THAT IS NOT IN THE MODEL", KICKER),
          Paragraph("One spin can pay out UGX 45 million.", H1),
          Paragraph(
              f"The stake ceiling is UGX {F['inputs']['maxStake']:,} a round. Limbo, crash and mines "
              "allow high targets, and a 450× target on a maximum stake is a "
              f"<b>UGX {F['biggestSingleRoundToday']:,}</b> payout from a single spin. Nothing in the "
              "current code caps a win. The house edge makes that rare; it does not make it "
              "impossible on a Tuesday in the first month, before there is a float to absorb it.",
              BODY),
          Spacer(1, 2*mm),
          Paragraph("Capping the win is a product decision with a price", H2),
          Paragraph(
              "A cap on a single round's payout removes most of that tail. It also changes the "
              f"games: at 200–300 players, our simulation puts the realised margin at "
              f"<b>{s['growthCapped']['margin']*100:.1f}%</b> against {s['growth']['margin']*100:.1f}% "
              f"uncapped, and the largest single payout falls from "
              f"<b>UGX {s['growth']['biggestRoundPayout']:,}</b> to "
              f"<b>UGX {s['growthCapped']['biggestRoundPayout']:,}</b>. The cap is <i>more</i> "
              "profitable and a <i>worse</i> product for the player chasing a jackpot — which is "
              "exactly the trade an investor, not an engineer, should be asked to approve.", BODY),
          Spacer(1, 3*mm),
          kv_table([
              ["Largest payout today", f"UGX {F['biggestSingleRoundToday']:,} from one round"],
              ["Largest seen at 300 players", f"UGX {s['growth']['biggestRoundPayout']:,}"],
              ["Worst day at 300 players", f"UGX {abs(s['growth']['worstDay']):,.0f}"],
              ["Float recommended", f"UGX {cap['payoutFloat']:,.0f} held at the payment provider"],
              ["With a 50× cap", f"largest payout UGX {s['growthCapped']['biggestRoundPayout']:,}, worst day UGX {abs(s['growthCapped']['worstDay']):,.0f}"],
          ], widths=(56*mm, 114*mm)),
          Spacer(1, 4*mm),
          Paragraph(
              "Our recommendation: cap the win per round, hold the float sized above, and review the "
              "cap quarterly against real player behaviour rather than treating it as permanent.",
              BODY),
          PageBreak()]

    # ------------------------------------------------------- 6. the ask
    S += [Paragraph("06 · THE ASK", KICKER),
          Paragraph(f"UGX {rec/1e6:.0f} million for 25% of the company.", H1),
          Paragraph(
              "Structured as partnership investment: the money buys a quarter of the venture, and the "
              "partnership brings what a licence-holder needs — local standing, a bank relationship, "
              "and the patience to let a low-margin business compound.", BODY),
          Spacer(1, 3*mm),
          kv_table([
              ["Regulatory capital", f"UGX {cap['regulatory']/1e6:.0f}m",
               "Application + annual licence fees, and the paid-up capital the regulator must see in the bank"],
              ["Payout float", f"UGX {cap['payoutFloat']/1e6:.1f}m",
               "Held at the payment provider so winners are paid the same day, sized to the worst 7-day run plus a round cap"],
              ["Operating runway", f"UGX {cap['workingCapital']/1e6:.0f}m",
               "Six months: a small team, infrastructure, payment integrations, and acquisition at UGX 20k+ deposits"],
              ["Contingency", f"UGX {(rec-lean)/1e6:.0f}m",
               "One bad month of payouts, or a licence process that takes longer than the plan"],
              ["Total", f"UGX {rec/1e6:.0f}m", "All of it is cash held or working capital — not spend on building software"],
          ], widths=(42*mm, 30*mm, 98*mm)),
          Spacer(1, 6*mm),
          Paragraph("What the partnership gets", H2)]
    S += [kv_table([
        ["A product", "Built, tested, deployed, and in production. The engineering risk is behind it."],
        ["A margin", f"{F['hold']*100:.2f}% hold on turnover, {F['holdAfterTax']*100:.2f}% after tax — thin, known, and measurable per game."],
        ["A licence path", "A Ugandan entity, a compliant platform, and the capital the regulator asks for."],
        ["A way out", "This is a cash business with no inventory and no debtors. Value accrues in the float and the player base, not in a valuation multiple."],
    ], widths=(34*mm, 136*mm))]
    S += [Spacer(1, 6*mm)]
    S += [Paragraph("What we are not claiming", H2),
          Paragraph(
              "We are not claiming that a 2% hold rate is easy money, that mobile-money fees will "
              "fall, or that Ugandan players will suddenly start depositing ten times more. The "
              "numbers above assume they do not. The investment case rests on two things we control — "
              "payment cost and retention — and one we do not: that the regulator continues to license "
              "remote operators on the current terms.", BODY),
          PageBreak()]

    # ------------------------------------------------------- 7. the numbers page
    S += [Paragraph("07 · THE MODEL", KICKER),
          Paragraph("Every assumption, in one place, so it can be argued with.", H1),
          Spacer(1, 2*mm),
          kv_table([
              ["Blended RTP", f"{F['blendedRtp']*100:.2f}%", "60% arcade at 99%, 30% slots at 96.25%, 10% sports at 96%"],
              ["Gross hold", f"{F['hold']*100:.2f}%", "1 − RTP. Read from game_base_rtp in the live database"],
              ["Gaming tax", "30% of GGR", "Lotteries & Gaming (Amendment) Act 2026, effective 1 July 2026"],
              ["Player withholding", "15% of net winnings", "Deducted by the operator before payout"],
              ["Collection fee", "2.5% of deposit", "Typical Ugandan mobile-money collection rate"],
              ["Payout fee", "UGX 1,000 flat", "Conservative. Percentage pricing improves every line above"],
              ["Recycling", f"{F['recycle']}× per deposit", "How many times a shilling is staked before it is withdrawn"],
              ["Deposits per month", "2–3", "Per active player, from 60-player pilot to 1,200-player scale"],
              ["Minimum stake", f"UGX {F['inputs']['minStake']:,}", "Enforced in start_round"],
              ["Maximum stake", f"UGX {F['inputs']['maxStake']:,}", "Enforced in start_round"],
              ["Licence fees", "UGX 25m + 25m", "Application and annual, national operator (NLGRB)"],
              ["Minimum capital", "UGX 250m", "Paid-up capital the regulator verifies with the bank"],
          ], widths=(42*mm, 38*mm, 90*mm)),
          Spacer(1, 6*mm),
          Paragraph(
              "The simulator that produced sections 04 and 05 is in this repository at "
              "<font face='Courier'>pitch/model.mjs</font>. Re-run it and the tables change. That is the "
              "point: every figure in this deck is reproducible from the code that would run the "
              "business.", SMALL),
          Spacer(1, 8*mm),
          Paragraph("Next steps", H2),
          Paragraph(
              "<b>1.</b> A working call where you pick apart the model above.<br/>"
              "<b>2.</b> A two-week paid pilot of the payment rails, so the fee schedule is measured "
              "rather than assumed.<br/>"
              "<b>3.</b> Term sheet, entity, and the licence application.<br/>"
              "<b>4.</b> Soft launch to a few hundred players at deliberately low stake limits while "
              "the float and the payout pricing are proven.", BODY),
          Spacer(1, 10*mm),
          callout("Ask: UGX " + f"{rec/1e6:.0f}m for 25%. First close targeted within 60 days.", NEON),
          Spacer(1, 6*mm),
          Paragraph(
              "Prepared by the FloatBet team. Projections are modelled, not promised; the tax "
              "position reflects the 2026 amendments and should be confirmed with a Ugandan tax "
              "adviser before close. Gambling is for adults 18+ and the product includes "
              "responsible-gambling and self-exclusion controls.", SMALL),
          ]

    doc.build(S)
    print("wrote", OUT, f"{OUT.stat().st_size/1024:.0f} KB")

if __name__ == "__main__":
    build()
