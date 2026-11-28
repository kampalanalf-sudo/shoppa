#!/usr/bin/env python3
"""
Build pitch/FloatBet-Brochure.pdf — the player-facing brochure.

A different audience, and a different job from the investor deck:

  - An investor reads to find the risks. A player reads to find the fun, and will
    stop at the first paragraph.
  - So this is short, image-led, with the words short enough to read on a phone
    at arm's length.
  - The investor deck's honesty is not suspended here. The 80% return is stated on
    the page, in plain English, in a legible size — not buried in a footer. The
    rest of the brochure is allowed to be loud because that page is not a lie.

THE FLOAT IS THE ARGUMENT.

Everyone in this market offers a deposit bonus. A deposit bonus means putting money
in first. The float means we put the money in. That is the one thing here a player
cannot get next door, so it opens the brochure and gets its own spread.

The copy is careful about three things, because getting them wrong turns a good
product into a liability:

  1. It never says "the only casino in the world that lends". We have not surveyed
     the world, so we do not claim to have. The claim made instead is one we can
     stand behind in front of a regulator: here is how a float differs from a
     deposit bonus, a free bet and a bookmaker advance, and here are the terms.
  2. The cost is stated in the same type as the benefit — 6% a day after the first
     24 hours, on what is still owed.
  3. Gambling in Uganda is 25+, per the Lotteries and Gaming Act 2016. Not 18.
     Every reference says 25, and the responsible-gambling block says what we
     actually do.

Artwork is the app's own (public/art), so the brochure cannot promise a product
the product does not have.

Run: python3 pitch/brochure.py
"""

import pathlib

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas as pdfcanvas
from reportlab.platypus import (BaseDocTemplate, Frame, Image, KeepTogether,
                                PageBreak, PageTemplate, Paragraph, Spacer, Table,
                                TableStyle)
from PIL import Image as PILImage

HERE = pathlib.Path(__file__).resolve().parent
ART = HERE.parent / "public" / "art"
OUT = HERE / "FloatBet-Brochure.pdf"

W, H = A4

# ------------------------------------------------------------------ palette --
INK = colors.HexColor("#05070d")
INK2 = colors.HexColor("#0b0f18")
LIME = colors.HexColor("#c6f24e")
TEAL = colors.HexColor("#2ef2c0")
VIOLET = colors.HexColor("#a06bff")
GOLD = colors.HexColor("#f4c95d")
WHITE = colors.HexColor("#ffffff")
GREY = colors.HexColor("#9aa4b8")
BODY = colors.HexColor("#c8d0de")
LEGAL_AGE = 25

# ------------------------------------------------------------------- fonts --
# Helvetica-Bold for display: it is on every phone, and a brochure that needs a
# font download to render is a brochure that arrives looking wrong.
F_DISPLAY = "Helvetica-Bold"
F_BODY = "Helvetica"


def style(name, **kw):
    base = dict(fontName=F_BODY, fontSize=10, leading=14, textColor=WHITE,
                alignment=TA_LEFT, spaceAfter=0, spaceBefore=0)
    base.update(kw)
    return ParagraphStyle(name, **base)


S_HERO = style("hero", fontName=F_DISPLAY, fontSize=50, leading=52)
S_HERO_SUB = style("herosub", fontName=F_DISPLAY, fontSize=24, leading=28, textColor=LIME)
S_KICKER = style("kick", fontName=F_DISPLAY, fontSize=9, leading=12, textColor=LIME)
S_H1 = style("h1", fontName=F_DISPLAY, fontSize=27, leading=30)
S_H2 = style("h2", fontName=F_DISPLAY, fontSize=13, leading=16, textColor=LIME)
S_BODY = style("body", fontSize=9.6, leading=13.4, textColor=BODY)
S_SMALL = style("small", fontSize=7.6, leading=10.4, textColor=GREY)
S_CARD = style("card", fontName=F_DISPLAY, fontSize=14, leading=17)
S_CARD_SUB = style("cardsub", fontSize=8.4, leading=11, textColor=GREY)
S_CENTRE = style("centre", alignment=TA_CENTER)


# --------------------------------------------------------------- utilities --
def cover_image(path, width, height):
    """Crop-to-fill, so a portrait symbol does not arrive squashed."""
    width, height = float(width), float(height)
    src = PILImage.open(path).convert("RGB")
    sw, sh = src.size
    scale = max(width / sw, height / sh)
    nw, nh = int(sw * scale + 0.5), int(sh * scale + 0.5)
    src = src.resize((nw, nh), PILImage.LANCZOS)
    left = (nw - int(width)) // 2
    top = (nh - int(height)) // 2
    src = src.crop((left, top, left + int(width), top + int(height)))
    tmp = HERE / "out" / f".crop-{path.stem}-{int(width)}x{int(height)}.png"
    tmp.parent.mkdir(exist_ok=True)
    src.save(tmp)
    return Image(str(tmp), width=width, height=height)


def page_bg(c, doc):
    """Every page: near-black, with a soft lime bloom at the top."""
    c.saveState()
    c.setFillColor(INK)
    c.rect(0, 0, W, H, stroke=0, fill=1)
    # the bloom — concentric translucent circles, cheap and effective
    for i in range(9):
        r = (170 - i * 18) * mm
        c.setFillColor(colors.Color(0.78, 0.95, 0.31, alpha=0.008))
        c.circle(W * 0.5, H + 40 * mm, r, stroke=0, fill=1)
    # a hairline rule along the bottom for a printed edge
    c.setStrokeColor(colors.Color(1, 1, 1, alpha=0.06))
    c.setLineWidth(0.5)
    c.line(18*mm, 12*mm, W - 18*mm, 12*mm)
    c.restoreState()


def footer(c, doc):
    page_bg(c, doc)
    c.saveState()
    c.setFont(F_BODY, 6.8)
    c.setFillColor(GREY)
    c.drawString(18*mm, 7.5*mm,
                 "FloatBet Gaming · 25+ only · Play responsibly · Returns are disclosed on every game screen")
    c.drawRightString(W - 18*mm, 7.5*mm, f"{doc.page}")
    c.restoreState()


M = 18 * mm          # page margin
CW = W - 2 * M       # content width

# ------------------------------------------------------------------ the doc --
doc = BaseDocTemplate(str(OUT), pagesize=A4,
                      leftMargin=0, rightMargin=0, topMargin=0, bottomMargin=0,
                      title="FloatBet — The Float", author="FloatBet Gaming",
                      subject="FloatBet player brochure")
frame_full = Frame(0, 0, W, H, id="full", showBoundary=0,
                   leftPadding=M, rightPadding=M, topPadding=0, bottomPadding=0)
doc.addPageTemplates([
    PageTemplate(id="cover", frames=[frame_full], onPage=page_bg),
    PageTemplate(id="body", frames=[frame_full], onPage=footer),
])

def rule(width=CW, colour=colors.Color(1, 1, 1, 0.10), thickness=0.7):
    t = Table([[""]], colWidths=[width], rowHeights=[0.1])
    t.setStyle(TableStyle([("LINEABOVE", (0, 0), (-1, -1), thickness, colour)]))
    return t


def kicker(text):
    return Paragraph(text.upper(), S_KICKER)


def card(head, body, width, head_size=9.6, body_size=8.6, bg=INK2,
         border=colors.Color(1, 1, 1, 0.10), head_colour=WHITE, pad=3.6):
    """A bordered panel. Used for every tile in the brochure so it reads as one set."""
    t = Table([[Paragraph(
        f'<font name="{F_DISPLAY}" size="{head_size}" color="{hexs(head_colour)}">{head}</font>'
        f'<br/><font size="{body_size}" color="#9aa4b8">{body}</font>', S_BODY)]],
        colWidths=[width])
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), bg),
        ("BOX", (0, 0), (-1, -1), 0.7, border),
        ("LEFTPADDING", (0, 0), (-1, -1), pad * mm),
        ("RIGHTPADDING", (0, 0), (-1, -1), pad * mm),
        ("TOPPADDING", (0, 0), (-1, -1), pad * mm),
        ("BOTTOMPADDING", (0, 0), (-1, -1), pad * mm),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    return t


def hexs(colour):
    return "#" + colour.hexval()[2:]


# ============================================================ PAGE 1 — COVER ==
# The float is the first thing on the page. Not a tile, not a feature row: the
# headline, the hero image and the whole proposition.
S = []

hero = cover_image(ART / "hero.webp", CW, 82 * mm)
S += [Spacer(1, 9 * mm), hero, Spacer(1, 6 * mm)]
S += [kicker("Kampala · Uganda · 25+"), Spacer(1, 2 * mm)]
S += [Paragraph("BROKE?<br/>PLAY ANYWAY.", S_HERO), Spacer(1, 3.5 * mm)]
S += [Paragraph("We will lend you up to UGX 15,000<br/>to play with. No deposit first.", S_HERO_SUB)]

S += [Spacer(1, 5 * mm)]
S += [Paragraph(
    "Every other site makes you pay before the fun starts. We do it the other way round: "
    "<b>we put the money in, you play with it, and you pay us back out of what you win.</b> "
    "Nothing comes out of your pocket to get going — not a deposit, not a card, not a promise.",
    style("lede", fontSize=10.4, leading=15, textColor=colors.HexColor("#aab4c6")))]

S += [Spacer(1, 5 * mm)]

# Three numbers that answer "what would I actually get" before any adjectives.
how = [
    ("UGX 2,000", "First float.<br/>No deposit needed."),
    ("UGX 5,000", "After your<br/>first deposit."),
    ("UGX 15,000", "For regulars.<br/>UGX 50,000+ in."),
]
cells = [[Paragraph(f'<font name="{F_DISPLAY}" size="17" color="#c6f24e">{a}</font><br/>'
                    f'<font size="7.4" color="#9aa4b8">{b}</font>', S_CENTRE)
          for a, b in how]]
t = Table(cells, colWidths=[CW / 3] * 3, rowHeights=[21 * mm])
t.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), INK2),
    ("ALIGN", (0, 0), (-1, -1), "CENTER"),
    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ("BOX", (0, 0), (0, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.30)),
    ("BOX", (1, 0), (1, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.30)),
    ("BOX", (2, 0), (2, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.60)),
    ("INNERGRID", (0, 0), (-1, -1), 1.5, INK),
]))
S += [t]
S += [Spacer(1, 2 * mm)]
S += [Paragraph("The more you've played, the more we'll trust you with. The top line is UGX 15,000.",
                style("lad", fontSize=8, leading=11, textColor=GREY))]

S += [Spacer(1, 5 * mm), rule(), Spacer(1, 4.5 * mm)]

# The other half of the offer, still true, still important.
why = [
    ("14 games, built here",
     "Craters, Night Boda, Blue Mountain, Lift Off. Games about the city you live in — "
     "no imported reels with somebody else's skyline."),
    ("Winnings in minutes",
     "Straight back to the number you played from. MTN and Airtel, UGX 100 minimum in, "
     "UGX 1,000 minimum out."),
    ("The maths, out loud",
     "Arcade games return <b>80%</b> of everything staked; <b>65%</b> while a float is open. "
     "That is on the screen before you stake, every round."),
]
for title, body in why:
    row = Table([[Paragraph(title, style("wt", fontName=F_DISPLAY, fontSize=10.5, leading=13,
                                         textColor=LIME)),
                  Paragraph(body, S_BODY)]],
                colWidths=[44 * mm, CW - 44 * mm])
    row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.2 * mm),
    ]))
    S.append(row)

S += [Spacer(1, 4 * mm)]
cta = Table([[Paragraph("Get your first float · floatbet.space",
                        style("ctab", fontName=F_DISPLAY, fontSize=12.5, leading=15,
                              textColor=INK, alignment=TA_CENTER))]],
            colWidths=[CW], rowHeights=[13 * mm])
cta.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), LIME),
    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ("ALIGN", (0, 0), (-1, -1), "CENTER"),
]))
S += [cta]

# ======================================================== PAGE 2 — THE FLOAT ==
# The spread that does the work. Cost in the same size as the benefit: any page
# that hides a 6% daily levy in 7pt type is the page that gets us a complaint.
S += [PageBreak()]
S += [Spacer(1, 13 * mm), kicker("The float, in full"), Spacer(1, 1 * mm)]
S += [Paragraph("The only money here<br/>you didn't put in.", S_H1)]
S += [Spacer(1, 3 * mm)]
S += [Paragraph(
    "A deposit bonus is a reward for putting money in. A free bet is a coupon that "
    "expires. <b>A float is money we lend you</b> — it lands in your balance, it plays "
    "like cash, and you owe it back.", S_BODY)]

S += [Spacer(1, 6 * mm)]

# --- the four terms, in a 2x2 grid, cost first-class -------------------------
terms = [
    ("What it is", "Credit, not cash. It plays exactly like a balance and it can win "
                   "real money you can withdraw.", LIME),
    ("What it costs", "<b>Nothing for the first 24 hours.</b> After that, 6% a day on "
                      "whatever you still owe.", GOLD),
    ("How you pay it back", "Three instalments out of your balance, at 8, 16 and 24 "
                            "hours. Win and it clears itself.", TEAL),
    ("What it can't do", "It cannot be cashed out. With a float open you can only withdraw "
                         "what is above what you owe.", VIOLET),
]
half = (CW - 4 * mm) / 2
rows = []
for i in range(0, 4, 2):
    pair = []
    for head, body, col in terms[i:i + 2]:
        colw = half
        t = Table([[Paragraph(
            f'<font name="{F_DISPLAY}" size="10" color="{hexs(col)}">{head.upper()}</font>'
            f'<br/><font size="8.6" color="#c8d0de">{body}</font>', S_BODY)]], colWidths=[colw])
        t.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), INK2),
            ("BOX", (0, 0), (-1, -1), 0.7, colors.Color(0.78, 0.95, 0.31, 0.22)),
            ("LEFTPADDING", (0, 0), (-1, -1), 3.6 * mm),
            ("RIGHTPADDING", (0, 0), (-1, -1), 3.6 * mm),
            ("TOPPADDING", (0, 0), (-1, -1), 3.2 * mm),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3.2 * mm),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ]))
        pair.append(t)
    g = Table([pair], colWidths=[half, half], hAlign="LEFT")
    g.setStyle(TableStyle([
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (0, 0), 4 * mm),
        ("RIGHTPADDING", (1, 0), (1, 0), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.4 * mm),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    S += [g]

# --- a worked example. Numbers beat adjectives. ------------------------------
half = (CW - 4 * mm) / 2
S += [Spacer(1, 3 * mm)]
ex = Table([[Paragraph(
    '<font name="Helvetica-Bold" size="9.4" color="#c6f24e">WHAT IT ACTUALLY COSTS — '
    'A UGX 5,000 FLOAT</font><br/>'
    '<font size="8.8" color="#c8d0de">'
    'Hour 8: you repay UGX 1,667 of it. Hour 16: another 1,667. Hour 24: the last 1,666. '
    '<b>Total repaid: 5,000. Total cost: nothing.</b><br/>'
    'Miss those and the levy starts: 6% a day on what is still owed, which is UGX 300 a day '
    'on 5,000. It keeps running until the float is cleared, and it is always shown in the app '
    'before it is charged.'
    '</font>', S_BODY)]], colWidths=[CW])
ex.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), colors.Color(0.78, 0.95, 0.31, 0.06)),
    ("BOX", (0, 0), (-1, -1), 0.8, colors.Color(0.78, 0.95, 0.31, 0.40)),
    ("LEFTPADDING", (0, 0), (-1, -1), 4 * mm),
    ("RIGHTPADDING", (0, 0), (-1, -1), 4 * mm),
    ("TOPPADDING", (0, 0), (-1, -1), 3.4 * mm),
    ("BOTTOMPADDING", (0, 0), (-1, -1), 3.4 * mm),
]))
S += [ex]

# --- how it compares. This is the "only place you can" claim, made testably. --
S += [Spacer(1, 7 * mm), rule(), Spacer(1, 4 * mm)]
S += [Paragraph("“Borrow to play” — what that means elsewhere", S_H2)]
S += [Spacer(1, 2.4 * mm)]
S += [Paragraph(
    "Plenty of sites give you something extra. Almost none of them give you money you "
    "did not put in. Here is the difference, in a table, so you can check it:", S_BODY)]
S += [Spacer(1, 3.4 * mm)]

hdr = ["", "Money from<br/>your pocket", "Can you<br/>withdraw it", "Repay from<br/>winnings?"]
data = [[Paragraph(h, style("th", fontName=F_DISPLAY, fontSize=7.6, leading=9.6,
                            textColor=GREY, alignment=TA_CENTER)) for h in hdr]]

comp = [
    ("A deposit bonus", "Yes", "Winnings only", "n/a"),
    ("A free bet", "Yes", "Winnings only", "n/a"),
    ("Bookmaker advance", "Yes, later", "No", "Out of your next deposit"),
    ("A FloatBet float", "NO", "Winnings only", "YES, out of your balance"),
]
for name, a, b, c in comp:
    is_float = name.startswith("A FloatBet")
    col = "#c6f24e" if is_float else "#c8d0de"
    nm_style = style("cn", fontName=F_DISPLAY, fontSize=8.4, leading=10.6,
                     textColor=LIME if is_float else WHITE)
    cell_style = style("cc", fontSize=8, leading=10.2, textColor=BODY, alignment=TA_CENTER)
    data.append([Paragraph(name, nm_style),
                 Paragraph(f'<font color="{col}">{a}</font>', cell_style),
                 Paragraph(f'<font color="{col}">{b}</font>', cell_style),
                 Paragraph(f'<font color="{col}">{c}</font>', cell_style)])

comp_t = Table(data, colWidths=[CW * 0.26, CW * 0.22, CW * 0.24, CW * 0.28], hAlign="LEFT")
comp_t.setStyle(TableStyle([
    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ("BACKGROUND", (0, 1), (-1, 3), INK2),
    ("BACKGROUND", (0, 4), (-1, 4), colors.Color(0.78, 0.95, 0.31, 0.09)),
    ("BOX", (0, 4), (-1, 4), 0.9, colors.Color(0.78, 0.95, 0.31, 0.55)),
    ("LINEBELOW", (0, 0), (-1, 0), 0.6, colors.Color(1, 1, 1, 0.14)),
    ("LINEBELOW", (0, 1), (-1, 3), 0.4, colors.Color(1, 1, 1, 0.06)),
    ("LEFTPADDING", (0, 0), (-1, -1), 2.6 * mm),
    ("RIGHTPADDING", (0, 0), (-1, -1), 2.6 * mm),
    ("TOPPADDING", (0, 0), (-1, -1), 2.2 * mm),
    ("BOTTOMPADDING", (0, 0), (-1, -1), 2.2 * mm),
]))
S += [comp_t]
S += [Spacer(1, 2.6 * mm)]
S += [Paragraph(
    "That is the version of “the only place you can” we are willing to print. We have not "
    "audited every casino in the world, and we are not going to claim we have. What we will "
    "say is that <b>we could not find another one that hands a player real, withdrawable-the-"
    "winnings credit without a deposit first</b> — and that if you know of one, we would "
    "genuinely like to hear about it.",
    style("honest", fontSize=8.4, leading=11.8, textColor=GREY))]

# --- and when we say no. A lender that only advertises the yes is a lender -----
# you should not borrow from.
S += [Spacer(1, 5 * mm)]
S += [Paragraph("When we say no", S_H2)]
S += [Spacer(1, 2.4 * mm)]

nos = [
    ("One at a time",
     "No second float while the first is outstanding. Not a smaller one, not a top-up."),
    ("None in arrears",
     "Past 24 hours and unpaid? Borrowing closes until it clears — we don't roll a debt "
     "into a bigger debt."),
    ("Then out, for good",
     "A written-off float closes borrowing on that account permanently."),
    ("And the age is 25",
     "The Lotteries and Gaming Act 2016 sets 25, and we check an ID. Not 18. Not later."),
]
for i in range(0, 4, 2):
    pair = [card(h, b, half, head_size=9.2, body_size=8.2, pad=3.2)
            for h, b in nos[i:i + 2]]
    g = Table([pair], colWidths=[half, half], hAlign="LEFT")
    g.setStyle(TableStyle([
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (0, 0), 4 * mm),
        ("RIGHTPADDING", (1, 0), (1, 0), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3 * mm),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    S += [g]

# ======================================================= PAGE 3 — THE GAMES ===
S += [PageBreak()]
S += [Spacer(1, 13 * mm), kicker("What you play"), Spacer(1, 1 * mm)]
S += [Paragraph("Fourteen games. One of them<br/>is going to be your problem.", S_H1)]
S += [Spacer(1, 2 * mm)]
S += [Paragraph(
    "Every game is settled on our server against a seed you can check yourself. No "
    "rigged reels, no mystery results — the maths is public and it runs the same for "
    "everyone.", S_BODY)]
S += [Spacer(1, 5.5 * mm)]

# a 3 x 2 grid of the app's own game art
grid_art = [
    ("crash.webp", "Lift Off", "Cash out before it falls"),
    ("mines.webp", "Deep Mines", "Gems, mines, nerve"),
    ("limbo.webp", "High Limbo", "One multiplier. No limit."),
    ("plinko.webp", "Float Plinko", "Drop. Bounce. Multiply."),
    ("dice.webp", "Precision Dice", "Over or under, your call"),
    ("tower.webp", "Sky Tower", "Climb and take the money"),
]
tile_w = (CW - 2 * 4 * mm) / 3
tile_h = tile_w * 0.80
rows = []
for i in range(0, 6, 3):
    cells = []
    for fname, name, sub in grid_art[i:i + 3]:
        img = cover_image(ART / fname, tile_w, tile_h * 0.74)
        cells.append([img, Spacer(1, 1.6 * mm),
                      Paragraph(name, S_CARD), Paragraph(sub, S_CARD_SUB)])
    rows.append(cells)

for r in rows:
    inner_tables = []
    for cell in r:
        it = Table([[c] for c in cell], colWidths=[tile_w])
        it.setStyle(TableStyle([
            ("LEFTPADDING", (0, 0), (-1, -1), 0),
            ("RIGHTPADDING", (0, 0), (-1, -1), 0),
            ("TOPPADDING", (0, 0), (-1, -1), 0),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ]))
        inner_tables.append(it)
    g = Table([inner_tables], colWidths=[tile_w] * 3, hAlign="LEFT")
    g.setStyle(TableStyle([
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4 * mm),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4 * mm),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    S += [g]

S += [Spacer(1, 1 * mm)]

# --- the city slots, from their own symbol art -------------------------------
S += [rule(), Spacer(1, 4.5 * mm)]
S += [kicker("The city slots"), Spacer(1, 2 * mm)]
S += [Paragraph("Six slots with Kampala written all over them.",
                style("sloth", fontSize=10.2, leading=13.4, textColor=BODY))]
S += [Spacer(1, 3.6 * mm)]

slot_syms = [
    ("craters/boda.webp", "Craters", "crates &amp; delivery runs"),
    ("bonni/clyve.webp", "Bonni &amp; Clyve", "243 ways to win"),
    ("bazaar/bargain.webp", "Ghetto Bazaar", "bargain hunting"),
    ("bluemountain/georgie.webp", "Blue Mountain", "3 Georgies = free spins"),
    ("boda/helmet.webp", "Night Boda", "ride the city after dark"),
    ("chape/cash.webp", "Kwaff On Chape", "snitches &amp; fines"),
]
sw = (CW - 5 * 3.2 * mm) / 6
sh = sw * 1.06
strip = []
for rel, name, sub in slot_syms:
    f = ART / rel
    if not f.exists():
        f = ART / "craters" / "crate.webp"
    img = cover_image(f, sw, sh * 0.66)
    cell = Table([[img], [Spacer(1, 1.4 * mm)],
                  [Paragraph(f'<font name="{F_DISPLAY}" size="7.6" color="#ffffff">{name}</font><br/>'
                             f'<font size="6.2" color="#9aa4b8">{sub}</font>', S_CENTRE)]],
                 colWidths=[sw])
    cell.setStyle(TableStyle([
        ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    strip.append(cell)

g = Table([strip], colWidths=[sw] * 6, hAlign="LEFT")
g.setStyle(TableStyle([
    ("LEFTPADDING", (0, 0), (-1, -1), 0),
    ("RIGHTPADDING", (0, 0), (-1, -2), 3.2 * mm),
    ("RIGHTPADDING", (-1, 0), (-1, -1), 0),
    ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
    ("VALIGN", (0, 0), (-1, -1), "TOP"),
]))
S += [g]

# --- the sportsbook ----------------------------------------------------------
S += [Spacer(1, 4.5 * mm), rule(), Spacer(1, 4 * mm)]
if (ART / "sports-hero.webp").exists():
    S += [cover_image(ART / "sports-hero.webp", CW, 20 * mm), Spacer(1, 2.6 * mm)]
S += [Paragraph("Live football. Nine teams, real prices, every match day.",
                style("sp", fontName=F_DISPLAY, fontSize=12.5, leading=16, textColor=WHITE))]
S += [Spacer(1, 1.2 * mm)]
S += [Paragraph("Plus Neon Roulette for the table players — and a float if your balance "
                "runs out before payday.", S_BODY)]

# --- and the float works on all of it. Said plainly, because the small print of a
# --- competitor's bonus is usually where you find out it does not.
S += [Spacer(1, 4.5 * mm)]
S += [Paragraph("One float, every game", S_H2)]
S += [Spacer(1, 2 * mm)]
S += [Paragraph(
    "The float lands in your balance, so there is no list of games it will not play on. "
    "Rockets, mines, plinko, the city slots, the football — the same UGX 2,000 works on "
    "all of it, at the same 65% return while it is open. No wagering requirement, no "
    "“bonus funds only”, no game you are not allowed to touch.", S_BODY)]
S += [Spacer(1, 4 * mm)]

# A quiet strip to close the page. It is the whole product in one line.
band = Table([[Paragraph(
    '<font name="Helvetica-Bold" size="11" color="#c6f24e">No deposit. No card. '
    'No wagering rules.</font><font size="11" color="#c8d0de"> Just money, and a date '
    'to pay it back.</font>', S_CENTRE)]], colWidths=[CW])
band.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), INK2),
    ("BOX", (0, 0), (-1, -1), 0.7, colors.Color(0.78, 0.95, 0.31, 0.25)),
    ("TOPPADDING", (0, 0), (-1, -1), 4.5 * mm),
    ("BOTTOMPADDING", (0, 0), (-1, -1), 4.5 * mm),
    ("LEFTPADDING", (0, 0), (-1, -1), 5 * mm),
    ("RIGHTPADDING", (0, 0), (-1, -1), 5 * mm),
]))
S += [band]

# ===================================================== PAGE 4 — MONEY + TRUTH =
S += [PageBreak()]
S += [Spacer(1, 13 * mm), kicker("Money in, money out"), Spacer(1, 1 * mm)]
S += [Paragraph("Your winnings should not<br/>make you wait.", S_H1)]
S += [Spacer(1, 4 * mm)]

steps = [
    ("01", "Deposit from MTN or Airtel — or don't",
     "From your own number, no card and no bank visit. Or skip it entirely and start on a "
     "float: the first UGX 2,000 does not need a deposit behind it."),
    ("02", "Play",
     "From UGX 100 a round. Every stake limit is printed where you stake, not hidden."),
    ("03", "Withdraw to your phone",
     "Minimum UGX 1,000, straight back to the number you deposited from. With a float "
     "open, anything above what you owe goes out — the rest settles the loan first, and "
     "that is the deal."),
]
for num, title, body in steps:
    row = Table([[Paragraph(f'<font name="{F_DISPLAY}" size="22" color="#c6f24e">{num}</font>', S_CENTRE),
                  [Paragraph(title, style("st", fontName=F_DISPLAY, fontSize=11.5, leading=14)),
                   Spacer(1, 1 * mm),
                   Paragraph(body, S_BODY)]]],
                colWidths=[16 * mm, CW - 16 * mm])
    row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.6 * mm),
    ]))
    S += [row]

S += [Spacer(1, 2 * mm), rule(), Spacer(1, 5 * mm)]

# --- the honest block. Deliberately not small print. -------------------------
S += [Paragraph("The bit other sites put in small print", S_H2)]
S += [Spacer(1, 2 * mm)]
S += [Paragraph(
    "Our arcade games return an average of <b>80% of everything staked</b> to players — "
    "<b>65% while you have a float outstanding</b>. Over a long run the house keeps about "
    "a fifth. It is not a secret, it is not a footnote, and it is on every game screen "
    "before you stake a shilling.", S_BODY)]
S += [Spacer(1, 3 * mm)]
S += [Paragraph(
    "That is how every casino works. What is unusual is saying it here, in the same size "
    "type as the jackpots — and saying that a float is a loan. The levy is real money. "
    "Borrowing to gamble is not free, and if you would not take a loan at 6% a day from "
    "anyone else, think twice before taking one from us.", S_BODY)]
S += [Spacer(1, 4 * mm)]

honest = Table([[Paragraph(
    '<font name="Helvetica-Bold" size="10" color="#ffffff">Play for the fun of it, '
    'with money you can afford to lose.</font><br/>'
    '<font size="8.6" color="#c8d0de">In the app you can set a daily or weekly deposit '
    'limit, lock yourself out for a day, a week or a month, or close your account. '
    'Lowering a limit takes effect immediately; raising one takes 24 hours, on purpose. '
    'If it stops being fun, stop — and if you need to talk to someone, the National '
    'Lotteries and Gaming Regulatory Board runs a free line on <b>0800 285 800</b>.</font>',
    S_BODY)]], colWidths=[CW])
honest.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), colors.Color(0.78, 0.95, 0.31, 0.07)),
    ("BOX", (0, 0), (-1, -1), 0.8, colors.Color(0.78, 0.95, 0.31, 0.45)),
    ("LEFTPADDING", (0, 0), (-1, -1), 4 * mm),
    ("RIGHTPADDING", (0, 0), (-1, -1), 4 * mm),
    ("TOPPADDING", (0, 0), (-1, -1), 3.5 * mm),
    ("BOTTOMPADDING", (0, 0), (-1, -1), 3.5 * mm),
]))
S += [honest]

# ---------------------------------------------------------------- the close --
S += [Spacer(1, 8 * mm), rule(), Spacer(1, 6 * mm)]

S += [Paragraph("Before you take a float", S_H2)]
S += [Spacer(1, 2.6 * mm)]

pre = [
    ("Know the price", "Free for 24 hours, then 6% a day on what is still owed. The app "
                       "shows the running total before you borrow and while you owe it."),
    ("Know the ladder", "UGX 2,000 with no deposit, 5,000 once you have deposited, 15,000 "
                        "for regulars. One float at a time, and none while you are behind."),
    ("Check the maths", "Every round has a seed you can verify, and the return rate is on "
                        "the game screen. You should not have to take our word for it."),
]
for title, body in pre:
    row = Table([[Paragraph("•", style("b", fontSize=11, textColor=LIME)),
                  Paragraph(f'<font name="{F_DISPLAY}" size="9.6" color="#ffffff">{title}</font>'
                            f'<br/><font size="8.8" color="#9aa4b8">{body}</font>', S_BODY)]],
                colWidths=[5 * mm, CW - 5 * mm])
    row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 3 * mm),
    ]))
    S.append(row)

S += [Spacer(1, 6 * mm)]

cta = Table([[Paragraph("PLAY ON OUR MONEY — UGX 2,000 FLOAT",
                        style("ctab", fontName=F_DISPLAY, fontSize=14.5, leading=18,
                              textColor=INK, alignment=TA_CENTER))],
             [Paragraph("floatbet.space", style("ctu", fontName=F_DISPLAY, fontSize=10.5,
                                             leading=13, textColor=colors.HexColor("#2c3a12"),
                                             alignment=TA_CENTER))]],
            colWidths=[CW], rowHeights=[15 * mm, 6.5 * mm])
cta.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (0, 0), LIME),
    ("BACKGROUND", (0, 1), (0, 1), colors.HexColor("#b4de3c")),
    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ("ALIGN", (0, 0), (-1, -1), "CENTER"),
    ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
    ("TOPPADDING", (0, 0), (-1, 0), 3 * mm),
    ("BOTTOMPADDING", (0, 1), (-1, 1), 3 * mm),
]))
S += [cta]
S += [Spacer(1, 4.5 * mm)]
S += [Paragraph(
    "MTN Mobile Money · Airtel Money · Minimum deposit UGX 100 · Minimum withdrawal UGX 1,000<br/>"
    f"FloatBet Gaming is licensed in Uganda. Gambling is for people aged {LEGAL_AGE} and over — "
    "the Lotteries and Gaming Act 2016 sets the age for casino and betting at 25, and we ask "
    "for an ID to prove it.<br/>"
    "Arcade play returns an average of 80% of everything staked; 65% during a float. "
    "A float is credit, not cash: it cannot be withdrawn, and it is repaid out of your balance.",
    style("legal", fontSize=6.9, leading=9.8, textColor=GREY, alignment=TA_CENTER))]

# -------------------------------------------------------------------- build --
doc.build(S)
print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.0f} KB)")
