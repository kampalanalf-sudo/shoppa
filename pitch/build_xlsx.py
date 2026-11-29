#!/usr/bin/env python3
"""
Build pitch/FloatBet-Model.xlsx — the deck, but editable.

Why this exists: a pitch that arrives as a PDF asks to be believed. A pitch that
arrives with a model asks to be checked. The partnership will want to change the
recycle rate, the deposit size and the tax and see what happens, and they should
be able to do it without asking us.

Design rules, in order:

1. LIVE FORMULAS, NOT VALUES. Every derived cell is a formula over the yellow
   input cells. Change an input and the whole workbook moves. A model that is a
   screenshot of a spreadsheet is not a model.
2. THE SAME NUMBERS AS THE DECK. The inputs are seeded from figures.json, so on
   open the workbook agrees with the PDF to the shilling. If they disagree later,
   someone changed an assumption, which is the point.
3. ONE PLACE TO CHANGE THINGS. Sheet "Inputs" is the only sheet with yellow
   cells. Everything else is a calculation or a readout.

Run: python3 pitch/build_xlsx.py
"""

import json
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation

HERE = Path(__file__).resolve().parent
F = json.loads((HERE / "figures.json").read_text())

# ------------------------------------------------------------------ palette --
# The same near-black and lime as the app and the deck, so the three documents
# read as one set. Light enough to print, dark enough to look considered.
INK = "12141A"
PAPER = "FFFFFF"
BAND = "F4F5F7"
ACCENT = "C6F24E"        # the deck's lime
ACCENT_DARK = "6E8F00"
INPUT = "FFF3BF"         # yellow = you may change this
MUTED = "6B7280"
RED = "D94848"

THIN = Side(style="thin", color="D9DCE1")
HAIR = Border(bottom=THIN)

F_TITLE = Font(name="Calibri", size=20, bold=True, color=INK)
F_SUB = Font(name="Calibri", size=10.5, color=MUTED)
F_H = Font(name="Calibri", size=10, bold=True, color=PAPER)
F_LABEL = Font(name="Calibri", size=10.5, color=INK)
F_BOLD = Font(name="Calibri", size=10.5, bold=True, color=INK)
F_NUM = Font(name="Calibri", size=10.5, color=INK)
F_NOTE = Font(name="Calibri", size=9, italic=True, color=MUTED)
F_INPUT = Font(name="Calibri", size=10.5, bold=True, color=INK)

FILL_H = PatternFill("solid", fgColor=INK)
FILL_IN = PatternFill("solid", fgColor=INPUT)
FILL_BAND = PatternFill("solid", fgColor=BAND)
FILL_ACC = PatternFill("solid", fgColor=ACCENT)

UGX = '#,##0'
UGX_M = '#,##0.0,,"m"'
PCT = "0.00%"
PCT1 = "0.0%"
NUM = "#,##0"
NUM2 = "#,##0.00"
MULT = '0.0"×"'

wb = Workbook()


def header_row(ws, row, labels, widths=None):
    for i, text in enumerate(labels, start=1):
        c = ws.cell(row=row, column=i, value=text)
        c.font = F_H
        c.fill = FILL_H
        c.alignment = Alignment(horizontal="left" if i == 1 else "right", vertical="center")
    ws.row_dimensions[row].height = 20
    if widths:
        for i, w in enumerate(widths, start=1):
            ws.column_dimensions[get_column_letter(i)].width = w


def title(ws, text, sub):
    ws["A1"] = text
    ws["A1"].font = F_TITLE
    ws["A2"] = sub
    ws["A2"].font = F_SUB
    ws.row_dimensions[1].height = 28


def cell(ws, ref, value, font=F_NUM, fmt=None, fill=None, align=None):
    c = ws[ref]
    c.value = value
    c.font = font
    if fmt:
        c.number_format = fmt
    if fill:
        c.fill = fill
    if align:
        c.alignment = Alignment(horizontal=align)
    return c


def note(ws, ref, text):
    c = ws[ref]
    c.value = text
    c.font = F_NOTE
    c.alignment = Alignment(wrap_text=False)
    return c


# =============================================================== 1. READ ME ===
ws = wb.active
ws.title = "Read me"
ws.sheet_view.showGridLines = False
ws.column_dimensions["A"].width = 3
ws.column_dimensions["B"].width = 104

title_rows = [
    ("FloatBet — the model behind the deck", 2),
]
ws["B2"] = "FloatBet — the model behind the deck"
ws["B2"].font = F_TITLE
ws.row_dimensions[2].height = 30

body = [
    ("", 0, 0),
    ("This is the same model the investor deck was built from, with the assumptions exposed. "
     "Every figure in the PDF came from pitch/model.mjs and pitch/figures.json; this workbook "
     "reproduces those numbers with live formulas so you can argue with them.", 10.5, 1),
    ("", 0, 0),
    ("How to read it", 13, 1),
    ("Yellow cells are inputs. Change them. Everything else is a formula and will move on its own.", 10.5, 0),
    ("Grey bands separate sections, not sheets. The three sheets that matter are Inputs, Unit "
     "economics and Scenarios.", 10.5, 0),
    ("", 0, 0),
    ("The four assumptions to attack first", 13, 1),
    ("1. Recycling — how many times a deposited shilling is staked before it leaves. We use 3×. "
     "At 2× the business is close to unviable; at 5× it is comfortable. This is measurable from "
     "the rounds and payment_orders tables after a month of real play, and it should be replaced "
     "with the measured number rather than defended.", 10.5, 0),
    ("2. Payment fees. We model a flat UGX 1,000 per withdrawal, because that is what Ugandan PSPs "
     "publish. A flat fee is brutal at small deposits — it is the single reason a UGX 10,000 "
     "deposit loses money. If you can get a percentage-based payout rate, change it here and watch "
     "the waterfall flip.", 10.5, 0),
    ("3. The 30% GGR tax, effective 1 July 2026. This is law, not an assumption, but confirm the "
     "commencement date before you rely on any 2026 numbers.", 10.5, 0),
    ("4. Deposit size. Everything is deposit-driven. Average deposit above ~UGX 20,000 is what makes "
     "the unit economics work; below it, no volume of players rescues them.", 10.5, 0),
    ("", 0, 0),
    ("What is deliberately NOT here", 13, 1),
    ("No growth curve. Players are entered as a level, not as a hockey stick, because we have no "
     "data that justifies a growth rate and inventing one would be the least honest thing in the "
     "document.", 10.5, 0),
    ("No customer acquisition cost. Unknown until there is a live funnel with paid spend behind it, "
     "and it belongs in the operating budget, not in the unit economics.", 10.5, 0),
    ("", 0, 0),
    ("Rebuild the PDF", 13, 1),
    ("node pitch/model.mjs && python3 pitch/charts.py && python3 pitch/deck.py", 10.5, 0),
    ("That directory's README lists where each external figure — licence fees, tax rate, PSP "
     "pricing — came from, and the date. Re-check those before sending anything.", 10.5, 0),
]
r = 3
for text, size, bold in body:
    c = ws.cell(row=r, column=2, value=text if text else None)
    if text and size >= 13:
        c.font = Font(name="Calibri", size=13, bold=True, color=INK)
        ws.row_dimensions[r].height = 22
    elif text:
        c.font = Font(name="Calibri", size=size, color=INK)
        c.alignment = Alignment(wrap_text=True, vertical="top")
        ws.row_dimensions[r].height = 15 * max(1, int(len(text) / 96) + 1)
    r += 1

# ================================================================ 2. INPUTS ===
wi = wb.create_sheet("Inputs")
wi.sheet_view.showGridLines = False
title(wi, "Inputs", "Yellow cells are the whole model. Change one and every other sheet follows.")

inp = F["inputs"]
INP = dict(inp)
INP["blendedRtp"] = F["blendedRtp"]
INP["hold"] = F["hold"]
payout_fee = inp["pay"]["payoutFee"]
payouts_flat = inp["pay"]["payoutFee"]   # 1,500 — top of the published range, matching model.mjs
header_row(wi, 4, ["Assumption", "Value", "Unit", "Where it comes from / why"], [46, 16, 12, 62])
wi.column_dimensions["D"].width = 62

rows = [
    ("PLATFORM", None, None, None),
    ("RTP — arcade, normal play", inp["rtp"]["arcade"], "×", "What the games pay. A commercial decision, disclosed on every screen"),
    ("RTP — arcade, float session", inp["floatRtp"], "×", "gaming_settings.float_session_rtp (migration 0026), applied as a multiplier scale"),
    ("Share of stakes in a float session", inp["floatShare"], "%", "An assumption — measurable from rounds.payout_rate after the pilot"),
    ("RTP — slots", inp["rtp"]["slots"], "×", "The slot paytables"),
    ("RTP — sports", inp["rtp"]["sports"], "×", "1 − feed_config.margin_pct/100, not the pricing formula"),
    ("Play mix — arcade", inp["mix"]["arcade"], "% of stake", "Assumed; the app's own rounds table will give the real mix"),
    ("Play mix — slots", inp["mix"]["slots"], "% of stake", "Assumed"),
    ("Play mix — sports", inp["mix"]["sports"], "% of stake", "Assumed"),
    ("Arcade RTP, normal + float (calculated)",
     "=B6*(1-B8)+B7*B8", "×", "A float is outstanding for a minority of play, so the arcade returns this, not 80% and not 65%"),
    ("Blended RTP (calculated)", "=B14*B11+B9*B12+B10*B13", "×", "Do not type here — it follows the RTPs and the play mix above"),
    ("Stake ceiling", inp["maxStake"], "UGX", "start_round caps wager_px; MAX_BET in currency.ts is stale"),
    ("Minimum stake", inp["minStake"], "UGX", "MIN_BET in currency.ts"),
    ("Referral share of net win", 0.02, "%", "referral_settings, applied on win"),
    ("Max win per round", 50, "× stake", "Added in migration 0028; a setting, not a constant"),
    ("TAX AND REGULATION", None, None, None),
    ("Gaming tax on GGR", 0.30, "%", "Lotteries & Gaming (Amendment) Act 2026, from 1 July 2026"),
    ("Withholding on player winnings", 0.15, "%", "Withheld by the operator at source"),
    ("Licence application (national)", 25_000_000, "UGX", "Fees Regulations 2024, Ugandan applicant"),
    ("Annual licence fee", 25_000_000, "UGX", "Fees Regulations 2024, national operator"),
    ("Minimum paid-up capital", 250_000_000, "UGX", "Verified by the regulator against bank statements"),
    ("PAYMENTS", None, None, None),
    ("Collection fee", inp["pay"]["collectPct"], "% of deposit", "Published Ugandan PSP schedules, 1.0–2.5%; take the high end"),
    ("Payout fee (flat)", payouts_flat, "UGX", "UGX 500–1,500 per withdrawal, published"),
    ("Withdraw ratio", inp["pay"]["withdrawRatio"], "% of deposit",
     "What share of a deposit eventually leaves as a withdrawal. The rest is margin or replayed."),
    ("Withdrawals per deposit", inp["pay"]["topupsPerDeposit"], "×", "Not 1.0: players take money out in pieces, so a deposit generates ~1.6 payouts — this is what makes the flat fee lethal"),
    ("Payout fee (percent)", 0.0, "% of payout", "0 on the flat model; set flat to 0 to use this instead"),
    ("PLAY BEHAVIOUR", None, None, None),
    ("Recycling", 3.0, "× deposit", "THE key assumption. Replace with the measured figure after a month"),
    ("Working capital runway", 40_000_000, "UGX", "Six months of hosting, PSP integration, support"),
]
input_refs = {}
r = 5
for label, value, unit, why in rows:
    if value is None:
        c = wi.cell(row=r, column=1, value=label)
        c.font = Font(name="Calibri", size=9.5, bold=True, color=ACCENT_DARK)
        for col in range(1, 5):
            wi.cell(row=r, column=col).fill = FILL_BAND
        wi.row_dimensions[r].height = 18
        r += 1
        continue
    cell(wi, f"A{r}", label, F_LABEL)
    key = label
    fmt = PCT if unit == "%" else (NUM2 if unit == "×" else NUM)
    is_calc = label.endswith("(calculated)")
    c = cell(wi, f"B{r}", value, F_NUM if is_calc else F_INPUT, fmt,
             None if is_calc else FILL_IN, "right")
    cell(wi, f"C{r}", unit, F_NOTE, align="right")
    cell(wi, f"D{r}", why, F_NOTE)
    input_refs[key] = f"Inputs!$B${r}"
    r += 1
    if is_calc:
        input_refs["Blended RTP"] = f"Inputs!$B${r-1}"

LAST_IN = r - 1
note(wi, f"A{r+1}", "Everything below is calculated from the yellow cells above. Nothing is typed in twice.")

wi.freeze_panes = "A5"

# ======================================================== 3. UNIT ECONOMICS ===
wu = wb.create_sheet("Unit economics")
wu.sheet_view.showGridLines = False
title(wu, "Unit economics",
      "One million shillings staked, all the way to what the house keeps. The column that matters is the bottom one.")
wu.column_dimensions["A"].width = 44
for col in "BCD":
    wu.column_dimensions[col].width = 18
wu.column_dimensions["E"].width = 56

header_row(wu, 4, ["Per UGX 1,000,000 staked", "Amount", "% of turnover", "Notes"], None)
wu.column_dimensions["E"].width = 56

RTP = input_refs["Blended RTP"]
WPD = input_refs["Withdrawals per deposit"]
WDRAW = input_refs["Withdraw ratio"]
TAX = input_refs["Gaming tax on GGR"]
COL = input_refs["Collection fee"]
POF = input_refs["Payout fee (flat)"]
POP = input_refs["Payout fee (percent)"]
REC = input_refs["Recycling"]
REF = input_refs["Referral share of net win"]

rows = [
    ("Staked (turnover)", 1_000_000, None,
     "The denominator for everything on this sheet"),
    ("Returned to players", f"=-B5*{RTP}", "pay",
     "Blended RTP across the 14 games, weighted by play mix"),
    ("House win (GGR)", "=B5+B6", None,
     "What the games keep before any cost"),
    ("Gaming tax on GGR", f"=-B7*{TAX}", "pay",
     "30% of GGR from 1 July 2026. On stakes, not on profit."),
    ("Net after tax", "=B7+B8", None, None),
]
r = 5
for label, value, kind, why in rows:
    cell(wu, f"A{r}", label, F_BOLD if label.startswith(("House win", "Net after")) else F_LABEL)
    c = cell(wu, f"B{r}", value, F_BOLD if label.startswith(("House win", "Net after")) else F_NUM, UGX)
    cell(wu, f"C{r}", f"=B{r}/$B$5", F_NOTE, PCT)
    if why:
        cell(wu, f"E{r}", why, F_NOTE)
    r += 1

cell(wu, "A10", "PAYMENTS — THIS IS WHERE IT TURNS", Font(name="Calibri", size=9.5, bold=True, color=ACCENT_DARK))
for col in range(1, 6):
    wu.cell(row=10, column=col).fill = FILL_BAND

# deposit and withdrawal size implied by recycling
cell(wu, "A11", "Implied deposit per cycle", F_LABEL)
cell(wu, "B11", f"=1000000/{REC}", F_NUM, UGX)
cell(wu, "C11", "=B11/$B$5", F_NOTE, PCT)
cell(wu, "E11", "Turnover ÷ recycling: each deposited shilling is staked this many times", F_NOTE)

cell(wu, "A12", "Withdrawals per 1,000,000 staked", F_LABEL)
cell(wu, "B12", f"={REC}*{input_refs['Withdrawals per deposit']}", F_NUM, NUM2)
cell(wu, "E12", "One recycling cycle each, but players withdraw in pieces", F_NOTE)

cell(wu, "A13", "Collection fees", F_LABEL)
cell(wu, "B13", f"=-B11*{COL}", F_NUM, UGX)
cell(wu, "C13", "=B13/$B$5", F_NOTE, PCT)
cell(wu, "E13", "Charged on the money coming in, once per deposit", F_NOTE)

cell(wu, "A14", "Withdrawal fees", F_LABEL)
cell(wu, "B14", f"=-(B12*{POF} + ($B$5*{WDRAW}/{REC})*{REC}*{POP})", F_NUM, UGX)
cell(wu, "C14", "=B14/$B$5", F_NOTE, PCT)
cell(wu, "E14", "Flat per withdrawal PLUS a percentage of each payout — the killer is the flat part", F_NOTE)

cell(wu, "A15", "Total payment cost", F_BOLD)
cell(wu, "B15", "=B13+B14", F_BOLD, UGX)
cell(wu, "C15", "=B15/$B$5", F_NOTE, PCT)

cell(wu, "A17", "Referral cost", F_LABEL)
cell(wu, "B17", f"=-B7*{REF}", F_NUM, UGX)
cell(wu, "C17", "=B17/$B$5", F_NOTE, PCT)
cell(wu, "E17", "2% of every net win, paid to whoever referred the player", F_NOTE)

cell(wu, "A19", "LEFT OVER", F_BOLD)
c = cell(wu, "B19", "=B9+B17+B15", F_BOLD, UGX)
c.fill = FILL_ACC
c = cell(wu, "C19", "=B19/$B$5", F_BOLD, PCT)
c.fill = FILL_ACC
cell(wu, "E19", "NEGATIVE at the base case. Read the next sheet before you dismiss that.", F_NOTE)

cell(wu, "A21", "Hold before costs", F_LABEL)
cell(wu, "B21", f"=1-{RTP}", F_NUM, PCT)
cell(wu, "A22", "Hold after tax", F_LABEL)
cell(wu, "B22", f"=(1-{RTP})*(1-{TAX})", F_NUM, PCT)
cell(wu, "A23", "Hold after tax and payments", F_BOLD)
c = cell(wu, "B23", "=C19", F_BOLD, PCT)
cell(wu, "E23", "The number a payment provider's pricing decides whether this business has", F_NOTE)

# =========================================================== 4. BREAKEVEN =====
wbz = wb.create_sheet("Breakeven")
wbz.sheet_view.showGridLines = False
title(wbz, "What a deposit has to be worth",
      "Revenue from one deposited shilling versus what it costs to take in and pay out. This is the argument for the flat fee.")
wbz.column_dimensions["A"].width = 40
for col in "BCDEF":
    wbz.column_dimensions[col].width = 19
wbz.column_dimensions["G"].width = 46

for i, size in enumerate([5_000, 10_000, 20_000, 50_000]):
    c = wbz.cell(row=4, column=2 + i, value=size)
    c.number_format = UGX; c.font = F_H; c.fill = FILL_H
    c.alignment = Alignment(horizontal="right", vertical="center")
h = wbz.cell(row=4, column=1, value="Per deposit")
h.font = F_H; h.fill = FILL_H
h = wbz.cell(row=4, column=6, value="Comment")
h.font = F_H; h.fill = FILL_H
wbz.column_dimensions["G"].width = 46

sizes = [5_000, 10_000, 20_000, 50_000]


# rows: per-deposit economics
lines = [
    ("Turnover generated", "={c}4*{REC}".replace("{REC}", REC), "deposit × recycling", UGX),
    ("House win", None, "turnover × (1 − RTP)", UGX),
    ("Gaming tax", None, "30% of the house win", UGX),
    ("Collection fee", "=-{c}4*{COL}".replace("{COL}", COL), "on the deposit", UGX),
    ("Withdrawal fee (flat)", "=-({WPD}*{POF})".replace("{WPD}", WPD).replace("{POF}", POF), "charged per withdrawal — INDEPENDENT of deposit size. This is the killer.", UGX),
    ("Withdrawal fee (%)", None, "percentage alternative, 0 at the base case", UGX),
    ("Referral", None, "2% of net win", UGX),
]
r = 5
for label, formula, why, fmt in lines:
    cell(wbz, f"A{r}", label, F_LABEL)
    if why:
        cell(wbz, f"G{r}", why, F_NOTE)
    r += 1

for i in range(len(sizes)):
    c = get_column_letter(2 + i)
    wbz[f"{c}5"] = f"={c}4*{REC}"
    wbz[f"{c}6"] = f"={c}5*(1-{RTP})"
    wbz[f"{c}7"] = f"=-{c}6*{TAX}"
    wbz[f"{c}8"] = f"=-{c}4*{COL}"
    wbz[f"{c}9"] = f"=-({WPD}*{POF})"
    wbz[f"{c}10"] = f"=-({c}5*(1-{RTP})*{POP})"
    wbz[f"{c}11"] = f"=-{c}6*{REF}"
    for row in range(5, 12):
        wbz[f"{c}{row}"].number_format = UGX
        wbz[f"{c}{row}"].font = F_NUM

cell(wbz, "A12", "Left over per deposit", F_BOLD)
cell(wbz, "G12", "Positive means the player is profitable to acquire", F_NOTE)
for i in range(len(sizes)):
    c = get_column_letter(2 + i)
    wbz[f"{c}12"] = f"=SUM({c}5:{c}11)"
    wbz[f"{c}12"].number_format = UGX
    wbz[f"{c}12"].font = F_BOLD
    wbz[f"{c}12"].fill = FILL_ACC

cell(wbz, "A13", "Margin", F_LABEL)
for i in range(len(sizes)):
    c = get_column_letter(2 + i)
    wbz[f"{c}13"] = f"={c}12/{c}4"
    wbz[f"{c}13"].number_format = PCT
    wbz[f"{c}13"].font = F_NUM

cell(wbz, "A15", "The deposit needed to break even", F_BOLD)
cell(wbz, "B15", f"=({WPD}*{POF})/((1-{RTP})*(1-{TAX})*(1-{REF})-{COL}-{RTP}*{POP})", F_BOLD, UGX)
cell(wbz, "G15", "Solved from the rows above, at the base-case flat fee", F_NOTE)

note(wbz, "A17", "The withdrawal fee is flat, so it does not shrink with the deposit. That is why small deposits lose money and the fix is either bigger deposits or percentage pricing — not more players.")
cell(wbz, "A18", "Sensitivity: break-even deposit vs payout fee model", F_BOLD)

# Per-deposit profit, in words and one formula:
# 
#   profit(D) = D·R·hold·(1−tax)·(1−ref)  −  D·collectPct  −  topups·(flat + D·withdrawRatio·pct)
# 
# The first three terms scale WITH the deposit; the flat fee does not. So the
# break-even deposit is just the fixed cost over the per-shilling margin:
# 
#   D* = topups·flat / ( R·hold·(1−tax)·(1−ref) − collectPct − topups·withdrawRatio·pct )
# 
# When the denominator goes negative there is no break-even at any size, and the
# sheet says so rather than printing a negative number that looks like an answer.
# That is the whole reason the percentage-payout rows come out at zero: at 0.3%
# of payouts the percentage term alone is smaller than the margin, so every
# deposit clears and the minimum stake becomes the binding constraint.

header_row(wbz, 19, ["Payout fee model", "Fee", "Break-even deposit", "What it means"], None)
sens = [
    ("Flat", 1_500, "UGX", 0, "today's published price — needs a very large ticket to work"),
    ("Flat", 1_000, "UGX", 0, "bottom of the published flat range"),
    ("Flat", 500, "UGX", 0, "a negotiated flat price; suddenly a 42k ticket pays"),
    ("% of payout", 0.003, "%", 1, "no flat fee: every deposit above the minimum clears"),
    ("% of payout", 0.001, "%", 1, "and at 0.1% the margin is untouched by payment cost"),
]
r = 20
for model, fee, unit, is_pct, meaning in sens:
    cell(wbz, f"A{r}", model, F_LABEL)
    cell(wbz, f"B{r}", fee, F_NUM, PCT if unit == "%" else NUM)
    per = f"{WPD}*{fee}" if not is_pct else "0"
    pct_term = f"{WPD}*{WDRAW}*{fee}" if is_pct else f"{WPD}*{WDRAW}*{POP}"
    den = f"({REC}*(1-{RTP})*(1-{TAX})*(1-{REF})-{COL}-{pct_term})"
    cell(wbz, f"C{r}", f'=IF({den}<=0,"none",{per}/{den})', F_BOLD, UGX)
    cell(wbz, f"D{r}", meaning, F_NOTE)
    r += 1

cell(wbz, "A26", "Read the percentage rows as: with no flat fee at all, the break-even deposit is under UGX 2,000 for a 0.3% payout charge — the flat fee IS the problem.", F_NOTE)

# ========================================================== 5. SCENARIOS =====
wsc = wb.create_sheet("Scenarios")
wsc.sheet_view.showGridLines = False
title(wsc, "Scenarios",
      "Deposit-driven: players × deposits per month × deposit size × recycling — then the games' own payout variance on top.")
for col, w in zip("ABCDEFGH", [36, 14, 14, 14, 16, 16, 18, 22]):
    wsc.column_dimensions[col].width = w

header_row(wsc, 4, ["", "Pilot", "Growth", "Scale", "", "", "", ""], None)
wsc["B4"], wsc["C4"], wsc["D4"] = "Pilot", "Growth", "Scale"

sc = F["scenarios"]
inputs_rows = [
    ("Players", sc["launch"]["dau"], sc["growth"]["dau"], sc["scale"]["dau"], NUM),
    ("Deposits per month", sc["launch"]["depositsPerMonth"], sc["growth"]["depositsPerMonth"], sc["scale"]["depositsPerMonth"], NUM2),
    ("Average deposit (UGX)", sc["launch"]["avgDeposit"], sc["growth"]["avgDeposit"], sc["scale"]["avgDeposit"], UGX),
    ("Months", sc["launch"]["months"], sc["growth"]["months"], sc["scale"]["months"], NUM),
]
r = 5
for label, b, c_, d, fmt in inputs_rows:
    cell(wsc, f"A{r}", label, F_LABEL)
    for col, val in zip("BCD", (b, c_, d)):
        cell(wsc, f"{col}{r}", val, F_INPUT, fmt, FILL_IN)
    r += 1

# 9 deposits · 10 turnover · 11 GGR · 12 tax · 13 collection · 14 withdrawal · 15 referral
# 16 net · 17 net% · 18 daily turnover
calc = [
    (9, "Deposits in total", "={c}5*{c}6*{c}8", NUM, False),
    (10, "Turnover", "={c}9*{c}7*" + REC, UGX, False),
    (11, "House win (GGR)", "={c}10*(1-" + RTP + ")", UGX, False),
    (12, "Gaming tax", "=-{c}11*" + TAX, UGX, False),
    (13, "GGR after tax", "={c}11+{c}12", UGX, False),
    (14, "Referral", "=-{c}11*" + REF, UGX, False),
    (15, "Collection fees", "=-{c}9*{c}7*" + COL, UGX, False),
    (16, "Withdrawal fees", "=-({c}9*" + WPD + "*" + POF + ")", UGX, False),
    (17, "Net after everything", "={c}13+{c}14+{c}15+{c}16", UGX, True),
    (18, "Net as % of turnover", "={c}17/{c}10", PCT, True),
    (19, "Daily turnover", "={c}10/({c}8*30)", UGX, False),
    # Same derivation as the Breakeven sheet: fixed payout cost over the
    # per-shilling margin. The recycling term is what makes it small.
    (20, "Break-even deposit",
     f"=({WPD}*{POF})/({REC}*(1-{RTP})*(1-{TAX})*(1-{REF})-{COL}-{WPD}*{WDRAW}*{POP})", UGX, True),
]
for row, label, formula, fmt, bold in calc:
    cell(wsc, f"A{row}", label, F_BOLD if bold else F_LABEL)
    for c in "BCD":
        cell(wsc, f"{c}{row}", formula.replace("{c}", c), F_BOLD if bold else F_NUM, fmt)

cell(wsc, "A22", "PAYOUT VARIANCE — from the Monte Carlo over the real games", Font(name="Calibri", size=9.5, bold=True, color=ACCENT_DARK))
for col in range(1, 9):
    wsc.cell(row=22, column=col).fill = FILL_BAND

header_row(wsc, 23, ["", "Pilot", "Growth", "Scale", "", "", "", ""], None)
wsc["B23"], wsc["C23"], wsc["D23"] = "Pilot", "Growth", "Scale"
var_rows = [
    ("Realised margin (simulated)", "margin", PCT, "Higher than the blended hold because the sampled play is arcade-heavy"),
    ("Worst single day", "worstDay", UGX, "The float must cover this, in full, that day"),
    ("Worst 7 days", "worst7", UGX, "What sizes the float"),
    ("Worst 30 days", "worst30", UGX, None),
    ("Max peak-to-trough run", "maxDrawdown", UGX, "The capital a patient operator needs to sit through"),
    ("Largest single round payout", "biggestRoundPayout", UGX, "Before the 50× cap; see the Breakeven sheet"),
]
r = 24
for label, key, fmt, why in var_rows:
    cell(wsc, f"A{r}", label, F_LABEL)
    for col, scn in zip("BCD", ("launch", "growth", "scale")):
        cell(wsc, f"{col}{r}", sc[scn][key], F_NUM, fmt)
    if why:
        cell(wsc, f"H{r}", why, F_NOTE)
    r += 1

cell(wsc, "A31", "These grey rows are fixed simulation output, not formulas: they come from running the real games 180 times over. Re-run node pitch/model.mjs to regenerate them.", F_NOTE)

# =========================================================== 6. CAPITAL =======
wc = wb.create_sheet("Capital")
wc.sheet_view.showGridLines = False
title(wc, "What opening the doors costs",
      "The ask is not the float. The float is small; the regulator is the number.")
wc.column_dimensions["A"].width = 48
wc.column_dimensions["B"].width = 18
wc.column_dimensions["C"].width = 62

header_row(wc, 4, ["Item", "UGX", "Why it is this number"], None)

cap = F["capital"]
lines = [
    ("Licence application", F"={input_refs['Licence application (national)']}", "One-off, non-refundable"),
    ("Annual licence fee", F"={input_refs['Annual licence fee']}", "Year one, paid on grant"),
    ("Paid-up capital", F"={input_refs['Minimum paid-up capital']}", "Must sit in the company's bank account; the regulator verifies it. Not spent — reserved."),
    ("Payout float", cap["payoutFloat"], "Sized to the worst 7-day run at 300 players, plus a round at the cap"),
    ("Working capital", F"={input_refs['Working capital runway']}", "Six months of hosting, integration, support and compliance"),
]
r = 5
for label, value, why in lines:
    cell(wc, f"A{r}", label, F_LABEL)
    cell(wc, f"B{r}", value, F_NUM, UGX)
    cell(wc, f"C{r}", why, F_NOTE)
    r += 1

cell(wc, "A11", "Lean total", F_BOLD)
c = cell(wc, "B11", "=SUM(B5:B9)", F_BOLD, UGX)
c.fill = FILL_ACC
cell(wc, "C11", "Everything needed to take a first real bet", F_NOTE)

cell(wc, "A12", "Contingency", F_LABEL)
cell(wc, "B12", 30_000_000, F_INPUT, UGX, FILL_IN)
cell(wc, "C12", "Tax timing, PSP deposit, one bad month", F_NOTE)

cell(wc, "A13", "Recommended raise", F_BOLD)
c = cell(wc, "B13", "=B11+B12", F_BOLD, UGX)
c.fill = FILL_ACC
cell(wc, "C13", "The number in the deck", F_NOTE)

cell(wc, "A15", "Of which: cash actually spent", F_LABEL)
cell(wc, "B15", f"={input_refs['Licence application (national)']}+{input_refs['Annual licence fee']}", F_NUM, UGX)
cell(wc, "C15", "The only genuinely sunk cost before launch", F_NOTE)
cell(wc, "A16", "Of which: capital reserved, not spent", F_BOLD)
cell(wc, "B16", "=B13-B15", F_BOLD, UGX)
cell(wc, "C16", "Paid-up capital and float stay on the balance sheet. This is a balance-sheet business, not a burn business.", F_NOTE)

# ------------------------------------------------------------- finishing ----
for sheet in wb.worksheets:
    sheet.sheet_properties.tabColor = "12141A"
    sheet.page_setup.orientation = "landscape"
    sheet.page_setup.fitToWidth = 1
    sheet.sheet_properties.pageSetUpPr.fitToPage = True
    sheet.print_options.horizontalCentered = True

wb.save(HERE / "FloatBet-Model.xlsx")
print(f"wrote {HERE / 'FloatBet-Model.xlsx'}")
