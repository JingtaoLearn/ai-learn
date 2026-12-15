"""Trend operators and the signal rule built on them.

An operator turns closes into a trend slope (%/day). Register a new one with @operator: training searches its grid and
the UI offers it, with no other change. The signal rule is the same for every operator: hysteresis on the slope with
`buy` / `sell` thresholds, decided at close t and executed at the open of t+1.
"""
from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np

from . import engine

WARMUP = 500  # bars before any rule may trade: long windows and EMA seeds must settle (same for training and live)


@dataclass(frozen=True)
class Operator:
    name: str
    label: str
    grid: dict[str, list]
    fn: Callable[..., np.ndarray]  # closes -> slope %/day
    level: Callable[..., np.ndarray] | None  # closes -> log trend level, for the chart only


OPERATORS: dict[str, Operator] = {}


def operator(name: str, label: str, grid: dict[str, list], level: Callable[..., np.ndarray] | None = None):
    def register(fn):
        OPERATORS[name] = Operator(name, label, grid, fn, level)
        return fn
    return register


# outermost values only serve as neighbours (see train._smooth): eligible windows 20-250, spans 3-13
WINDOWS, SPANS = [10, 20, 40, 60, 120, 250, 500], [1, 3, 5, 8, 13, 21]


@operator("ols", "回归外推", {"window": WINDOWS, "ema": SPANS}, level=lambda c, window, ema: engine.smooth_curve(c, window, ema))
def _ols(close: np.ndarray, window: int, ema: int) -> np.ndarray:
    """Rolling log-OLS line projected one day ahead, EMA-smoothed (the original Trend Sentinel curve)."""
    return engine.slope_series(close, window, ema)


@operator("ema", "指数均线", {"window": WINDOWS, "ema": SPANS},
          level=lambda c, window, ema: engine.ema(engine.ema(np.log(c), window), ema))
def _ema(close: np.ndarray, window: int, ema: int) -> np.ndarray:
    """EMA(window) of log price, smoothed again by EMA(ema)."""
    return engine.slope_from_smooth(engine.ema(engine.ema(np.log(close), window), ema))


def _rolling(close: np.ndarray, window: int, kernel: np.ndarray) -> np.ndarray:
    out = np.full(len(close), np.nan)
    if len(close) >= window:
        out[window - 1:] = np.convolve(np.log(close), kernel[::-1], mode="valid")
    return out


def _fit_end(close: np.ndarray, window: int, ema: int) -> np.ndarray:
    """Value of the rolling OLS line at its last point, EMA-smoothed (the chart's trend line for linreg)."""
    x = np.arange(window) - (window - 1) / 2
    return engine.ema(_rolling(close, window, 1 / window + x * (window - 1) / 2 / (x * x).sum()), ema)


@operator("linreg", "回归斜率", {"window": WINDOWS, "ema": SPANS}, level=_fit_end)
def _linreg(close: np.ndarray, window: int, ema: int) -> np.ndarray:
    """Slope of the OLS line through the last `window` log closes, EMA-smoothed."""
    x = np.arange(window) - (window - 1) / 2
    return 100 * np.expm1(engine.ema(_rolling(close, window, x / (x * x).sum()), ema))


@dataclass(frozen=True)
class Rule:
    op: str
    params: tuple  # ((name, value), ...) sorted, so rules hash and compare
    buy: float
    sell: float

    @staticmethod
    def of(op: str, params: dict, buy: float, sell: float) -> Rule:
        if op not in OPERATORS:
            raise ValueError(f"unknown operator {op}")
        spec = OPERATORS[op].grid
        bounds = {"window": (2, 500), "ema": (1, 100)}
        if set(params) != set(spec) or any(not bounds.get(k, (1, 10_000))[0] <= int(v) <= bounds.get(k, (1, 10_000))[1]
                                           for k, v in params.items()):
            raise ValueError("invalid operator parameters")
        if not float(buy) >= float(sell):
            raise ValueError("buy line must not be below the sell line")
        return Rule(op, tuple(sorted((k, int(v)) for k, v in params.items())), float(buy), float(sell))

    @property
    def p(self) -> dict:
        return dict(self.params)

    def as_dict(self) -> dict:
        return {"operator": self.op, "op_params": self.p, "buy": self.buy, "sell": self.sell}

    def label(self) -> str:
        names = {"window": "窗口", "ema": "平滑"}
        p = self.p
        args = " ".join(f"{names.get(k, k)} {p[k]}" for k in OPERATORS[self.op].grid)
        return f"{OPERATORS[self.op].label}（{args}）买 {self.buy:+g} 卖 {self.sell:+g}"


def slope(close: np.ndarray, rule: Rule) -> np.ndarray:
    return OPERATORS[rule.op].fn(close, **rule.p)


def level(close: np.ndarray, rule: Rule) -> np.ndarray | None:
    f = OPERATORS[rule.op].level
    return None if f is None else np.exp(f(close, **rule.p))


def positions(close: np.ndarray, rule: Rule) -> tuple[np.ndarray, np.ndarray]:
    s = slope(close, rule)
    return s, engine.positions(s, engine.first_eligible(s, WARMUP), np.array([rule.buy]), np.array([rule.sell]))[:, 0]


def trigger(close: np.ndarray, rule: Rule, target: float) -> float:
    """Next close at which the next slope equals `target`. Every operator is a linear filter of log price followed by
    linear EMAs, so log1p(slope/100) is affine in the log of the next close: two evaluations solve it exactly."""
    x1, x2 = math.log(close[-1]), math.log(close[-1]) + 0.01
    f1, f2 = (math.log1p(slope(np.append(close, math.exp(x)), rule)[-1] / 100) for x in (x1, x2))
    return math.exp(x1 + (math.log1p(target / 100) - f1) * (x2 - x1) / (f2 - f1))


def threshold(close: np.ndarray, rule: Rule, held: bool, horizon: int = 250) -> dict | None:
    """Price a steady path must reach by day n (1..horizon) to cross the line the position watches, and the day a
    flat price crosses on its own. log1p(slope/100) is a time-invariant linear filter of log price, so one impulse
    response gives every n exactly: ramp to total u over n days moves day k by u/n * sum_j j*h[k-j]."""
    line = rule.sell if held else rule.buy
    now = slope(close, rule)[-1]
    if (now <= line) if held else (now >= line):
        return None
    x0, eps, target = math.log(close[-1]), 0.01, math.log1p(line / 100)
    flat_logs = np.full(horizon, x0)
    f = lambda logs: np.log1p(slope(np.append(close, np.exp(logs)), rule)[-horizon:] / 100)
    flat = f(flat_logs)
    h = (f(flat_logs + np.r_[eps, np.zeros(horizon - 1)]) - flat) / eps
    a = np.convolve(np.arange(1, horizon + 1), h)[:horizon]
    crossed = flat <= target if held else flat >= target
    flat_day = int(np.argmax(crossed)) + 1 if crossed.any() else None
    with np.errstate(divide="ignore", invalid="ignore"):
        q = np.where(a > 1e-12, (target - flat) / a, -np.inf if held else np.inf)
    q = np.maximum.accumulate(q) if held else np.minimum.accumulate(q)
    n = np.arange(1, (flat_day or horizon + 1))
    u = np.minimum(n * q[n - 1], 0) if held else np.maximum(n * q[n - 1], 0)
    ok = np.isfinite(u)
    return {"side": "sell" if held else "buy", "flat_day": flat_day,
            "ladder": [[int(k), round(float(close[-1] * math.exp(v)), 4)] for k, v in zip(n[ok], u[ok])]}


def snapshot(close: np.ndarray, rule: Rule, pos: np.ndarray, s: np.ndarray) -> dict:
    """State after the latest close for the live position path `pos` (which may be stitched from several rules) and
    the current rule's slope `s`, plus the next-close prices that would cross each line."""
    held, before = bool(pos[-1]), bool(pos[-2]) if len(pos) > 1 else False
    action = ("BUY" if held else "SELL") if held != before else ("HOLD" if held else "WAIT")
    now = float(s[-1])
    buy_line = trigger(close, rule, rule.buy) if now < rule.buy else None
    sell_line = trigger(close, rule, rule.sell) if now > rule.sell else None
    t0 = engine.first_eligible(s, WARMUP)
    prev, cur = s[t0:-1], s[t0 + 1:]
    ups = np.nonzero((prev < rule.buy) & (rule.buy <= cur))[0]
    downs = np.nonzero((prev > rule.sell) & (rule.sell >= cur))[0]
    return {"action": action, "position": int(held), "slope": now, "prev_slope": float(s[-2]),
            "buy_trigger": buy_line if not held else None, "sell_trigger": sell_line if held else None,
            "buy_line_price": buy_line, "sell_line_price": sell_line,
            "buy_cross_index": int(t0 + 1 + ups[-1]) if len(ups) else None,
            "sell_cross_index": int(t0 + 1 + downs[-1]) if len(downs) else None}
