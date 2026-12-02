"""Per-instrument walk-forward training.

Every half-year (the first session of January and of July) the instrument's parameters are re-picked using only the
bars before that session, and traded until the next pick. Stitching the picks gives an out-of-sample position path over
the whole history: that path, not any single rule replayed on its own training data, is what gets evaluated and traded.

Each candidate rule's positions are causal (a state machine started at WARMUP), so one pass per candidate gives its
returns over the full history and the objective at any pick date is a prefix sum: no look-ahead, and cheap.
"""
from __future__ import annotations

import itertools

import numpy as np

from . import backtest, engine
from .operators import OPERATORS, WARMUP, Rule, positions

BUY = [0.0, 0.02, 0.05, 0.1, 0.2, 0.3]
SELL = [0.0, -0.02, -0.05, -0.1, -0.2, -0.3]
MIN_BARS = 3 * 252  # history after the warm-up before the first pick
METHOD = {"objective": "timing value, neighbour-smoothed; only cells with a full neighbourhood can win",
          "cadence": "half-yearly", "buy": BUY, "sell": SELL, "min_years": 3, "warmup": WARMUP, "frozen": "2026-12-02"}


def half(date: str) -> str:
    return date[:5] + ("01" if date[5:7] < "07" else "07")


def pick_starts(dates: list[str], next_half: str | None = None) -> list[tuple[str, int]]:
    """(half, index of its first session) for each pick; a pick for the half that starts at the next session gets
    index len(dates) (it applies from the decision at the latest close)."""
    out, seen = [], None
    for i, d in enumerate(dates):
        h = half(d)
        if h != seen:
            seen = h
            if i >= WARMUP + MIN_BARS:
                out.append((h, i))
    if next_half and next_half != seen and len(dates) >= WARMUP + MIN_BARS:
        out.append((next_half, len(dates)))
    return out


def _smooth(a: np.ndarray) -> np.ndarray:
    """Mean over the ±1 neighbourhood on every parameter axis (last axis = pick date). Only cells with the full
    neighbourhood are eligible: an edge cell averages fewer, noisier scores, and taking the max would reward that noise
    (on trendless random walks, edge picks ran at 2-3x their share). Outer grid values still count as neighbours."""
    axes = a.ndim - 1
    pad = np.pad(a, [(1, 1)] * axes + [(0, 0)], constant_values=np.nan)
    tot, cnt = np.zeros_like(a), np.zeros_like(a)
    for off in itertools.product(range(3), repeat=axes):
        v = pad[tuple(slice(q, q + s) for q, s in zip(off, a.shape[:-1]))]
        ok = ~np.isnan(v)
        tot += np.where(ok, v, 0)
        cnt += ok
    return np.where(cnt == 3 ** axes, tot / np.maximum(cnt, 1), np.nan)


def walk_forward(dates: list[str], o: np.ndarray, c: np.ndarray, buy_bps: float, sell_bps: float,
                 next_half: str | None = None, ops: list[str] | None = None) -> list[dict]:
    """The pick for every half-year, each made with bars strictly before its first session."""
    starts = pick_starts(dates, next_half)
    if not starts:
        return []
    ends = np.array([i for _, i in starts])  # objective over [WARMUP, end)
    asset = np.r_[0, c[1:] / c[:-1] - 1]
    asset[:WARMUP] = 0
    a_cum = np.cumsum(asset)
    buys, sells = np.array([b for b in BUY for _ in SELL]), np.array([s for _ in BUY for s in SELL])
    best = np.full(len(ends), -np.inf)
    choice: list[Rule | None] = [None] * len(ends)
    for name in ops or list(OPERATORS):
        op = OPERATORS[name]
        keys = list(op.grid)
        combos = list(itertools.product(*(op.grid[k] for k in keys)))
        score = np.full((*[len(op.grid[k]) for k in keys], len(BUY), len(SELL), len(ends)), np.nan)
        for idx in itertools.product(*(range(len(op.grid[k])) for k in keys)):
            params = {k: op.grid[k][j] for k, j in zip(keys, idx)}
            s = op.fn(c, **params)
            pos = engine.positions(s, engine.first_eligible(s, WARMUP), buys, sells)
            net = backtest.daily_returns(o, c, pos, buy_bps, sell_bps)
            held = np.zeros_like(net)
            held[1:] = pos[:-1]
            net[:WARMUP] = held[:WARMUP] = 0
            span = (ends - WARMUP)[:, None]
            mean_net = np.cumsum(net, 0)[ends - 1] / span
            exposure = np.cumsum(held, 0)[ends - 1] / span
            mean_asset = (a_cum[ends - 1] / (ends - WARMUP))[:, None]
            tv = (mean_net - exposure * mean_asset) * 252  # [pick, buy*sell]
            score[idx] = tv.T.reshape(len(BUY), len(SELL), len(ends))
        sm = _smooth(score).reshape(len(combos) * len(BUY) * len(SELL), len(ends))
        sm = np.where(np.isnan(sm), -np.inf, sm)
        top = sm.argmax(0)
        for k, flat in enumerate(top):
            if sm[flat, k] > best[k]:
                ci, rest = divmod(int(flat), len(BUY) * len(SELL))
                bi, si = divmod(rest, len(SELL))
                best[k] = sm[flat, k]
                choice[k] = Rule.of(name, dict(zip(keys, combos[ci])), BUY[bi], SELL[si])
    return [{"half": h, **rule.as_dict(), "score": float(sc)} for (h, _), rule, sc in zip(starts, choice, best)]


def stitch(dates: list[str], c: np.ndarray, picks: list[dict], live_from: str | None = None
           ) -> tuple[np.ndarray, list[tuple[int, Rule]]]:
    """Out-of-sample target positions: pick k decides from the close before its half starts until the close before
    the next half. Returns positions and (index of first decision, rule) per pick. `live_from` (live paths only): the
    latest pick cannot have decided before the close it was trained or switched on at, so the previous pick holds until
    then and a late switch is today's signal."""
    pos = np.zeros(len(c), bool)
    spans, cache = [], {}
    for k, pk in enumerate(picks):
        rule = Rule.of(pk["operator"], pk["op_params"], pk["buy"], pk["sell"])
        a = first_index(dates, pk["half"]) - 1
        if live_from and k == len(picks) - 1 and k:
            a = max(a, next((i for i, d in enumerate(dates) if d >= live_from), len(c)))
        b = first_index(dates, picks[k + 1]["half"]) - 1 if k + 1 < len(picks) else len(c)
        if rule not in cache:
            cache[rule] = positions(c, rule)[1]
        if a < len(c):
            pos[max(a, 0):b] = cache[rule][max(a, 0):b]
        spans.append((max(a, 0), rule))
    return pos, spans


def first_index(dates: list[str], h: str) -> int:
    """Index of the first session of half `h` (len(dates) if it has not started yet)."""
    return next((i for i, d in enumerate(dates) if d >= h + "-01"), len(dates))
