"""Orchestration: refresh data, views, verdict gating, daily signals, pre-close alerts, optimization."""
from __future__ import annotations

import itertools
import logging
import math
import os
import threading
import time
from datetime import UTC, datetime

import httpx
import numpy as np

from . import backtest, compare, data, engine, optimize, portfolio
from .engine import Params
from .store import Store

log = logging.getLogger("quant")
ACTION_CN = {"BUY": "买入", "SELL": "卖出", "HOLD": "持有", "WAIT": "观望"}


def params_of(inst: dict) -> Params:
    return Params(int(inst["window"]), int(inst["ema"]), float(inst["buy"]), float(inst["sell"]))


def config_of(inst: dict) -> dict:
    """Everything an out-of-sample verdict depends on: parameters, sample start, costs."""
    return {**params_of(inst).as_dict(), "start_date": inst["start_date"],
            "buy_bps": float(inst["buy_bps"]), "sell_bps": float(inst["sell_bps"])}


def start_index(dates: list[str], start: str) -> int:
    return next((i for i, d in enumerate(dates) if d >= start), len(dates))


class Service:
    def __init__(self, store: Store, worker_url: str | None = None, worker_token: str | None = None):
        self.store = store
        self.worker_url = worker_url
        self.worker_token = worker_token
        self._prices_at = 0.0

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
        gate = self.gate(inst)
        out = {"instrument": inst, "ready": True, "signal": snap, "gate": gate, "me": self.me(inst, snap, c, gate)}
        _, model_pos = engine.single_positions(c, p, si)
        out["score"] = self.score(inst, o, c, model_pos, si, out["me"])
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

    def me(self, inst: dict, snap: dict, close: np.ndarray, gate: dict) -> dict:
        m = portfolio.me(self.store, inst, snap, self.fx(inst), self.total_capital(), gate["active"])
        # Scale signal-instrument prices (index points) to the traded vehicle (ETF price).
        k = inst["hold_price"] / snap["close"] if inst["hold_code"] and inst["hold_price"] else 1.0
        m["vehicle_ratio"] = k
        adv = m.get("advice") or {}
        adv["manual"] = gate["active"] and not gate["auto_active"]  # advising only because the user switched it on
        # Whipsaw: the model's opposite line is within one typical daily move of today's close.
        other = {"SELL": snap["buy_line_price"], "BUY": snap["sell_line_price"]}.get(adv.get("action"))
        if other and len(close) > 21:
            sigma = float(np.std(np.diff(np.log(close[-21:]))))
            if abs(math.log(other / snap["close"])) <= sigma:
                adv["whipsaw"] = {"price": other, "dist": other / snap["close"] - 1}
        return m

    # out-of-sample evidence for the live parameters
    def gate(self, inst: dict) -> dict:
        """Out-of-sample verdict for the live configuration. Advice switches only when two runs on different data
        in a row agree (the first run decides alone); a single dissent keeps the current state."""
        live = config_of(inst)
        same = lambda c: c and c.get("start_date") == live["start_date"] and all(
            abs(float(c[k]) - float(live[k])) < 1e-9 for k in live if k != "start_date")
        runs = self.store.verdict_runs(inst["symbol"], 12)  # about a year of monthly runs
        match = [r for r in runs if same(r["current_params"])]
        seen, use = set(), []
        for r in match or runs:  # newest first; a rerun on the same data is not a new confirmation
            if r["data_end"] not in seen:
                seen.add(r["data_end"])
                use.append(r)
        key = "current" if inst["params_origin"] == "seed" else "procedure"
        helps = [r["verdict"][key]["verdict"] in ("EDGE", "SAFER") for r in reversed(use)]  # oldest first
        state = bool(helps) and helps[0]
        for a, b in itertools.pairwise(helps):
            if a == b:
                state = b
        advice = inst.get("advice")
        return {"verdict": use[0]["verdict"][key] if use else None, "basis": key, "runs": len(helps),
                "stale": bool(runs) and not match, "pending": bool(helps) and helps[-1] != state,
                "auto_active": state, "active": advice == "on" or (advice is None and state), "advice": advice}

    def score(self, inst: dict, o, c, pos, si: int, me: dict) -> dict:
        """Strategy report card: last year and whole backtest vs buy & hold (the verdict lives in gate())."""
        r = backtest.daily_returns(o[si:], c[si:], pos[si:], inst["buy_bps"], inst["sell_bps"])
        bh = np.zeros(len(r))
        bh[1:] = c[si + 1:] / c[si:-1] - 1
        y = slice(max(len(r) - 252, 0), None)
        out = {"y1": {"strategy": float(np.prod(1 + r[y]) - 1), "hold": float(np.prod(1 + bh[y]) - 1),
                      "strategy_mdd": backtest._mdd(r[y]), "hold_mdd": backtest._mdd(bh[y])},
               "all": {"strategy": backtest.metrics(r), "hold": backtest.metrics(bh), "since": inst["start_date"]}}
        if me.get("full_amount"):  # the same percentages in your money
            out["y1"]["strategy_amount"] = out["y1"]["strategy"] * me["full_amount"]
            out["y1"]["hold_amount"] = out["y1"]["hold"] * me["full_amount"]
        return out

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
            gate = self.gate(inst) if session else None
            if gate and gate["active"]:
                due.append((inst, session, gate))
        if not due or not data.is_cn_trading_day(due[0][1]):
            return []
        quotes = data.quotes([data.sina_code(i["provider"], i["code"]) for i, _, _ in due])
        alerts = []
        for inst, session, gate in due:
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
                        alerts.append({"instrument": inst, "side": side, "manual": not gate["auto_active"], **detail})
        return alerts

    # optimization (training VM first, local fallback)
    def start_optimization(self, symbol: str) -> int:
        run_id = self.store.create_optimization(symbol, "sharpe")
        threading.Thread(target=self._optimize, args=(run_id, symbol), daemon=True).start()
        return run_id

    def _optimize(self, run_id: int, symbol: str, worker_timeout: float = 120) -> None:
        inst = self.store.instrument(symbol)
        _, dates, o, c = self._arrays(symbol)
        job = {"dates": dates, "open_": o.tolist(), "close": c.tolist(),
               "start_index": start_index(dates, inst["start_date"]),
               "buy_bps": inst["buy_bps"], "sell_bps": inst["sell_bps"],
               "objective": "sharpe", "current": params_of(inst).as_dict()}
        config = config_of(inst)
        runner = "local"
        try:
            if self.worker_url:
                try:
                    self.store.set_optimization_status(run_id, "running", "feng")
                    r = httpx.post(f"{self.worker_url}/optimize", json=job, timeout=worker_timeout,
                                   headers={"Authorization": f"Bearer {self.worker_token}"})
                    r.raise_for_status()
                    self.store.finish_optimization(run_id, "feng", self._with_verdict(r.json(), dates, config), None)
                    return
                except httpx.HTTPError as exc:
                    log.warning("training worker unavailable, running locally: %s", exc)
            self.store.set_optimization_status(run_id, "running", runner)
            self.store.finish_optimization(run_id, runner, self._with_verdict(optimize.run(**job), dates, config), None)
        except Exception as exc:
            log.exception("optimization %s failed", run_id)
            self.store.finish_optimization(run_id, runner, None, str(exc)[:500])

    @staticmethod
    def _with_verdict(result: dict, dates: list[str], config: dict) -> dict:
        wf = result["walk_forward"]
        return {**result, "current_params": config, "data_end": dates[-1],
                "verdict": {"current": optimize.verdict(wf, "current"), "procedure": optimize.verdict(wf, "strategy")}}

    def revalidate(self) -> list[dict]:
        """Fresh walk-forward for every enabled instrument; returns those whose advice switched on/off or failed."""
        self.refresh_all()
        changes = []
        for inst in self.store.instruments(enabled_only=True):
            before = self.gate(inst)
            run_id = self.store.create_optimization(inst["symbol"], "sharpe")
            self._optimize(run_id, inst["symbol"], worker_timeout=60)  # 5 instruments must fit the cron timeout
            run = self.store.q("SELECT status, error FROM optimizations WHERE id=?", (run_id,))[0]
            after = self.gate(inst)
            if run["status"] != "done":
                changes.append({"instrument": inst, "error": run["error"]})
            elif after["auto_active"] != before["auto_active"]:
                changes.append({"instrument": inst, "auto_active": after["auto_active"], "active": after["active"],
                                "verdict": after["verdict"], "runs": after["runs"]})
        return changes

    def apply_params(self, symbol: str, params: dict) -> None:
        p = Params(int(params["window"]), int(params["ema"]), float(params["buy"]), float(params["sell"]))
        if not (2 <= p.window <= 500 and 1 <= p.ema <= 100 and p.buy > p.sell):
            raise ValueError("invalid parameters")
        old = params_of(self.store.instrument(symbol)).as_dict()
        if old == p.as_dict():
            return
        runs = self.store.verdict_runs(symbol, 1)
        origin = "fitted" if runs and runs[0]["recommended"] == p.as_dict() else "manual"
        self.store.update_instrument(symbol, **p.as_dict(), params_origin=origin)
        self.store.add_event(symbol, "params", datetime.now(UTC).isoformat(timespec="seconds"),
                             "UPDATE", {"from": old, "to": p.as_dict(), "origin": origin})
        self.start_optimization(symbol)  # evidence for the new parameters


def from_env() -> Service:
    store = Store(os.environ.get("QUANT_DB", "/data/quant.db"))
    return Service(store, os.environ.get("QUANT_WORKER_URL") or None,
                   os.environ.get("QUANT_WORKER_TOKEN") or None)
