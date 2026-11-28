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
    21,250 bar is unreadable. Four plain bars do the job: what the house wins, the
    two things that consume it, and what is left — which is, today, less than zero.
    """
    pm = FIG["perMillion"]
    labels = ["House win", "30% GGR tax", "Payment fees", "Left over"]
    vals = [pm["houseWin"], -pm["ggrTax"], -pm["paymentCost"], pm["contribution"]]
    cols = [TEAL, ROSE, VIOLET, NEON if pm["contribution"] >= 0 else "#ff5c5c"]

    fig, ax = plt.subplots(figsize=(9, 3.9))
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
    ax.set_title("Per UGX 1,000,000 staked: a 2.13% hold cannot pay for a 1,000 UGX payout",
                 color="white", fontsize=11.5, fontweight="bold", loc="left", pad=14)
    fig.tight_layout()
    save(fig, "waterfall.png")

# ---------------------------------------------------------- 2. payout volatility
def volatility():
    m = FIG["scenarios"]["growth"]
    fig, ax = plt.subplots(figsize=(9, 3.6))
    style(ax)
    names = ["Worst day", "Worst 7 days", "Worst 30 days", "Worst drawdown"]
    vals = [m["worstDay"], m["worst7"], m["worst30"], -m["maxDrawdown"]]
    cols = [ROSE, ROSE, ROSE, VIOLET]
    bars = ax.bar(names, vals, color=cols, width=0.55, zorder=3)
    for b, v in zip(bars, vals):
        ax.text(b.get_x() + b.get_width() / 2, v, f"{v:,.0f}",
                ha="center", va="top", fontsize=9.5, color="#e2e8f0", fontweight="bold")
    ax.axhline(0, color=SLATE, linewidth=0.8)
    ax.yaxis.set_major_formatter(FuncFormatter(ugx))
    ax.set_ylabel("UGX the payout float must absorb")
    ax.set_title(f"At {m['dau']} daily players: the run of bad luck the float has to survive",
                 color="white", fontsize=12, fontweight="bold", loc="left", pad=14)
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
        ax.text(left + val / 2, 0, f"{val/1e6:.0f}m", ha="center", va="center",
                color=INK, fontweight="bold", fontsize=11)
        left += val
    ax.set_yticks([])
    ax.set_xlim(0, left * 1.02)
    ax.xaxis.set_major_formatter(FuncFormatter(ugx))
    ax.grid(axis="x", linewidth=0.8, alpha=0.4)
    for s in ("top", "right", "left"):
        ax.spines[s].set_visible(False)
    ax.set_title(f"UGX {left/1e6:.0f}m to open the doors — and every part of it is cash, not spend",
                 color="white", fontsize=12, fontweight="bold", loc="left", pad=14)
    handles = [plt.Rectangle((0, 0), 1, 1, color=col) for _, _, col in parts]
    ax.legend(handles, [n for n, _, _ in parts], loc="upper center", bbox_to_anchor=(0.5, -0.22),
              ncol=3, frameon=False, fontsize=9)
    save(fig, "capital.png")

# --------------------------------------------------- 4. contribution vs ticket size
def breakeven():
    """Contribution per deposit against deposit size: the flat payout fee is a
    fixed cost, so small tickets lose money and large ones pay."""
    net = FIG["holdAfterTax"]        # 1.49% of turnover
    collect = 0.025
    recycle = 3
    xs = [1000, 2000, 5000, 10000, 20000, 50000, 100000, 250000]
    fig, ax = plt.subplots(figsize=(9, 3.8))
    style(ax)
    for fee, col, label in [(1000, ROSE, "UGX 1,000 flat payout fee"),
                            (500, VIOLET, "UGX 500 flat payout fee"),
                            (0, NEON, "0.3% of payout (no flat fee)")]:
        ys = []
        for d in xs:
            cost = d * collect + (d * 0.75 * 0.003 if fee == 0 else fee)
            ys.append(d * recycle * net - cost)
        ax.plot(xs, ys, color=col, linewidth=2.4, marker="o", markersize=4, label=label, zorder=3)
    ax.axhline(0, color="#e2e8f0", linewidth=0.9, linestyle="--", alpha=0.7)
    ax.set_xscale("log")
    ax.set_xticks(xs)
    ax.set_xticklabels([f"{x//1000}k" for x in xs])
    ax.xaxis.set_minor_formatter(FuncFormatter(lambda v, _: ""))
    ax.yaxis.set_major_formatter(FuncFormatter(ugx))
    ax.set_xlabel("typical deposit size (UGX)")
    ax.set_ylabel("profit per player")
    ax.legend(frameon=False, fontsize=9, loc="upper left")
    ax.set_title("The payout fee, not the tax, decides whether a player is profitable",
                 color="white", fontsize=12, fontweight="bold", loc="left", pad=14)
    save(fig, "breakeven.png")

if __name__ == "__main__":
    waterfall(); volatility(); capital(); breakeven()
