#!/usr/bin/env python3
"""
Build pitch/FloatBet-Brochure.pdf — the player-facing brochure.

A different audience, and a different job from the investor deck:

  - An investor reads to find the risks. A player reads to find the fun, and will
    stop at the first paragraph.
  - So this is one page, image-led, with the words short enough to read on a phone
    at arm's length. Six sections, no tables.
  - The investor deck's honesty is not suspended here. The 80% return is stated on
    the page, in plain English, in a legible size — not buried in a footer. The
    rest of the brochure is allowed to be loud because that one page is not a lie.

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


S_HERO = style("hero", fontName=F_DISPLAY, fontSize=54, leading=56)
S_HERO_SUB = style("herosub", fontName=F_DISPLAY, fontSize=26, leading=30, textColor=LIME)
S_KICKER = style("kick", fontName=F_DISPLAY, fontSize=9, leading=12, textColor=LIME)
S_H1 = style("h1", fontName=F_DISPLAY, fontSize=27, leading=30)
S_H2 = style("h2", fontName=F_DISPLAY, fontSize=13, leading=16, textColor=LIME)
S_BODY = style("body", fontSize=9.6, leading=13.4, textColor=colors.HexColor("#c8d0de"))
S_SMALL = style("small", fontSize=7.6, leading=10.4, textColor=GREY)
S_CARD = style("card", fontName=F_DISPLAY, fontSize=14, leading=17)
S_CARD_SUB = style("cardsub", fontSize=8.4, leading=11, textColor=GREY)
S_CENTRE = style("centre", alignment=TA_CENTER)


# --------------------------------------------------------------- utilities --
def cover_image(path, width, height):
    """An Image that crops to fill rather than distorting.

    reportlab's Image stretches; a squashed rocket is the fastest way to look
    cheap. So the picture is pre-cropped to the target aspect with PIL first and
    written to a temp file beside the PDF build.
    """
    src = PILImage.open(path).convert("RGB")
    sw, sh = src.size
    target = width / height
    have = sw / sh
    if have > target:                      # too wide: crop the sides
        new_w = int(sh * target)
        left = (sw - new_w) // 2
        src = src.crop((left, 0, left + new_w, sh))
    else:                                  # too tall: crop top and bottom
        new_h = int(sw / target)
        top = (sh - new_h) // 2
        src = src.crop((0, top, sw, top + new_h))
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
                 "FloatBet Gaming · 18+ only · Play responsibly · Returns are disclosed on every game screen")
    c.drawRightString(W - 18*mm, 7.5*mm, f"{doc.page}")
    c.restoreState()


M = 18 * mm          # page margin
CW = W - 2 * M       # content width

# ------------------------------------------------------------------ the doc --
doc = BaseDocTemplate(str(OUT), pagesize=A4,
                      leftMargin=0, rightMargin=0, topMargin=0, bottomMargin=0,
                      title="FloatBet — Play the City", author="FloatBet Gaming",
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


# ============================================================ PAGE 1 — COVER ==
S = []

hero = cover_image(ART / "hero.webp", CW, 74 * mm)
S += [Spacer(1, 10 * mm), hero, Spacer(1, 8 * mm)]
S += [kicker("Kampala · Uganda · since 2026"), Spacer(1, 2 * mm)]
S += [Paragraph("PLAY THE<br/>CITY.", S_HERO), Spacer(1, 4 * mm)]
S += [Paragraph("14 games. Instant mobile money.<br/>Real cash, the moment you win it.", S_HERO_SUB)]

S += [Spacer(1, 6 * mm)]
S += [Paragraph(
    "Craters, Night Boda, Blue Mountain, Lift Off. Games built around the city you "
    "actually live in — and payouts that hit your phone in minutes, not days.",
    style("lede", fontSize=11, leading=16, textColor=colors.HexColor("#aab4c6")))]
S += [Spacer(1, 6 * mm)]

# the four promise tiles
tiles = [
    ("UGX 100", "Minimum<br/>deposit"),
    ("< 5 min", "Typical<br/>payout"),
    ("100%", "Rounds you<br/>can verify"),
    ("24/7", "Cash out<br/>any time"),
]
cells = [[Paragraph(f'<font name="{F_DISPLAY}" size="19" color="#c6f24e">{a}</font><br/>'
                    f'<font size="7.6" color="#9aa4b8">{b}</font>', S_CENTRE) for a, b in tiles]]
t = Table(cells, colWidths=[CW / 4] * 4, rowHeights=[21 * mm])
t.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), INK2),
    ("ALIGN", (0, 0), (-1, -1), "CENTER"),
    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ("BOX", (0, 0), (0, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.25)),
    ("BOX", (1, 0), (1, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.25)),
    ("BOX", (2, 0), (2, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.25)),
    ("BOX", (3, 0), (3, 0), 0.6, colors.Color(0.78, 0.95, 0.31, 0.25)),
    ("INNERGRID", (0, 0), (-1, -1), 1.5, INK),
]))
S += [t]
S += [Spacer(1, 9 * mm), rule(), Spacer(1, 6 * mm)]

why = [
    ("Built for Uganda", "UGX only. MTN and Airtel. No cards, no dollars, no "
                         "conversion games — the price you see is the shilling you pay."),
    ("Payouts that land", "Withdrawals go back to the number you deposited from, "
                          "usually inside five minutes. Minimum UGX 1,000."),
    ("Nothing hidden", "The return rate is printed on every game screen before you "
                       "stake. Stake limits, max wins and the fairness check are all one tap away."),
]
for title, body in why:
    row = Table([[Paragraph(title, style("wt", fontName=F_DISPLAY, fontSize=11, leading=14,
                                         textColor=LIME)),
                  Paragraph(body, S_BODY)]],
                colWidths=[44 * mm, CW - 44 * mm])
    row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.4 * mm),
    ]))
    S.append(row)

S += [Spacer(1, 6 * mm)]
cta = Table([[Paragraph("Start with UGX 100 · floatbet.ug",
                        style("ctab", fontName=F_DISPLAY, fontSize=12.5, leading=15,
                              textColor=INK, alignment=TA_CENTER))]],
            colWidths=[CW], rowHeights=[13 * mm])
cta.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, -1), LIME),
    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
    ("ALIGN", (0, 0), (-1, -1), "CENTER"),
]))
S += [cta]

# ======================================================= PAGE 2 — THE GAMES ===
S += [PageBreak()]
S += [Spacer(1, 14 * mm), kicker("The games"), Spacer(1, 1 * mm)]
S += [Paragraph("Fourteen games. One of them<br/>is going to be your problem.", S_H1)]
S += [Spacer(1, 2 * mm)]
S += [Paragraph(
    "Every game is settled on our server against a seed you can check yourself. No "
    "rigged reels, no mystery results — the maths is public and it runs the same for "
    "everyone.", S_BODY)]
S += [Spacer(1, 6 * mm)]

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

S += [Spacer(1, 2 * mm)]

# --- the city slots, from their own symbol art -------------------------------
S += [rule(), Spacer(1, 5 * mm)]
S += [kicker("The city slots"), Spacer(1, 2 * mm)]
S += [Paragraph("Six slots with Kampala written all over them. "
                "<b>Up to 5,000× your stake.</b>",
                style("sloth", fontSize=10.4, leading=14, textColor=colors.HexColor("#c8d0de")))]
S += [Spacer(1, 4 * mm)]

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
S += [Spacer(1, 6 * mm), rule(), Spacer(1, 5 * mm)]
if (ART / "sports-hero.webp").exists():
    S += [cover_image(ART / "sports-hero.webp", CW, 30 * mm), Spacer(1, 3 * mm)]
S += [Paragraph("Live football. Nine teams, real prices, every match day.",
                style("sp", fontName=F_DISPLAY, fontSize=12.5, leading=16, textColor=WHITE))]
S += [Spacer(1, 1.2 * mm)]
S += [Paragraph("Plus Neon Roulette for the table players, and a float advance if your "
                "balance runs out before payday — repay from your winnings, not your rent.",
                S_BODY)]

# ==================================================== PAGE 3 — MONEY + TRUTH =
S += [PageBreak()]
S += [Spacer(1, 14 * mm), kicker("Money in, money out"), Spacer(1, 1 * mm)]
S += [Paragraph("Your winnings should not<br/>make you wait.", S_H1)]
S += [Spacer(1, 4 * mm)]

steps = [
    ("01", "Deposit from MTN or Airtel", "From your own number. No card, no bank visit, no forms."),
    ("02", "Play", "From UGX 100 a round. Every stake limit is printed where you stake, not hidden."),
    ("03", "Withdraw to your phone", "Minimum UGX 1,000. Straight back to the number you deposited from."),
]
for num, title, body in steps:
    row = Table([[Paragraph(f'<font name="{F_DISPLAY}" size="22" color="#c6f24e">{num}</font>', S_CENTRE),
                  [Paragraph(title, style("st", fontName=F_DISPLAY, fontSize=12.5, leading=15)),
                   Spacer(1, 1 * mm),
                   Paragraph(body, S_BODY)]]],
                colWidths=[16 * mm, CW - 16 * mm])
    row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4 * mm),
    ]))
    S += [row]

S += [Spacer(1, 3 * mm), rule(), Spacer(1, 5 * mm)]

# --- the honest block. Deliberately not small print. -------------------------
S += [Paragraph("The bit other sites put in small print", S_H2)]
S += [Spacer(1, 2 * mm)]
S += [Paragraph(
    "Our games return an average of <b>80% of everything staked</b> to players across the "
    "arcade — 65% while you have a float advance outstanding. That means, over a long run, "
    "the house keeps about a fifth. It is not a secret, it is not a footnote, and it is on "
    "every game screen before you stake a shilling.", S_BODY)]
S += [Spacer(1, 3 * mm)]
S += [Paragraph(
    "That is how every casino works. What is unusual is saying it here, in the same size "
    "type as the jackpots. If you want a game you cannot lose money on, this is not it — "
    "and nobody honest should sell you one.", S_BODY)]
S += [Spacer(1, 4 * mm)]

honest = Table([[Paragraph(
    '<font name="Helvetica-Bold" size="10" color="#ffffff">Play for the fun of it, '
    'with money you can afford to lose.</font><br/>'
    '<font size="8.6" color="#c8d0de">You can set a deposit limit, take a timeout, or close '
    'your account from the app at any time. If it stops being fun, stop.</font>',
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
S += [Spacer(1, 9 * mm), rule(), Spacer(1, 7 * mm)]

S += [Paragraph("Three things you can do before your first bet",
                style("pre", fontName=F_DISPLAY, fontSize=13, leading=16, textColor=WHITE))]
S += [Spacer(1, 3 * mm)]

pre = [
    ("Set a deposit limit", "A weekly cap on how much can go in. Changeable, but takes 24 hours "
                            "to raise — a deliberate speed bump."),
    ("Take a timeout", "Lock yourself out for a day, a week or a month. Your balance is safe "
                       "and stays yours."),
    ("Check the maths", "Every round has a seed you can verify, and the return rate is on the "
                        "game screen. You should not have to take our word for it."),
]
for title, body in pre:
    row = Table([[Paragraph("•", style("b", fontSize=11, textColor=LIME)),
                  Paragraph(f'<font name="{F_DISPLAY}" size="9.6" color="#ffffff">{title}</font>'
                            f'<br/><font size="8.8" color="#9aa4b8">{body}</font>', S_BODY)]],
                colWidths=[5 * mm, CW - 5 * mm])
    row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 3.2 * mm),
    ]))
    S.append(row)

S += [Spacer(1, 8 * mm)]

cta = Table([[Paragraph("START WITH UGX 100", style("ctab", fontName=F_DISPLAY, fontSize=17,
                                                    leading=20, textColor=INK,
                                                    alignment=TA_CENTER))],
             [Paragraph("floatbet.ug", style("ctu", fontName=F_DISPLAY, fontSize=10.5,
                                             leading=13, textColor=colors.HexColor("#2c3a12"),
                                             alignment=TA_CENTER))]],
            colWidths=[CW], rowHeights=[16 * mm, 7 * mm])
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
S += [Spacer(1, 5 * mm)]
S += [Paragraph(
    "MTN Mobile Money · Airtel Money · Minimum deposit UGX 100 · Minimum withdrawal UGX 1,000<br/>"
    "FloatBet Gaming is licensed in Uganda. Gambling is for adults 18 and over. "
    "Returns average 80% on arcade play and 65% during a float session.",
    style("legal", fontSize=7.2, leading=10.4, textColor=GREY, alignment=TA_CENTER))]

# -------------------------------------------------------------------- build --
doc.build(S)
print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.0f} KB)")
