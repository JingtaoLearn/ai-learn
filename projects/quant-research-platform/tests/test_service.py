import importlib
import sqlite3
from datetime import UTC, date, datetime, timedelta

import pytest

from quant import data, engine, messages, optimize
from quant.service import Service, config_of, params_of, start_index
from quant.store import Store

from .test_engine import synthetic


def setup(tmp_path, monkeypatch, advice="on"):
    store = Store(tmp_path / "q.db")
    dates, open_, close = synthetic(600)
    bars = [{"date": d, "open": o, "high": max(o, c), "low": min(o, c), "close": c}
            for d, o, c in zip(dates, open_, close)]
    for inst in store.instruments():
        store.replace_bars(inst["symbol"], bars)
        store.update_instrument(inst["symbol"], start_date=dates[100], advice=advice)
    monkeypatch.setattr(data, "history", lambda provider, code: bars)
    return Service(store), dates, close


def verdict_run(store, symbol, current, procedure="NONE", data_end="2026-11-30", objective="sharpe", recommended=None):
    """A finished optimization on the instrument's live configuration, carrying only what gate() reads."""
    v = lambda x: {"verdict": x, "s": {}, "bh": {}, "from": "2020-01-01"}
    inst = store.instrument(symbol)
    run = store.create_optimization(symbol, objective)
    store.finish_optimization(run, "local", {
        "current_params": config_of(inst), "data_end": data_end,
        "recommended": recommended or params_of(inst).as_dict(),
        "verdict": {"current": v(current), "procedure": v(procedure)}}, None)


def test_daily_reports_each_session_once(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch)
    first = messages.daily(svc.daily(["cn"], refresh=False))
    assert "趋势信号" in first and "交通银行" in first and "微软" not in first
    assert messages.daily(svc.daily(["cn"], refresh=False)) == ""
    # dry: the latest session again, and nothing written
    assert "交通银行" in messages.daily(svc.daily(["cn"], refresh=False, dry=True))
    assert messages.daily(svc.daily(["cn"], refresh=False)) == ""


def test_notice_comes_first_even_without_a_new_session(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch)
    svc.daily(["cn"], refresh=False)
    text = messages.daily(svc.daily(["cn"], refresh=False), "🔧 更正")
    assert "🔧 更正" in text


def test_verdict_needs_the_aggregate_and_a_majority_of_folds():
    m = lambda cagr, sh, mdd: {"cagr": cagr, "sharpe": sh, "max_drawdown": mdd}
    fold = lambda s, b: {"strategy": s, "current": s, "buy_hold": b}
    bh = m(0.10, 0.6, -0.40)
    wf = lambda s, folds: {"strategy": s, "current": s, "buy_hold": bh, "folds": folds, "dates": ["2019-01-02"]}
    good, bad = fold(m(0.1, 1.0, -0.1), m(0.1, 0.5, -0.3)), fold(m(0.0, 0.1, -0.4), m(0.1, 0.5, -0.3))
    assert optimize.verdict(wf(m(0.12, 0.8, -0.20), [good] * 3 + [bad] * 2), "strategy")["verdict"] == "EDGE"
    safe = fold(m(0.05, 0.3, -0.1), m(0.1, 0.5, -0.3))      # lower Sharpe, shallower drawdown
    assert optimize.verdict(wf(m(0.12, 0.8, -0.20), [safe] * 3 + [bad] * 2), "strategy")["verdict"] == "SAFER"
    assert optimize.verdict(wf(m(0.12, 0.8, -0.20), [good] * 2 + [bad] * 3), "strategy")["verdict"] == "NONE"
    assert optimize.verdict(wf(m(0.07, 0.5, -0.20), [good] * 3 + [bad] * 2), "current")["verdict"] == "SAFER"
    assert optimize.verdict(wf(m(0.03, 0.2, -0.38), [good] * 5), "strategy")["verdict"] == "NONE"


def test_gate_flips_only_when_two_runs_on_new_data_agree(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch, advice=None)
    sym = "MSFT"
    inst = lambda: svc.store.instrument(sym)
    assert not svc.gate(inst())["active"]                                   # no evidence yet
    verdict_run(svc.store, sym, "SAFER", data_end="2026-09-30")
    g = svc.gate(inst())
    assert g["active"] and g["basis"] == "current" and g["runs"] == 1        # first run decides alone
    verdict_run(svc.store, sym, "NONE", data_end="2026-10-30")
    assert svc.gate(inst())["active"] and svc.gate(inst())["pending"]       # one dissent changes nothing
    verdict_run(svc.store, sym, "SAFER", data_end="2026-11-30")
    assert svc.gate(inst())["active"] and not svc.gate(inst())["pending"]   # S, N, S: still on
    verdict_run(svc.store, sym, "NONE", data_end="2026-12-30")
    verdict_run(svc.store, sym, "NONE", data_end="2026-12-30")              # rerun on the same data
    assert svc.gate(inst())["active"]                                       # ...is not a second confirmation
    verdict_run(svc.store, sym, "NONE", data_end="2027-01-30")
    assert not svc.gate(inst())["active"]                                   # two in a row on new data: off
    verdict_run(svc.store, sym, "EDGE", data_end="2027-02-28", objective="calmar")
    verdict_run(svc.store, sym, "EDGE", data_end="2027-03-30", objective="calmar")
    assert not svc.gate(inst())["active"]                                   # other objectives never count


def test_gate_judges_hand_picked_params_by_the_procedure_and_shows_overrides(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch, advice=None)
    sym = "MSFT"
    inst = lambda: svc.store.instrument(sym)
    svc.store.update_instrument(sym, params_origin="manual")
    verdict_run(svc.store, sym, "EDGE", procedure="NONE")
    assert svc.gate(inst())["basis"] == "procedure" and not svc.gate(inst())["active"]
    svc.store.update_instrument(sym, advice="on")
    g = svc.gate(inst())
    assert g["active"] and not g["auto_active"]                             # override, shown as unvalidated
    svc.store.update_instrument(sym, sell_bps=50)
    assert svc.gate(inst())["stale"]                                        # costs are part of the evidence


def test_saving_unchanged_parameters_changes_nothing(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch)
    started = []
    monkeypatch.setattr(svc, "start_optimization", lambda symbol: started.append(symbol))
    svc.apply_params("601328", params_of(svc.store.instrument("601328")).as_dict())
    assert svc.store.instrument("601328")["params_origin"] == "seed" and not started
    assert not [e for e in svc.store.events("601328") if e["kind"] == "params"]
    svc.apply_params("601328", {"window": 30, "ema": 5, "buy": 0.2, "sell": -0.2})
    assert svc.store.instrument("601328")["params_origin"] == "manual" and started == ["601328"]


def test_reference_only_instruments_get_no_todo_and_no_alert(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch, advice="off")
    monkeypatch.setattr(svc, "update_vehicle_prices", lambda force=False: None)
    sig = svc.view(svc.store.instrument("601328"), with_backtest=False)["signal"]
    against = "SELL" if not sig["position"] else "BUY"
    svc.declare_state("601328", 1000 if against == "SELL" else 0, 10.0, 100, sig["date"])
    me = svc.view(svc.store.instrument("601328"), with_backtest=False)["me"]
    assert me["advice"]["basis"] == "info" and me["advice"]["action"] in ("HOLD", "WAIT")
    text = messages.daily(svc.daily(["cn"], refresh=False))
    assert "【仅参考" in text and "【要处理】" not in text
    assert "买入" not in text.split("【仅参考")[1] and "卖出" not in text.split("【仅参考")[1]
    monkeypatch.setattr(data, "closing_session", lambda m, now=None: "2099-01-01")
    monkeypatch.setattr(data, "is_cn_trading_day", lambda d: True)
    monkeypatch.setattr(data, "quotes", lambda codes: pytest.fail("quotes fetched for inactive instruments"))
    assert svc.check_alerts(datetime.now(UTC)) == []


def test_pre_close_alert_fires_once_when_price_is_beyond_trigger(tmp_path, monkeypatch):
    svc, dates, close = setup(tmp_path, monkeypatch, advice="off")
    svc.store.update_instrument("AU9999", advice="on")
    inst = svc.store.instrument("AU9999")
    snap = engine.snapshot(close, params_of(inst), start_index(dates, inst["start_date"]))
    side, trigger = ("BUY", snap["buy_trigger"]) if snap["buy_trigger"] else ("SELL", snap["sell_trigger"])
    price = trigger * (1.01 if side == "BUY" else 0.99)
    quote = {"price": price, "prev_close": float(close[-1])}
    monkeypatch.setattr(data, "quotes", lambda codes: {c: quote for c in codes})
    monkeypatch.setattr(data, "is_cn_trading_day", lambda d: True)
    session = (date.fromisoformat(dates[-1]) + timedelta(days=1)).isoformat()  # the day after the last close
    monkeypatch.setattr(data, "closing_session", lambda m, now=None: session if m == "sge" else None)
    alerts = svc.check_alerts(datetime.now(UTC))
    assert [(a["instrument"]["symbol"], a["side"]) for a in alerts] == [("AU9999", side)]
    text = messages.alerts(alerts)
    assert "临近收盘" in text and "手动开启·未经验证" in text and "下一交易时段开盘" in text
    assert svc.check_alerts(datetime.now(UTC)) == []
    quote["prev_close"] = float(close[-2])                       # our last close is not the market's previous close
    svc.store.q("DELETE FROM events WHERE kind='close_alert'")
    assert svc.check_alerts(datetime.now(UTC)) == []


def test_closing_window_is_the_last_twenty_minutes():
    at = lambda h, m: datetime(2026, 12, 1, h, m, tzinfo=UTC)
    assert data.closing_session("cn", at(6, 45)) == "2026-12-01"      # 14:45 Beijing
    assert data.closing_session("cn", at(6, 30)) is None              # 14:30
    assert data.closing_session("sge", at(7, 20)) == "2026-12-01"     # 15:20
    assert data.closing_session("us", at(20, 50)) is None             # no US alerts


def test_history_drops_copied_bars(monkeypatch):
    bar = lambda d, c: {"date": d, "open": c, "high": c + 1, "low": c - 1, "close": c, "volume": 0}
    raw = [bar(f"2026-01-{k:02d}", 100 + k) for k in range(1, 70)]
    raw.insert(10, {**raw[9], "date": "2026-01-10b"})  # holiday copy of the previous day
    monkeypatch.setattr(data, "_sina_gold", lambda code: raw)
    out = data.history("sina_gold", "AU9999")
    assert len(out) == 69 and "2026-01-10b" not in [b["date"] for b in out]


def test_missing_close_is_reported_not_silently_dropped(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch)
    monkeypatch.setattr(svc, "update_vehicle_prices", lambda force=False: None)
    monkeypatch.setattr(data, "is_cn_trading_day", lambda d: True)  # today traded, but bars end in the past
    results = svc.daily(["cn"])
    assert all(r.get("stale") for r in results)
    assert "今日收盘数据" in messages.daily(results)
    assert svc.store.events() == []  # nothing marked reported: the 16:42 run tries again


def test_advice_follows_real_holdings_and_respects_didnt_do_it(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch)
    monkeypatch.setattr(svc, "update_vehicle_prices", lambda force=False: None)
    sym = "601328"
    view = lambda: svc.view(svc.store.instrument(sym), with_backtest=False)
    sig = view()["signal"]
    assert view()["me"]["advice"]["basis"] == "model"           # nothing declared yet

    # Declare the opposite of the model: holding while it is flat (or flat while it is long).
    against = "SELL" if not sig["position"] else "BUY"
    svc.declare_state(sym, 1000 if against == "SELL" else 0, 10.0, 100 if against == "SELL" else None, sig["date"])
    adv = view()["me"]["advice"]
    assert adv["basis"] == "you" and adv["action"] == against
    if against == "SELL":
        assert adv["qty"] == 1000

    # "Didn't do it": the advice turns into HOLD/WAIT and stays quiet.
    svc.store.answer(sym, sig["date"], against, "SKIPPED")
    adv = view()["me"]["advice"]
    assert adv["dismissed"] and adv["action"] == ("HOLD" if against == "SELL" else "WAIT")

    # A trade changes the state, so the old answer stops applying.
    if against == "SELL":
        svc.store.add_trade(sym, sig["date"], "SELL", 11.0, None, None, None)
        assert view()["me"]["advice"]["action"] == "WAIT"
    else:
        svc.store.add_trade(sym, sig["date"], "BUY", 11.0, 100, None, None)
        assert view()["me"]["advice"]["action"] == "HOLD"


def test_partial_trades_average_cost_and_position_size(tmp_path, monkeypatch):
    svc, _, close = setup(tmp_path, monkeypatch)
    sym = "601328"
    svc.store.add_trade(sym, "2020-04-01", "BUY", 10.0, 1000, None, None)
    svc.store.add_trade(sym, "2020-05-01", "BUY", 13.0, 500, None, None)
    svc.store.add_trade(sym, "2020-06-01", "SELL", 12.0, 600, None, None)
    price = float(close[-1])
    full = 2000 * price  # a full position is worth 2,000 shares at today's price
    svc.store.update_instrument(sym, full_mode="amount", full_value=full)
    me = svc.view(svc.store.instrument(sym), with_backtest=False)["me"]
    assert me["qty"] == 900 and abs(me["avg_cost"] - 11.0) < 1e-9          # (10000 + 6500) / 1500
    assert abs(me["realized"][0]["pnl"] - 600 * (12 - 11)) < 1e-9
    assert abs(me["ratio"] - 0.45) < 1e-9
    adv = me["advice"]
    if me["target"] == 1:
        assert adv["action"] == "BUY" and adv["topup"] and adv["qty"] == 1100  # 100-share lots
    else:
        assert adv["action"] == "SELL" and adv["qty"] == 900

    svc.store.update_instrument(sym, full_mode="qty", full_value=1800)
    assert abs(svc.view(svc.store.instrument(sym), with_backtest=False)["me"]["ratio"] - 0.5) < 1e-9
    svc.store.set_setting("total_capital", str(full * 4))
    svc.store.update_instrument(sym, full_mode="weight", full_value=25)
    assert abs(svc.view(svc.store.instrument(sym), with_backtest=False)["me"]["ratio"] - 0.45) < 1e-9


def test_daily_message_is_written_from_the_users_position(tmp_path, monkeypatch):
    svc, _, close = setup(tmp_path, monkeypatch)
    svc.store.add_trade("601328", "2020-04-02", "BUY", 10.0, 1000, None, None)
    svc.store.update_instrument("601328", full_mode="qty", full_value=1000)
    text = messages.daily(svc.daily(["cn"], refresh=False))
    held = text.split("【持仓】")[1]
    assert "交通银行" in held and "1,000 股" in held and "仓位 100%" in held
    assert messages._pnl(close[-1] / 10.0 - 1) in held
    assert "自登记以来" not in text


def test_declared_state_is_the_starting_point(tmp_path, monkeypatch):
    svc, _, close = setup(tmp_path, monkeypatch)
    sym = "AU9999"
    monkeypatch.setattr(svc, "update_vehicle_prices", lambda force=False: None)
    svc.store.add_trade(sym, "2020-01-02", "BUY", 5.0, 999, None, None)  # superseded history
    svc.declare_state(sym, 200, 800.0, 100, "2021-01-04")
    me = svc.view(svc.store.instrument(sym), with_backtest=False)["me"]
    assert me["qty"] == 200 and me["avg_cost"] == 800.0 and me["ratio"] == 1.0
    assert me["opened"] == "2021-01-04"
    svc.store.add_trade(sym, "2021-02-01", "SELL", 900.0, 50, None, None)
    me = svc.view(svc.store.instrument(sym), with_backtest=False)["me"]
    assert me["qty"] == 150 and me["ratio"] == 0.75 and me["realized"][-1]["pnl"] == 50 * 100

    svc.declare_state("601328", 3000, None, 50, None)  # no cost, no date: the latest close is the basis
    me = svc.view(svc.store.instrument("601328"), with_backtest=False)["me"]
    assert me["avg_cost"] == float(close[-1]) and me["pnl"] == 0 and abs(me["ratio"] - 0.5) < 1e-12
    assert me["trades"][-1]["date"] == svc.view(svc.store.instrument("601328"), with_backtest=False)["signal"]["date"]


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    monkeypatch.setenv("QUANT_DB", str(tmp_path / "app.db"))
    monkeypatch.setenv("QUANT_AUTH", "none")
    import quant.app
    app = importlib.reload(quant.app)
    return TestClient(app.app)


def test_jobs_are_tunnel_only_and_backup_is_a_database(client, tmp_path):
    assert client.post("/api/jobs/alerts", headers={"X-Real-IP": "1.2.3.4"}).status_code == 404
    r = client.get("/api/jobs/backup")
    assert r.status_code == 200 and r.content[:16] == b"SQLite format 3\x00"
    (tmp_path / "copy.db").write_bytes(r.content)
    names = {n for (n,) in sqlite3.connect(tmp_path / "copy.db").execute("SELECT symbol FROM instruments")}
    assert "000510" in names and "000905" not in names
