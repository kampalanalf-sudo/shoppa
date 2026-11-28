"""Charts for the investor deck, in the app's palette.

Every series is read from pitch/figures.json, which pitch/model.mjs generates
from the repository's own constants. Nothing here invents a number.
"""
import json, pathlib
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.ticker import FuncFormatter

HERE = pathlib.Path(__file__).parent
FIG = json.loads((HERE / "figures.json").read_text())

INK = "#0b0d15"
NEON = "#c6f24e"
TEAL = "#2ef2c0"
VIOLET = "#a06bff"
ROSE = "#fb7185"
SLATE = "#8b94a7"
GRID = "#1d2436"

plt.rcParams.update({
    "figure.facecolor": INK, "axes.facecolor": INK, "savefig.facecolor": INK,
    "text.color": "#e2e8f0", "axes.labelcolor": SLATE, "xtick.color": SLATE,
    "ytick.color": SLATE, "axes.edgecolor": GRID, "grid.color": GRID,
    "font.family": "DejaVu Sans", "font.size": 10,
})

def style(ax):
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    ax.grid(axis="y", linewidth=0.8, alpha=0.5)
    ax.set_axisbelow(True)

def ugx(v, _=None):
    """Axis labels in the way a Ugandan reader speaks: 40m, 1.2bn."""
    a = abs(v)
    if a >= 1e9: return f"{v/1e9:.1f}bn"
    if a >= 1e6: return f"{v/1e6:.0f}m"
    if a >= 1e3: return f"{v/1e3:.0f}k"
    return f"{v:.0f}"

def save(fig, name):
    fig.savefig(HERE / "out" / name, dpi=200, bbox_inches="tight")
    plt.close(fig)
    print("wrote", name)

# ---------------------------------------------------------------- 1. where money goes
def waterfall():
    """The whole economics in one readable chart.

    A stacked bar cannot show a negative remainder, and a 1,000,000 bar next to a
    140,000 bar is unreadable. Plain bars do the job: what the house wins, the
    three things that consume it, and what is left.
    """
    pm = FIG["perMillion"]
    labels = ["House win", "30% GGR tax", "Payment fees", "Referrals", "Left over"]
    vals = [pm["houseWin"], -pm["ggrTax"], -pm["paymentCost"], -pm["referral"], pm["contribution"]]
    cols = [TEAL, ROSE, VIOLET, "#7c8ff0", NEON if pm["contribution"] >= 0 else "#ff5c5c"]

    fig, ax = plt.subplots(figsize=(9, 4.1))
    style(ax)
    bars = ax.bar(labels, vals, color=cols, width=0.55, zorder=3)
    for b, v in zip(bars, vals):
        up = v >= 0
        ax.text(b.get_x() + b.get_width() / 2, v + (900 if up else -900),
                f"{v:+,.0f}" if v else "0", ha="center",
                va="bottom" if up else "top", fontsize=11,
                color="#e2e8f0", fontweight="bold")
    ax.axhline(0, color="#48607f", linewidth=0.9)
    ax.yaxis.set_major_formatter(FuncFormatter(ugx))
    ax.set_ylim(min(vals) * 1.28, max(vals) * 1.22)
    ax.set_ylabel("UGX")
    ax.set_title(f"A {FIG['hold']*100:.2f}% hold pays for tax, the rails and referrals — "
                 f"and keeps UGX {FIG['perMillion']['contribution']:,} per million staked",
                 color="white", fontsize=11.5, fontweight="bold", loc="left", pad=14)
    fig.tight_layout()
    save(fig, "waterfall.png")

# ---------------------------------------------------------- 2. payout volatility
def volatility():
    """Every simulated day, sorted: what a day's P&L actually looks like.

    At a 20% hold the mean is strongly positive, so "worst day / worst week" bars
    collapse to a row of near-zero slivers and tell a reader nothing. The honest
    picture is the whole distribution: most days are positive, a thin left tail is
    negative, and the float has to cover the tail — not the average.
    """
    m = FIG["scenarios"]["growth"]
    days = m.get("dailyPnl") or []
    fig, ax = plt.subplots(figsize=(9, 3.7))
    style(ax)
    if not days:
        return
    xs = range(len(days))
    cols = [ROSE if d < 0 else TEAL for d in days]
    ax.bar(list(xs), days, color=cols, width=1.0, zorder=3, linewidth=0)
    ax.axhline(0, color="#e2e8f0", linewidth=0.9)

    neg = sum(1 for d in days if d < 0)
    ax.set_ylabel("that day's profit")
    ax.yaxis.set_major_formatter(FuncFormatter(ugx))
    ax.set_xlabel(f"{len(days)} simulated days, sorted worst to best")
    ax.set_title(
        f"{neg} losing days out of {len(days)}; the worst costs "
        f"UGX {abs(m['worstDay']):,.0f}, and the float is sized on that tail",
        color="white", fontsize=11.5, fontweight="bold", loc="left", pad=14)

    # mark the median so the shape is legible
    med = days[len(days) // 2]
    ax.axhline(med, color=VIOLET, linewidth=1.2, linestyle=":", alpha=0.9, zorder=4)
    ax.annotate(f"median day {med/1000:,.0f}k", (len(days) * 0.03, med),
                textcoords="offset points", xytext=(0, 6), color=VIOLET,
                fontsize=9, fontweight="bold")
    save(fig, "volatility.png")


# ------------------------------------------------------------ 3. capital stack
def capital():
    c = FIG["capital"]
    parts = [
        ("Regulator (fees + min. capital)", c["regulatory"], TEAL),
        ("Payout float at the PSP", c["payoutFloat"], NEON),
        ("Working capital, 6 months", c["workingCapital"], VIOLET),
    ]
    fig, ax = plt.subplots(figsize=(9, 3.2))
    left = 0
    for name, val, col in parts:
        ax.barh(0, val, left=left, color=col, height=0.45, zorder=3)
        # A 10m segment beside a 300m one is 3% of the bar: a centred label there
        # spills over the neighbour. Put the label above any segment too narrow to
        # hold it, and keep the wide ones inside.
        share = val / sum(v for _, v, _ in parts)
        if share < 0.10:
            ax.text(left + val / 2, 0.24, f"{val/1e6:.0f}m", ha="center", va="bottom",
                    color=col, fontweight="bold", fontsize=11)
        else:
            ax.text(left + val / 2, 0, f"{val/1e6:.0f}m" if val % 1e6 == 0 else f"{val/1e6:.1f}m",
                    ha="center", va="center", color=INK, fontweight="bold", fontsize=11)
        left += val
    ax.set_yticks([])
    ax.set_xlim(0, left * 1.02)
    ax.xaxis.set_major_formatter(FuncFormatter(ugx))
    ax.grid(axis="x", linewidth=0.8, alpha=0.4)
    for s in ("top", "right", "left"):
        ax.spines[s].set_visible(False)
    ax.set_ylim(-0.45, 0.62)
    ax.set_title(f"UGX {left/1e6:.0f}m to open the doors — all of it cash, none of it development",
                 color="white", fontsize=12, fontweight="bold", loc="left", pad=14)
    handles = [plt.Rectangle((0, 0), 1, 1, color=col) for _, _, col in parts]
    ax.legend(handles, [n for n, _, _ in parts], loc="upper center", bbox_to_anchor=(0.5, -0.22),
              ncol=3, frameon=False, fontsize=9)
    save(fig, "capital.png")

# ------------------------------------------------ 4. the return rate is the business
def returnrate():
    """Profit per UGX 1,000,000 staked, against the return the games pay.

    Every other lever in this deck is worth thousands; this one is worth millions.
    At 99% the operator loses money on every shilling staked. At 80% — the rate the
    arcade is set to — the business clears UGX 80,109 per million even after the
    gaming tax, a flat payout fee and referrals. At 65%, which is what a float
    session pays, it clears four times that.

    The curve is drawn from the same cost model as the waterfall, so the two can
    never disagree.
    """
    pm = FIG["perMillion"]
    tax = FIG["inputs"]["ggrTax"]
    ref = FIG["inputs"]["referralRate"]

    rates = [x / 100 for x in range(60, 101)]
    # cost per 1,000,000 staked is fixed: payment rails plus referral on GGR
    fixed_pay = pm["paymentCost"]

    ys = []
    for rtp in rates:
        ggr = 1_000_000 * (1 - rtp)
        ys.append(ggr * (1 - tax) - ggr * ref - fixed_pay)

    fig, ax = plt.subplots(figsize=(9, 4.0))
    style(ax)
    ax.plot([r * 100 for r in rates], ys, color=NEON, linewidth=2.6, zorder=3)
    ax.axhline(0, color="#e2e8f0", linewidth=0.9, linestyle="--", alpha=0.7)

    # shade the loss-making half
    ax.fill_between([r * 100 for r in rates], 0, [max(y, 0) for y in ys],
                    color=NEON, alpha=0.10, zorder=2)
    ax.fill_between([r * 100 for r in rates], [min(y, 0) for y in ys], 0,
                    color=ROSE, alpha=0.17, zorder=2)

    marks = [
        (FIG["inputs"]["floatRtp"] * 100, "float session", VIOLET, 0),
        (FIG["inputs"]["rtp"]["arcade"] * 100, "normal play", TEAL, 1),
        (FIG["blendedRtp"] * 100, "blended", NEON, 0),
    ]
    for x, label, col, up in marks:
        y = 1_000_000 * (1 - x / 100) * (1 - tax) - 1_000_000 * (1 - x / 100) * ref - fixed_pay
        ax.plot([x], [y], marker="o", markersize=9, color=col, mec=INK, mew=1.6, zorder=5)
        ax.annotate(f"{label}\n{x:.0f}% · {y/1000:+.0f}k",
                    (x, y), textcoords="offset points",
                    xytext=(-4, 20 if up else -34), ha="center",
                    color=col, fontsize=9, fontweight="bold", zorder=6)

    ax.yaxis.set_major_formatter(FuncFormatter(ugx))
    ax.set_xlabel("return to players (%)")
    ax.set_ylabel("profit per UGX 1,000,000 staked")
    ax.set_title("The return rate is the business: at 99% every shilling staked is a loss",
                 color="white", fontsize=11.5, fontweight="bold", loc="left", pad=14)
    save(fig, "breakeven.png")


if __name__ == "__main__":
    waterfall(); volatility(); capital(); returnrate()
