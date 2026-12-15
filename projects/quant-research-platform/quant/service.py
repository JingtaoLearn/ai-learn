"""Orchestration: refresh data, per-instrument training, views, daily signals, pre-close alerts."""
from __future__ import annotations

import json
import logging
import math
import os
import threading
import time
from datetime import UTC, date, datetime, timedelta

import numpy as np

from . import backtest, compare, data, engine, evaluate, operators, portfolio, train
from .operators import WARMUP, Rule
from .store import DEFAULT_RULE, Store

log = logging.getLogger("quant")
FAR = 0.10  # a line further than this from the close is not a next-day price: show how far the slope is instead
RECENT = "2010-01-04"  # report cards also show the timing value without the 2008 crash
ACTION_CN = {"BUY": "买入", "SELL": "卖出", "HOLD": "持有", "WAIT": "观望"}


def rule_of(inst: dict) -> Rule:
    p = inst["op_params"]
    return Rule.of(inst["operator"], json.loads(p) if isinstance(p, str) else p, inst["buy"], inst["sell"])


def start_index(dates: list[str], start: str) -> int:
    return next((i for i, d in enumerate(dates) if d >= start), len(dates))


def next_half(dates: list[str]) -> str | None:
    """The half-year that starts at the next session, if the next weekday opens one (a pick is due tonight)."""
    if not dates:
        return None
    nxt = date.fromisoformat(dates[-1]) + timedelta(days=1)
    while nxt.weekday() >= 5:
        nxt += timedelta(days=1)
    h = train.half(nxt.isoformat())
    return h if h != train.half(dates[-1]) else None


class Service:
    def __init__(self, store: Store):
        self.store = store
        self._prices_at = 0.0
        self._cache: dict = {}
        self._training = threading.Lock()
        self._busy: str | None = None  # symbol being trained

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

    def _arrays(self, symbol: str, upto: str | None = None, final_only: bool = False):
        bars = [b for b in self.store.bars(symbol)
                if (upto is None or b["date"] < upto) and not (final_only and b["provisional"])]
        dates = [b["date"] for b in bars]
        o = np.array([b["open"] for b in bars], float)
        c = np.array([b["close"] for b in bars], float)
        return bars, dates, o, c

    # the live model: one rule, or the stitched walk-forward picks
    def _cached(self, key: tuple, make):
        hit = self._cache.get(key)
        if hit is None:
            if len(self._cache) > 200:  # what-if trials and old data days
                self._cache.clear()
            hit = self._cache[key] = make()
        return hit

    def _picks_path(self, symbol: str, training: dict, dates: list[str], o, c, bps: tuple, live: bool = False) -> dict:
        """Stitched positions of a training's picks, plus what each half-year did. live: as actually traded (a late
        training or 启用 takes effect from that close); otherwise the pure method, for the out-of-sample card."""
        live_from = training.get("live_from") if live else None

        def make():
            pos, spans = train.stitch(dates, c, training["picks"], live_from)
            asset = np.r_[0, c[1:] / c[:-1] - 1]
            net = backtest.daily_returns(o, c, pos, *bps)
            periods, own = [], {}
            for k, (a, rule) in enumerate(spans):
                b = spans[k + 1][0] if k + 1 < len(spans) else len(c) - 1
                d0, d1 = a + 1, b + 1  # sessions traded under this pick
                prev = spans[k - 1][1] if k else None
                if prev is not None and prev != rule and prev not in own:
                    own[prev] = operators.positions(c, prev)[1]
                # did the switch itself move the position (the old rule would have kept it)?
                forced = bool(prev is not None and prev != rule and a < len(c) and own[prev][a] != pos[a])
                if d0 < len(c):
                    held = pos[a:b].astype(float)
                    x = float(held.mean()) if len(held) else 0.0
                    periods.append({"half": training["picks"][k]["half"], "from": dates[d0], "to": dates[min(d1, len(c)) - 1],
                                    "label": rule.label(), "held_days": int(held.sum()), "days": len(held),
                                    "timing": float((net[d0:d1] - x * asset[d0:d1]).sum()), "forced": forced})
                else:
                    periods.append({"half": training["picks"][k]["half"], "from": None, "to": None, "label": rule.label(),
                                    "held_days": 0, "days": 0, "timing": None, "forced": forced, "next": True})
            return {"pos": pos, "spans": spans, "periods": periods, "start": spans[0][0] + 1}
        return self._cached((symbol, "picks", training["id"], live_from, len(c), dates[-1], float(c[-1]), bps), make)

    def model(self, inst: dict, dates: list[str], o, c) -> dict:
        """Live positions and the rule behind today's decision. Trained instruments follow their stitched picks, so the
        live signal is the last day of the out-of-sample path; seed and manual instruments follow one rule."""
        bps = (inst["buy_bps"], inst["sell_bps"])
        tr = self.store.training(inst["symbol"]) if inst["params_origin"] == "trained" else None
        if tr and tr["picks"] and len(c) > WARMUP:
            p = self._picks_path(inst["symbol"], tr, dates, o, c, bps, live=True)
            rule = p["spans"][-1][1]
            return {"rule": rule, "pos": p["pos"], "slope": operators.slope(c, rule), "start": p["start"],
                    "switch_at": p["spans"][-1][0], "rules_at": [(a, r.label()) for a, r in p["spans"]], "oos": True}
        rule = rule_of(inst)
        s, pos = operators.positions(c, rule)
        t0 = engine.first_eligible(s, WARMUP)
        return {"rule": rule, "pos": pos, "slope": s, "start": t0 + 1, "switch_at": None,
                "rules_at": [(t0, rule.label())], "oos": False}

    # views
    def view(self, inst: dict, with_backtest: bool = True) -> dict:
        bars, dates, o, c = self._arrays(inst["symbol"])
        if len(c) < 3:
            return {"instrument": inst, "ready": False}
        m = self.model(inst, dates, o, c)
        rule, pos, s = m["rule"], m["pos"], m["slope"]
        if np.isnan(s[-1]) or np.isnan(s[-2]):
            return {"instrument": inst, "ready": False}
        snap = operators.snapshot(c, rule, pos, s)
        n = len(c)
        if m["switch_at"] == n - 1 and snap["action"] in ("BUY", "SELL"):
            snap["switch"] = True  # the half-yearly pick changed the position, not a crossing
            snap[f"{snap['action'].lower()}_cross_index"] = n - 1
        snap.update(date=dates[-1], close=float(c[-1]), change=float(c[-1] / c[-2] - 1),
                    provisional=bool(bars[-1]["provisional"]), rule=rule.as_dict(), rule_label=rule.label(),
                    buy_cross=dates[snap["buy_cross_index"]] if snap["buy_cross_index"] is not None else None,
                    sell_cross=dates[snap["sell_cross_index"]] if snap["sell_cross_index"] is not None else None)
        for side, line in (("buy", rule.buy), ("sell", rule.sell)):
            far = snap[f"{side}_line_price"] and abs(snap[f"{side}_line_price"] / c[-1] - 1) > FAR
            snap[f"far_{side}"] = line if far else None
            if far:
                snap[f"{side}_line_price"] = snap[f"{side}_trigger"] = None
        out = {"instrument": inst, "ready": True, "signal": snap, "me": self.me(inst, snap, c)}
        out["me"]["since"] = compare.since_start(
            dates, o, c, pos, out["me"]["trades"], out["me"]["vehicle_ratio"],
            inst["buy_bps"], inst["sell_bps"], out["me"]["full_amount"])
        if with_backtest:
            lv = operators.level(c, rule)
            out.update(
                bars=[[b["date"], round(b["open"], 4), round(b["high"], 4), round(b["low"], 4),
                       round(b["close"], 4)] for b in bars],
                trend=[None] * n if lv is None else [None if np.isnan(v) else round(float(v), 4) for v in lv],
                slope=[None if np.isnan(v) else round(float(v), 4) for v in s],
                position=pos.astype(int).tolist(),
                start_index=m["start"],
                rules_at=m["rules_at"],
                oos=m["oos"],
                backtest=backtest.run(dates, o, c, pos, inst["buy_bps"], inst["sell_bps"], m["start"]),
                threshold=operators.threshold(c, rule, bool(pos[-1])),
            )
        return out

    def me(self, inst: dict, snap: dict, close: np.ndarray) -> dict:
        m = portfolio.me(self.store, inst, snap, self.fx(inst), self.total_capital(), bool(inst["advice"]))
        # Scale signal-instrument prices (index points) to the traded vehicle (ETF price).
        k = inst["hold_price"] / snap["close"] if inst["hold_code"] and inst["hold_price"] else 1.0
        m["vehicle_ratio"] = k
        adv = m.get("advice") or {}
        if snap.get("switch") and adv.get("side"):
            adv["switch"] = True
        # Whipsaw: the model's opposite line is within one typical daily move of today's close.
        other = {"SELL": snap["buy_line_price"], "BUY": snap["sell_line_price"]}.get(adv.get("action"))
        if other and len(close) > 21:
            sigma = float(np.std(np.diff(np.log(close[-21:]))))
            if abs(math.log(other / snap["close"])) <= sigma:
                adv["whipsaw"] = {"price": other, "dist": other / snap["close"] - 1}
        return m

    def _card(self, dates, o, c, pos, start: int, bps: tuple) -> dict:
        args = (dates, o, c, pos, *bps, start)
        since = start_index(dates, RECENT)
        return {"timing": evaluate.timing(*args), "declines": evaluate.declines(*args),
                "recent": evaluate.timing(*args[:-1], since) if since > start + 252 else None}

    def evaluation(self, inst: dict) -> dict | None:
        """Report card of the live model: out of sample for trained instruments, in sample for a single rule.
        Heavy (100 shifted paths), so cached per data day, model and costs; never used by jobs."""
        _, dates, o, c = self._arrays(inst["symbol"])
        if len(c) <= WARMUP + 2:
            return None
        m = self.model(inst, dates, o, c)
        bps = (inst["buy_bps"], inst["sell_bps"])
        tr = self.store.training(inst["symbol"])
        key = (inst["symbol"], "card", inst["params_origin"], tr and tr["id"], m["rule"], len(c), dates[-1], float(c[-1]), bps)
        card = self._cached(key, lambda: self._card(dates, o, c, m["pos"], m["start"], bps))
        return {**card, "oos": m["oos"], "origin": inst["params_origin"], "rule": m["rule"].as_dict(),
                "default_rule": m["rule"].as_dict() == DEFAULT_RULE}

    def training_view(self, inst: dict) -> dict:
        """The latest walk-forward run with its out-of-sample card, whether or not it is switched on."""
        tr = self.store.training(inst["symbol"])
        out = {"status": "trained" if inst["params_origin"] == "trained" else "pending" if tr else "none",
               "origin": inst["params_origin"], "method": train.METHOD, "running": self._busy == inst["symbol"]}
        if not tr or not tr["picks"]:
            return out
        _, dates, o, c = self._arrays(inst["symbol"])
        bps = (inst["buy_bps"], inst["sell_bps"])
        p = self._picks_path(inst["symbol"], tr, dates, o, c, bps)
        card = self._cached((inst["symbol"], "tcard", tr["id"], len(c), dates[-1], float(c[-1]), bps),
                            lambda: self._card(dates, o, c, p["pos"], p["start"], bps))
        latest = p["spans"][-1][1]
        live = self.model(inst, dates, o, c)
        return {**out, "id": tr["id"], "created_at": tr["created_at"], "data_end": tr["data_end"],
                "periods": p["periods"], "card": card, "latest": latest.as_dict(), "latest_label": latest.label(),
                "position_now": int(live["pos"][-1]), "position_trained": int(p["pos"][-1])}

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
                v["spark_dates"] = dates[-120:]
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
            _, dates, o, c = self._arrays(inst["symbol"], upto=session)
            if not q or q["price"] <= 0 or len(c) < 3:
                continue
            if not q.get("prev_close") or abs(c[-1] / q["prev_close"] - 1) > 0.003:
                continue  # stored last close is not the market's previous close: the trigger would be stale
            m = self.model(inst, dates, o, c)
            rule, s = m["rule"], m["slope"]
            if np.isnan(s[-1]) or np.isnan(s[-2]):
                continue
            snap = operators.snapshot(c, rule, m["pos"], s)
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
                              "slope_if_close": float(operators.slope(np.append(c, price), rule)[-1]),
                              "threshold": rule.buy if side == "BUY" else rule.sell,
                              "held_qty": led["qty"] if tracked else None}
                    if self.store.add_event(inst["symbol"], "close_alert", session, side, detail):
                        alerts.append({"instrument": inst, "side": side, **detail})
        return alerts

    # rules: the owner's hand-picked rule locks the instrument; switching training on follows the picks
    def _set_rule(self, inst: dict, rule: Rule, origin: str) -> bool:
        old = rule_of(inst)
        if old == rule and inst["params_origin"] == origin:
            return False
        self.store.update_instrument(inst["symbol"], operator=rule.op, op_params=json.dumps(rule.p),
                                     buy=rule.buy, sell=rule.sell, params_origin=origin)
        self.store.add_event(inst["symbol"], "params", datetime.now(UTC).isoformat(timespec="seconds"), "UPDATE",
                             {"from": old.label(), "to": rule.label(), "origin": origin})
        return True

    def set_params(self, symbol: str, op: str, params: dict, buy: float, sell: float) -> None:
        self._set_rule(self.store.instrument(symbol), Rule.of(op, params, buy, sell), "manual")

    def _told(self, inst: dict) -> tuple[int, str] | None:
        """The model position and action the owner was last told for this instrument."""
        v = self.view(inst, with_backtest=False)
        return (v["signal"]["position"], v["signal"]["action"]) if v.get("ready") else None

    @staticmethod
    def _flip_note(told: tuple[int, str] | None, now: int | None) -> str:
        if told is None or now is None:
            return ""
        pos, action = told
        if now == pos:
            return f"模型仓位不变（{'持有' if pos else '空仓'}）"
        if action in ("BUY", "SELL"):  # today's close already said the opposite: that instruction no longer stands
            return f"取消今天的{'买入' if action == 'BUY' else '卖出'}：模型改为{'持有' if now else '空仓'}"
        return f"模型转为{'持有' if now else '空仓'}，下一交易日开盘{'买入' if now else '卖出'}"

    def use_training(self, symbol: str) -> str:
        """Switch an instrument onto its walk-forward picks (or back from a manual lock); effective from today's close."""
        inst = self.store.instrument(symbol)
        tr = self.store.training(symbol)
        if not tr or not tr["picks"]:
            raise ValueError("no training yet")
        told = self._told(inst)
        _, dates, _, c = self._arrays(symbol)
        self.store.set_live_from(tr["id"], dates[-1])
        _, spans = train.stitch(dates, c, tr["picks"], dates[-1])
        self._set_rule(inst, spans[-1][1], "trained")
        now = self._told(self.store.instrument(symbol))
        return self._flip_note(told, now and now[0])

    # half-yearly training
    def train(self, inst: dict) -> dict | None:
        """Re-run the walk-forward on all final bars; for a trained instrument a changed pick becomes live."""
        sym = inst["symbol"]
        self._busy = sym
        try:
            _, dates, o, c = self._arrays(sym, final_only=True)
            picks = train.walk_forward(dates, o, c, inst["buy_bps"], inst["sell_bps"], next_half=next_half(dates))
        finally:
            self._busy = None
        if not picks:
            return None
        inst = self.store.instrument(sym)  # the owner may have locked a manual rule while this ran
        told = self._told(inst) if inst["params_origin"] == "trained" else None
        method = {**train.METHOD, "buy_bps": inst["buy_bps"], "sell_bps": inst["sell_bps"]}
        self.store.add_training(sym, dates[-1], method, picks)
        latest = Rule.of(picks[-1]["operator"], picks[-1]["op_params"], picks[-1]["buy"], picks[-1]["sell"])
        if inst["params_origin"] != "trained":
            return {"instrument": inst, "pending": True, "label": latest.label()}
        before = rule_of(inst)
        changed = self._set_rule(inst, latest, "trained")
        now = self._told(self.store.instrument(sym))
        note = self._flip_note(told, now and now[0])
        if not changed and (told is None or now is None or now[0] == told[0]):
            return None
        return {"instrument": inst, "from": before.label(), "to": latest.label(), "note": note}

    def due(self, inst: dict) -> bool:
        _, dates, _, c = self._arrays(inst["symbol"], final_only=True)
        if len(c) < WARMUP + train.MIN_BARS:
            return False
        if not train.pick_starts(dates, next_half(dates)):
            return False  # enough bars, but no half-year has started since: nothing to pick yet
        tr = self.store.training(inst["symbol"])
        if not tr or not tr["picks"]:
            return True
        need = next_half(dates) or train.half(dates[-1])
        return tr["picks"][-1]["half"] < need or (tr["method"].get("buy_bps"), tr["method"].get("sell_bps")) != (
            inst["buy_bps"], inst["sell_bps"])

    def train_due(self, markets: list[str] | None = None, budget: float = 240) -> dict:
        """Train every instrument whose half-year pick is due, within a time budget; one run at a time."""
        if not self._training.acquire(blocking=False):
            return {"busy": True, "changes": [], "left": 0}
        try:
            t0, changes, left = time.time(), [], 0
            for inst in self.store.instruments(enabled_only=True):
                if markets and inst["market"] not in markets or not self.due(inst):
                    continue
                if time.time() - t0 > budget:
                    left += 1
                    continue
                try:
                    ch = self.train(inst)
                except Exception as exc:
                    log.exception("training %s failed", inst["symbol"])
                    ch = {"instrument": inst, "error": str(exc)[:200]}
                if ch:
                    changes.append(ch)
            return {"busy": False, "changes": changes, "left": left}
        finally:
            self._training.release()

    def train_now(self, symbol: str) -> bool:
        """Replay the same half-year schedule for one instrument in the background (the detail page polls)."""
        if not self._training.acquire(blocking=False):
            return False

        def run():
            try:
                self.train(self.store.instrument(symbol))
            except Exception:
                log.exception("training %s failed", symbol)
            finally:
                self._training.release()
        threading.Thread(target=run, daemon=True).start()
        return True


def from_env() -> Service:
    return Service(Store(os.environ.get("QUANT_DB", "/data/quant.db")))
