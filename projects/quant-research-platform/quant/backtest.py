"""Long/flat backtest: decide at close t, trade at open t+1, costs in bps per side."""
from __future__ import annotations

import math

import numpy as np

YEAR = 252


def daily_returns(open_: np.ndarray, close: np.ndarray, pos: np.ndarray,
                  buy_bps: float, sell_bps: float) -> np.ndarray:
    """pos: bool[n] or bool[n, k] target after close t. Returns r[n(, k)] with r[0]=0."""
    pos = pos.astype(float)
    if pos.ndim == 1:
        pos = pos[:, None]
        squeeze = True
    else:
        squeeze = False
    held = np.zeros_like(pos)  # held during session d (from open d)
    held[1:] = pos[:-1]
    overnight = np.ones(len(close))
    overnight[1:] = open_[1:] / close[:-1]
    intraday = close / open_
    prev_held = np.zeros_like(held)
    prev_held[1:] = held[:-1]
    growth = (1 + prev_held * (overnight[:, None] - 1)) * (1 + held * (intraday[:, None] - 1))
    change = held - prev_held
    cost = np.where(change > 0, buy_bps, 0.0) + np.where(change < 0, sell_bps, 0.0)
    growth *= 1 - cost / 1e4
    r = growth - 1
    return r[:, 0] if squeeze else r


def metrics(r: np.ndarray, pos: np.ndarray | None = None) -> dict:
    equity = np.cumprod(1 + r)
    years = len(r) / YEAR
    total = equity[-1] - 1
    cagr = equity[-1] ** (1 / years) - 1 if years > 0 else 0.0
    dd = equity / np.maximum.accumulate(equity) - 1
    std = r.std()
    out = {
        "total_return": float(total),
        "cagr": float(cagr),
        "max_drawdown": float(dd.min()),
        "volatility": float(std * math.sqrt(YEAR)),
        "sharpe": float(r.mean() / std * math.sqrt(YEAR)) if std > 0 else 0.0,
    }
    if pos is not None:
        out["exposure"] = float(pos.mean())
    return out


def trades(dates: list[str], open_: np.ndarray, pos: np.ndarray,
           buy_bps: float, sell_bps: float, last_close: float) -> list[dict]:
    """Round trips executed at next open; an open trade is marked at the last close."""
    out: list[dict] = []
    entry = None
    for t in range(len(pos) - 1):
        if pos[t] and (t == 0 or not pos[t - 1]):
            entry = (dates[t + 1], open_[t + 1] * (1 + buy_bps / 1e4))
        elif not pos[t] and t > 0 and pos[t - 1] and entry:
            px = open_[t + 1] * (1 - sell_bps / 1e4)
            out.append({"entry_date": entry[0], "entry": entry[1], "exit_date": dates[t + 1],
                        "exit": px, "return": px / entry[1] - 1, "open": False})
            entry = None
    if entry:  # still holding; a buy decided at the last close is not executed yet
        out.append({"entry_date": entry[0], "entry": entry[1], "exit_date": None,
                    "exit": last_close, "return": last_close / entry[1] - 1, "open": True})
    return out


def run(dates: list[str], open_: np.ndarray, close: np.ndarray, pos: np.ndarray,
        buy_bps: float, sell_bps: float, start_index: int = 0) -> dict:
    """The strategy on its own from start_index onward (evaluate.py says whether its timing helped)."""
    sl = slice(start_index, None)
    d, o, c, p = dates[sl], open_[sl], close[sl], pos[sl]
    r = daily_returns(o, c, p, buy_bps, sell_bps)
    all_trades = trades(d, o, p, buy_bps, sell_bps, float(c[-1]))
    closed = [x for x in all_trades if not x["open"]]
    wins = [x for x in closed if x["return"] > 0]
    return {
        "strategy": {**metrics(r, p), "trades": len(closed),
                     "win_rate": len(wins) / len(closed) if closed else None},
        "equity": np.cumprod(1 + r).round(5).tolist(),
        "dates": d,
        "trades": all_trades,
    }
