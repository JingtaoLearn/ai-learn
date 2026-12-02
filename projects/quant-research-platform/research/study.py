"""Background panel study: does a fixed trend rule's timing help, by era and asset group? (Live parameters are trained per instrument in quant/train.py; this informs the fallback rule.)

    python research/study.py [cache_dir]     # downloads ~70 instruments once (network), then a few minutes of CPU

Timing value = mean net daily return − average exposure × mean asset return (%/yr, net of costs): what being in on the
rule's days, rather than any other days at the same exposure, earned. Start-independent; 0 for any constant exposure.
Re-run yearly; pick the rule from the flat region with the lowest turnover, never the single best cell.
"""
from __future__ import annotations

import json
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from quant import backtest, data, engine  # noqa: E402
from quant.engine import Params  # noqa: E402

INDICES = {"000001.SS": "yahoo", "399001.SZ": "yahoo", "sh000300": "sina_index", "sh000905": "sina_index",
           "sh000016": "sina_index", "sz399006": "sina_index", "SPY": "yahoo", "QQQ": "yahoo", "IWM": "yahoo",
           "EEM": "yahoo", "GLD": "yahoo", "TLT": "yahoo"}
CN = ["600036", "601398", "601328", "601318", "600519", "000858", "000651", "600276", "600887", "601166", "600000",
      "600030", "601088", "600028", "601857", "600309", "000002", "600585", "601899", "600900", "000725", "600050",
      "601390", "601668", "600104", "000538", "600690", "601988", "600016", "601628", "600048", "000568", "600031",
      "000063", "600111", "601006", "600019", "601939", "600010", "000001"]
US = ["MSFT", "AAPL", "AMZN", "GOOGL", "JPM", "XOM", "JNJ", "PG", "KO", "WMT", "INTC", "CSCO", "GE", "NVDA", "BAC",
      "PFE", "CVX", "HD", "DIS"]
STOCKS = {c + (".SS" if c[0] == "6" else ".SZ"): "yahoo" for c in CN} | {c: "yahoo" for c in US}
ERAS = [("2005", "2010"), ("2010", "2015"), ("2015", "2019"), ("2019", "2023"), ("2023", "2027"), ("2010", "2027")]
RULES = {"default w250 e21 +.02/0": Params(250, 21, 0.02, 0.0), "old w20 e5 ±.2": Params(20, 5, 0.2, -0.2),
         "w250 e3 +.02/0": Params(250, 3, 0.02, 0.0), "w120 e8 +.02/0": Params(120, 8, 0.02, 0.0),
         "w60 e3 ±.05": Params(60, 3, 0.05, -0.05)}


def costs(code: str) -> tuple[float, float]:
    if code in INDICES:
        return 3, 3
    return (8, 13) if code.endswith((".SS", ".SZ")) else (2, 2)


def load(cache: pathlib.Path) -> dict:
    cache.mkdir(parents=True, exist_ok=True)
    out = {}
    for code, provider in (INDICES | STOCKS).items():
        f = cache / f"{code}.json"
        if not f.exists():
            f.write_text(json.dumps(data.history(provider, code)))
        bars = json.loads(f.read_text())
        out[code] = (np.array([b["date"] for b in bars]), np.array([b["open"] for b in bars]),
                     np.array([b["close"] for b in bars]))
    return out


def by_era(d, o, c, pos, bps) -> list[tuple[float, float] | None]:
    """(timing value %/yr, trades/yr) per era; None where the era has under two years of data."""
    net = backtest.daily_returns(o, c, pos, *bps)
    asset = np.r_[0, c[1:] / c[:-1] - 1]
    held = np.r_[0, pos[:-1].astype(float)]
    out = []
    for a, b in ERAS:
        m = (d >= a) & (d < b)
        m[:320] = False  # trend warm-up
        if m.sum() < 500:
            out.append(None)
            continue
        out.append(((net[m].mean() - held[m].mean() * asset[m].mean()) * 252,
                    np.abs(np.diff(held[m])).sum() / 2 / (m.sum() / 252)))
    return out


def table(title: str, rows: dict[str, dict[str, list]]) -> None:
    print(f"\n{title}\n{'':26s}{'grp':5s}" + "".join(f"{a}-{b[2:]:<16s}" for a, b in ERAS) + "trades/yr")
    for name, groups in rows.items():
        for g, res in groups.items():
            line = f"{name:26s}{g:5s}"
            for k in range(len(ERAS)):
                v = np.array([r[k][0] for r in res if r[k]])
                line += f"{v.mean():+6.1%} [{np.mean(v > 0):4.0%}]   " if len(v) else " " * 18
            print(line + f"{np.median([r[-1][1] for r in res if r[-1]]):.1f}")


def main() -> None:
    panel = load(pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path.home() / ".cache/quant-study")
    group = {c: "idx" if c in INDICES else "stk" for c in panel}
    rows = {}
    for name, p in RULES.items():
        rows[name] = {"idx": [], "stk": []}
        for code, (d, o, c) in panel.items():
            rows[name][group[code]].append(by_era(d, o, c, engine.single_positions(c, p, 0)[1], costs(code)))
    table("timing value by era: mean over names [share > 0]", rows)

    # Turnover is the axis that carries across eras; the exact cell does not.
    grid = [Params(w, e, 0.02, 0.0) for w in (20, 60, 120, 160, 200, 250, 300) for e in (1, 5, 13, 21)]
    val, trd = np.zeros((len(grid), len(ERAS) - 1)), np.zeros(len(grid))
    for i, p in enumerate(grid):
        res = [by_era(d, o, c, engine.single_positions(c, p, 0)[1], costs(code)) for code, (d, o, c) in panel.items()]
        val[i] = [np.mean([r[k][0] for r in res if r[k]]) for k in range(len(ERAS) - 1)]
        trd[i] = np.median([r[-1][1] for r in res if r[-1]])
    print("\nrank correlation of panel timing value with turnover (negative = slower is better):")
    rank = lambda x: np.argsort(np.argsort(x))
    print("  " + "  ".join(f"{a}-{b[2:]}: {np.corrcoef(rank(val[:, k]), rank(trd))[0, 1]:+.2f}"
                           for k, (a, b) in enumerate(ERAS[:-1])))


if __name__ == "__main__":
    main()
