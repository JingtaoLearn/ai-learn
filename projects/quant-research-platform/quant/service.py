"""Orchestration: refresh data, views, rule evaluation, daily signals, pre-close alerts."""
from __future__ import annotations

import logging
import math
import os
import time
from datetime import UTC, datetime

import numpy as np

from . import backtest, compare, data, engine, evaluate, portfolio
from .engine import Params
from .store import DEFAULT_RULE, Store

log = logging.getLogger("quant")
FAR = 0.10  # a line further than this from the close is not a next-day price: show how far the slope is instead
RECENT = "2010-01-04"  # report cards also show the timing value without the 2008 crash
ACTION_CN = {"BUY": "买入", "SELL": "卖出", "HOLD": "持有", "WAIT": "观望"}


def params_of(inst: dict) -> Params:
    return Params(int(inst["window"]), int(inst["ema"]), float(inst["buy"]), float(inst["sell"]))


def start_index(dates: list[str], start: str) -> int:
    return next((i for i, d in enumerate(dates) if d >= start), len(dates))


class Service:
    def __init__(self, store: Store):
        self.store = store
        self._prices_at = 0.0
        self._evals: dict = {}

    # live prices of what the user actually holds (ETFs etc.) and USD/CNY, throttled
    def update_vehicle_prices(self, force: bool = False) -> None:
        if not force and time.time() - self._prices_at < 120:
            return
        self._prices_at = time.time()
        insts = [i for i in self.store.instruments() if i["hold_code"]]
        try:
            q = data.quotes([data.vehicle_code(i) for i in insts] + ["fx_susdcny"])
        except Exception as exc:
            log.warning("vehicle quotes failed: %s", exc)
            return
        for i in insts:
            v = q.get(data.vehicle_code(i))
            if v and v["price"] > 0:
                self.store.update_instrument(i["symbol"], hold_price=v["price"], hold_price_at=v.get("time"))
        if q.get("fx_susdcny", {}).get("price"):
            self.store.set_setting("fx_usdcny", str(q["fx_susdcny"]["price"]))

    def fx(self, inst: dict) -> float:
        return float(self.store.setting("fx_usdcny", "7.1")) if inst["currency"] == "USD" else 1.0

    def total_capital(self) -> float | None:
        v = self.store.setting("total_capital")
        return float(v) if v else None

    # data
    def refresh(self, inst: dict) -> int:
        try:
            bars = data.history(inst["provider"], inst["code"])
        except Exception as exc:  # keep the previous bars; surface the error in the UI
            self.store.update_instrument(inst["symbol"], refresh_error=str(exc)[:300])
            raise
        if bars and bars[-1]["date"] == data.unfinished_session(inst["market"]):
            bars = bars[:-1]  # today's bar is unfinished while the market is open: close signals wait for the close
        self.store.replace_bars(inst["symbol"], bars)
        return len(bars)

    def refresh_all(self) -> dict:
        out = {}
        for inst in self.store.instruments(enabled_only=True):
            try:
                out[inst["symbol"]] = self.refresh(inst)
            except Exception as exc:
                log.warning("refresh %s failed: %s", inst["symbol"], exc)
                out[inst["symbol"]] = f"error: {exc}"
        self.update_vehicle_prices(force=True)
        return out

    def _arrays(self, symbol: str, upto: str | None = None):
        bars = [b for b in self.store.bars(symbol) if upto is None or b["date"] < upto]
        dates = [b["date"] for b in bars]
        o = np.array([b["open"] for b in bars], float)
        c = np.array([b["close"] for b in bars], float)
        return bars, dates, o, c

    # views
    def view(self, inst: dict, with_backtest: bool = True) -> dict:
        bars, dates, o, c = self._arrays(inst["symbol"])
        p = params_of(inst)
        if len(c) < p.window + 3:
            return {"instrument": inst, "ready": False}
        si = start_index(dates, inst["start_date"])
        snap = engine.snapshot(c, p, si)
        snap.update(date=dates[-1], close=float(c[-1]), change=float(c[-1] / c[-2] - 1),
                    provisional=bool(bars[-1]["provisional"]),
                    buy_cross=dates[snap["buy_cross_index"]] if snap["buy_cross_index"] is not None else None,
                    sell_cross=dates[snap["sell_cross_index"]] if snap["sell_cross_index"] is not None else None)
        for side, line in (("buy", p.buy), ("sell", p.sell)):
            far = snap[f"{side}_line_price"] and abs(snap[f"{side}_line_price"] / c[-1] - 1) > FAR
            snap[f"far_{side}"] = line if far else None
            if far:
                snap[f"{side}_line_price"] = snap[f"{side}_trigger"] = None
        out = {"instrument": inst, "ready": True, "signal": snap, "me": self.me(inst, snap, c)}
        _, model_pos = engine.single_positions(c, p, si)
        out["me"]["since"] = compare.since_start(
            dates, o, c, model_pos, out["me"]["trades"], out["me"]["vehicle_ratio"],
            inst["buy_bps"], inst["sell_bps"], out["me"]["full_amount"])
        if with_backtest:
            slope, pos = engine.single_positions(c, p, si)
            smooth = np.exp(engine.smooth_curve(c, p.window, p.ema))
            bt = backtest.run(dates, o, c, pos, inst["buy_bps"], inst["sell_bps"], si)
            out.update(
                bars=[[b["date"], round(b["open"], 4), round(b["high"], 4), round(b["low"], 4),
                       round(b["close"], 4)] for b in bars],
                trend=[None if np.isnan(v) else round(float(v), 4) for v in smooth],
                slope=[None if np.isnan(v) else round(float(v), 4) for v in slope],
                position=pos.astype(int).tolist(),
                start_index=si,
                backtest=bt,
            )
        return out

    def me(self, inst: dict, snap: dict, close: np.ndarray) -> dict:
        m = portfolio.me(self.store, inst, snap, self.fx(inst), self.total_capital(), bool(inst["advice"]))
        # Scale signal-instrument prices (index points) to the traded vehicle (ETF price).
        k = inst["hold_price"] / snap["close"] if inst["hold_code"] and inst["hold_price"] else 1.0
        m["vehicle_ratio"] = k
        adv = m.get("advice") or {}
        # Whipsaw: the model's opposite line is within one typical daily move of today's close.
        other = {"SELL": snap["buy_line_price"], "BUY": snap["sell_line_price"]}.get(adv.get("action"))
        if other and len(close) > 21:
            sigma = float(np.std(np.diff(np.log(close[-21:]))))
            if abs(math.log(other / snap["close"])) <= sigma:
                adv["whipsaw"] = {"price": other, "dist": other / snap["close"] - 1}
        return m

    def evaluation(self, inst: dict) -> dict | None:
        """Timing value with its luck band and the deepest falls, over all history after the trend warm-up.
        Heavy (100 shifted paths), so cached per data day, parameters and costs; never used by jobs."""
        _, dates, o, c = self._arrays(inst["symbol"])
        p = params_of(inst)
        key = (inst["symbol"], len(c), dates[-1] if dates else None, float(c[-1]) if len(c) else None,
               *p.as_dict().values(), inst["buy_bps"], inst["sell_bps"])
        ev = self._evals.get(key)
        if ev is None:
            if len(c) < p.window + 3:
                return None
            slope, pos = engine.single_positions(c, p, 0)
            t0 = engine.first_eligible(slope, 0) + 1
            args = (dates, o, c, pos, inst["buy_bps"], inst["sell_bps"], t0)
            since = start_index(dates, RECENT)
            if len(self._evals) > 50:  # trial parameters from the what-if panel
                self._evals.clear()
            ev = self._evals[key] = {"timing": evaluate.timing(*args), "declines": evaluate.declines(*args),
                                     "recent": evaluate.timing(*args[:-1], since) if since > t0 else None,
                                     "default_rule": p.as_dict() == DEFAULT_RULE}
        return ev

    def declare_state(self, symbol: str, qty: float, cost: float | None, position_pct: float | None,
                      date: str | None) -> None:
        """Record what the user holds right now, without inventing buy/sell history."""
        self.update_vehicle_prices(force=True)
        v = self.view(self.store.instrument(symbol), with_backtest=False)
        price = cost or (v.get("me") or {}).get("price")
        if not price:
            raise ValueError("no current price; enter a cost price")
        date = date or v["signal"]["date"]
        self.store.add_trade(symbol, date, "INIT", float(price), float(qty), "登记现状", None)
        if qty > 0 and position_pct:  # "200 g is 100%" defines the full position
            self.store.update_instrument(symbol, full_mode="qty", full_value=qty * 100 / position_pct)

    def summary(self, items: list[dict]) -> dict:
        """Whole-portfolio numbers in CNY."""
        cap = self.total_capital()
        tot = {"value": 0.0, "cost": 0.0, "realized": 0.0, "full": 0.0, "defined": 0}
        for it in items:
            if not it.get("ready"):
                continue
            m, fx = it["me"], it["me"]["fx"]
            tot["value"] += (m["value"] or 0) * fx
            tot["cost"] += (m["cost"] or 0) * fx
            tot["realized"] += sum(r["pnl"] for r in m["realized"]) * fx
            if m.get("full_amount"):
                tot["full"] += m["full_amount"] * fx
                tot["defined"] += 1
        tot["pnl"] = tot["value"] - tot["cost"]
        tot["pnl_pct"] = tot["pnl"] / tot["cost"] if tot["cost"] else None
        tot["total_capital"] = cap
        tot["invested"] = tot["value"] / cap if cap else None
        tot["cash"] = cap - tot["value"] if cap else None
        tot["fx_usdcny"] = float(self.store.setting("fx_usdcny", "7.1"))
        return tot

    def overview(self) -> list[dict]:
        self.update_vehicle_prices()
        out = []
        for inst in self.store.instruments():
            v = self.view(inst, with_backtest=False)
            if v["ready"]:
                _, dates, _, c = self._arrays(inst["symbol"])
                v["spark"] = [round(float(x), 4) for x in c[-120:]]
                v["evaluation"] = self.evaluation(inst)
            out.append(v)
        return out

    # daily signal after the close
    def daily(self, markets: list[str], refresh: bool = True, dry: bool = False) -> list[dict]:
        """One result per enabled instrument; `new` marks sessions not reported before (dry: all, nothing written)."""
        now_cn = datetime.now(data.CN)
        today = now_cn.date().isoformat()
        trading = None  # unknown unless checked: a failed calendar lookup never marks anything stale
        if refresh:
            self.update_vehicle_prices(force=True)
            if {"cn", "sge"} & set(markets):
                try:
                    trading = data.is_cn_trading_day(today)
                except Exception as exc:
                    log.warning("trading-day check failed: %s", exc)
        results = []
        for inst in self.store.instruments(enabled_only=True):
            if inst["market"] not in markets:
                continue
            if refresh:
                try:
                    self.refresh(inst)
                    if trading and not dry:
                        self._append_live_close(inst, today)
                except Exception as exc:
                    results.append({"instrument": inst, "error": str(exc)})
                    continue
            v = self.view(self.store.instrument(inst["symbol"]), with_backtest=False)
            if not v["ready"]:
                continue
            s = v["signal"]
            if trading and not dry and inst["market"] in ("cn", "sge") and s["date"] < today:
                results.append({**v, "stale": True, "retry": now_cn.hour < 16})
                continue
            new = True if dry else self.store.add_event(inst["symbol"], "signal", s["date"], s["action"], s)
            results.append({**v, "new": new})
        return results

    def _append_live_close(self, inst: dict, today: str) -> None:
        """Sina gold history can lag the 15:30 close; complete today from the live quote."""
        if inst["provider"] != "sina_gold":
            return
        bars = self.store.bars(inst["symbol"])
        if bars and bars[-1]["date"] >= today:
            return
        q = data.quotes([data.sina_code(inst["provider"], inst["code"])])
        q = next(iter(q.values()), None)
        if q and q["price"] > 0:
            bars.append({"date": today, "open": q["open"] or q["price"], "high": q["high"],
                         "low": q["low"], "close": q["price"], "volume": 0, "provisional": 1})
            self.store.replace_bars(inst["symbol"], bars)

    # pre-close alerts
    def check_alerts(self, now: datetime | None = None) -> list[dict]:
        """In the last minutes before the close: is the live price already beyond tomorrow's trigger?"""
        now = now or datetime.now(UTC)
        due = []
        for inst in self.store.instruments(enabled_only=True):
            session = data.closing_session(inst["market"], now)
            if session and inst["advice"]:
                due.append((inst, session))
        if not due or not data.is_cn_trading_day(due[0][1]):
            return []
        quotes = data.quotes([data.sina_code(i["provider"], i["code"]) for i, _ in due])
        alerts = []
        for inst, session in due:
            q = quotes.get(data.sina_code(inst["provider"], inst["code"]))
            _, dates, _, c = self._arrays(inst["symbol"], upto=session)
            p = params_of(inst)
            if not q or q["price"] <= 0 or len(c) < p.window + 3:
                continue
            if not q.get("prev_close") or abs(c[-1] / q["prev_close"] - 1) > 0.003:
                continue  # stored last close is not the market's previous close: the trigger would be stale
            snap = engine.snapshot(c, p, start_index(dates, inst["start_date"]))
            price = q["price"]
            # Known holdings: watch only the line on your side (holders: sell line, flat: buy line).
            led = portfolio.ledger(self.store.trades(inst["symbol"]))
            tracked = led["changed"] is not None
            held = led["qty"] > 0
            buy_t = (snap["buy_line_price"] if not held else None) if tracked else snap["buy_trigger"]
            sell_t = (snap["sell_line_price"] if held else None) if tracked else snap["sell_trigger"]
            for side, trigger in (("BUY", buy_t), ("SELL", sell_t)):
                if trigger and (price >= trigger if side == "BUY" else price <= trigger):
                    detail = {"price": price, "trigger": trigger, "prev_close": float(c[-1]),
                              "slope_if_close": engine.projected_slope(c, p, price),
                              "threshold": p.buy if side == "BUY" else p.sell,
                              "held_qty": led["qty"] if tracked else None}
                    if self.store.add_event(inst["symbol"], "close_alert", session, side, detail):
                        alerts.append({"instrument": inst, "side": side, **detail})
        return alerts

    def set_params(self, symbol: str, params: dict) -> None:
        p = Params(int(params["window"]), int(params["ema"]), float(params["buy"]), float(params["sell"]))
        if not (2 <= p.window <= 500 and 1 <= p.ema <= 100 and p.buy > p.sell):
            raise ValueError("invalid parameters")
        old = params_of(self.store.instrument(symbol)).as_dict()
        if old == p.as_dict():
            return
        origin = "seed" if p.as_dict() == DEFAULT_RULE else "manual"
        self.store.update_instrument(symbol, **p.as_dict(), params_origin=origin)
        self.store.add_event(symbol, "params", datetime.now(UTC).isoformat(timespec="seconds"),
                             "UPDATE", {"from": old, "to": p.as_dict(), "origin": origin})


def from_env() -> Service:
    return Service(Store(os.environ.get("QUANT_DB", "/data/quant.db")))
