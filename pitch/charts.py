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
    ax.set_title(f"Per UGX 1,000,000 staked: a {FIG['hold']*100:.2f}% hold cannot pay for "
                 f"payment fees plus referral rewards",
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

# ------------------------------------------- 4. does a deposit pay for itself?
def breakeven():
    """Profit per DEPOSIT against deposit size.

    The unit is the deposit, not the player, because that is how the PSP bills:
    one collection fee in, a fixed number of withdrawals out, at a flat price
    each. The flat part does not shrink with the ticket, so the line starts deep
    negative and climbs. Where it crosses zero is the whole argument of this deck.
    """
    pm = FIG["perMillion"]
    pay = FIG["inputs"]["pay"]
    tax = FIG["inputs"]["ggrTax"]
    ref = FIG["inputs"]["referralRate"]
    recycle = FIG["recycle"]
    hold = 1 - FIG["blendedRtp"]
    net = hold * (1 - tax) * (1 - ref)      # house margin on turnover, after tax and referral

    xs = [1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000, 250_000]

    def per_deposit(d, flat, pct):
        turnover = d * recycle
        revenue = turnover * net
        cost = d * pay["collectPct"] + (flat * pay["topupsPerDeposit"] if flat else 0)
        cost += d * pay["withdrawRatio"] * pct
        return revenue - cost

    fig, ax = plt.subplots(figsize=(9, 3.9))
    style(ax)
    lines = [
        (pay["payoutFee"], 0.0, ROSE, f"UGX {pay['payoutFee']:,} flat per withdrawal (today)"),
        (500, 0.0, VIOLET, "UGX 500 flat per withdrawal (negotiated)"),
        (0, 0.003, NEON, "0.3% of payout, no flat fee (the goal)"),
    ]
    for flat, pct, col, label in lines:
        ys = [per_deposit(d, flat, pct) for d in xs]
        ax.plot(xs, ys, color=col, linewidth=2.4, marker="o", markersize=4, label=label, zorder=3)
        # mark where each crosses break-even, if it does within the plotted range
        for i in range(len(xs) - 1):
            if ys[i] < 0 <= ys[i + 1]:
                # straight-line interpolation between the two sampled points
                x = xs[i] + (xs[i + 1] - xs[i]) * (-ys[i]) / (ys[i + 1] - ys[i])
                ax.plot([x], [0], marker="o", markersize=8, color=col, mec="white", mew=1.4, zorder=5)
                ax.annotate(f"UGX {x:,.0f}", (x, 0), textcoords="offset points",
                            xytext=(0, 16) if x > 20_000 else (0, -22),
                            ha="center", color=col, fontsize=9.5, fontweight="bold")

    ax.axhline(0, color="#e2e8f0", linewidth=0.9, linestyle="--", alpha=0.7)
    ax.set_xscale("log")
    ax.set_xticks(xs)
    ax.set_xticklabels([f"{x//1000}k" for x in xs])
    ax.xaxis.set_minor_formatter(FuncFormatter(lambda v, _: ""))
    ax.yaxis.set_major_formatter(FuncFormatter(ugx))
    ax.set_xlabel("deposit size (UGX)")
    ax.set_ylabel("profit on that deposit")
    ax.legend(frameon=False, fontsize=9, loc="upper left")
    ax.set_title("A deposit does not pay for itself until it is large enough to absorb a fixed withdrawal fee",
                 color="white", fontsize=11.5, fontweight="bold", loc="left", pad=14)
    save(fig, "breakeven.png")


if __name__ == "__main__":
    waterfall(); volatility(); capital(); breakeven()
