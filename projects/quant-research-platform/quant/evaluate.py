"""Does the trend timing help? Start-independent evaluation of a long/flat rule; no buy-and-hold benchmark."""
from __future__ import annotations

import numpy as np

from . import backtest

YEAR = 252


def _asset(c: np.ndarray) -> np.ndarray:
    r = np.zeros(len(c))
    r[1:] = c[1:] / c[:-1] - 1
    return r


def timing(dates: list[str], o: np.ndarray, c: np.ndarray, pos: np.ndarray, buy_bps: float, sell_bps: float,
           start: int, shifts: int = 100, seed: int = 0) -> dict | None:
    """Timing value (%/yr): mean net daily return minus average exposure × mean asset return, i.e. what being in on
    these days rather than others earned. 0 for any constant exposure; luck = the rule's own position path shifted
    in time (same exposure, holding runs and trade count)."""
    start = max(start, 2)
    n = len(c) - start
    if n <= 2 * YEAR:  # shifts need a year of room on both sides
        return None
    asset = _asset(c)[start:]
    base = slice(start - 2, None)  # two warm-up days so the position held at start carries in (no entry, no lost gap)

    def value(paths: np.ndarray) -> np.ndarray:
        r = backtest.daily_returns(o[base], c[base], paths, buy_bps, sell_bps)[2:]
        return (r.mean(0) - paths[1:-1].mean(0) * asset.mean()) * YEAR

    p = pos[base]
    k = np.random.default_rng(seed).integers(YEAR, n - YEAR, shifts)
    luck = value(np.stack([np.roll(p, s) for s in k], 1))
    held = p[1:-1].astype(float)
    v = float(value(p[:, None])[0])
    return {"from": dates[start], "value": v, "luck_mean": float(luck.mean()), "luck_sd": float(luck.std()),
            "beat": float((luck < v).mean() + 0.5 * np.isclose(luck, v).mean()), "exposure": float(held.mean()),
            "trades_per_year": float(np.abs(np.diff(held)).sum() / 2 / (n / YEAR))}


def swings(c: np.ndarray, depth: float) -> list[int]:
    """Alternating highs and lows, each move at least `depth`; the last point is the extreme so far (unconfirmed)."""
    hi = lo = 0
    for i in range(1, len(c)):
        hi, lo = (i if c[i] > c[hi] else hi), (i if c[i] < c[lo] else lo)
        if c[i] >= c[lo] * (1 + depth) or c[i] <= c[hi] * (1 - depth):
            up = c[i] >= c[lo] * (1 + depth)
            piv, ext = [lo if up else hi], i
            break
    else:
        return []
    for j in range(i + 1, len(c)):
        if c[j] > c[ext] if up else c[j] < c[ext]:
            ext = j
        elif c[j] <= c[ext] * (1 - depth) if up else c[j] >= c[ext] * (1 + depth):
            piv.append(ext)
            up, ext = not up, j
    return piv + [ext]


def declines(dates: list[str], o: np.ndarray, c: np.ndarray, pos: np.ndarray, buy_bps: float, sell_bps: float,
             start: int, depth: float = 0.25, top: int = 3) -> list[dict]:
    """The deepest falls since start (high → low, at least `depth`), each with its rebound to the next high: what the
    market did and what the rule made over the fall and over fall + rebound, so a late re-entry counts too."""
    net, b = np.zeros(len(c)), max(start, 2)
    net[b:] = backtest.daily_returns(o[b - 2:], c[b - 2:], pos[b - 2:], buy_bps, sell_bps)[2:]
    eq = np.cumprod(1 + net)
    piv = [start + k for k in swings(c[start:], depth)]
    legs = [(piv[k], piv[k + 1], piv[k + 2] if k + 2 < len(piv) - 1 else None)  # the last point is not a confirmed high
            for k in range(len(piv) - 1) if c[piv[k + 1]] < c[piv[k]] and c[piv[k + 1]] / c[piv[k]] - 1 <= -depth]
    out = []
    for a, t, r in sorted(legs, key=lambda e: c[e[1]] / c[e[0]])[:top]:
        end = r if r is not None else len(c) - 1
        out.append({"peak": dates[a], "trough": dates[t], "rebound": dates[r] if r is not None else None,
                    "fall": float(c[t] / c[a] - 1), "rule_fall": float(eq[t] / eq[a] - 1),
                    "cycle": float(c[end] / c[a] - 1), "rule_cycle": float(eq[end] / eq[a] - 1)})
    return sorted(out, key=lambda x: x["peak"])
