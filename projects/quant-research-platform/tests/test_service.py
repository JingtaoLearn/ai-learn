import importlib
import sqlite3
from datetime import UTC, date, datetime, timedelta

import numpy as np
import pytest

from quant import data, evaluate, messages, operators
from quant.operators import Rule
from quant.service import Service, rule_of
from quant.store import DEFAULT_RULE, Store

from .test_engine import synthetic


def setup(tmp_path, monkeypatch, advice=1):
    store = Store(tmp_path / "q.db")
    dates, open_, close = synthetic(800)
    bars = [{"date": d, "open": o, "high": max(o, c), "low": min(o, c), "close": c}
            for d, o, c in zip(dates, open_, close)]
    for inst in store.instruments():
        store.replace_bars(inst["symbol"], bars)
        store.update_instrument(inst["symbol"], advice=advice)
    monkeypatch.setattr(data, "history", lambda provider, code: bars)
    return Service(store), dates, close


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


def test_a_hand_picked_rule_locks_the_instrument_and_is_logged(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch)
    params = lambda: [e for e in svc.store.events("601328") if e["kind"] == "params"]
    svc.set_params("601328", "ema", {"window": 60, "ema": 5}, 0.05, -0.05)
    inst = svc.store.instrument("601328")
    assert inst["params_origin"] == "manual" and rule_of(inst) == Rule.of("ema", {"window": 60, "ema": 5}, 0.05, -0.05)
    assert [e["detail"]["to"] for e in params()] == ["指数均线（窗口 60 平滑 5）买 +0.05 卖 -0.05"]
    svc.set_params("601328", "ema", {"window": 60, "ema": 5}, 0.05, -0.05)
    assert len(params()) == 1                                                      # saving it again changes nothing
    svc.set_params("601328", "ols", {"window": 60, "ema": 5}, 0.0, 0.0)            # buy == sell is a valid rule
    with pytest.raises(ValueError):
        svc.set_params("601328", "ols", {"window": 60, "ema": 5}, -0.1, 0.1)
    with pytest.raises(ValueError):
        svc.set_params("601328", "nope", {"window": 60, "ema": 5}, 0.1, 0.0)


def test_reference_only_instruments_get_no_todo_and_no_alert(tmp_path, monkeypatch):
    svc, _, _ = setup(tmp_path, monkeypatch, advice=0)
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
    svc, dates, close = setup(tmp_path, monkeypatch, advice=0)
    svc.store.update_instrument("AU9999", advice=1)
    inst = svc.store.instrument("AU9999")
    _, _, o, c = svc._arrays("AU9999")
    m = svc.model(inst, dates, o, c)
    snap = operators.snapshot(c, m["rule"], m["pos"], m["slope"])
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
    assert "临近收盘" in text and "下一交易时段开盘" in text
    assert svc.check_alerts(datetime.now(UTC)) == []
    quote["prev_close"] = float(close[-2])                       # our last close is not the market's previous close
    svc.store.q("DELETE FROM events WHERE kind='close_alert'")
    assert svc.check_alerts(datetime.now(UTC)) == []


def test_timing_value_is_zero_without_timing_and_large_with_foresight():
    dates, open_, close = synthetic(1500)
    t = lambda pos, bps=0: evaluate.timing(dates, open_, close, pos, bps, bps, 50)
    always = t(np.ones(len(close), bool))
    assert abs(always["value"]) < 1e-12 and always["beat"] == 0.5          # always in: nothing gained, a tie with luck
    assert evaluate.timing(dates[:554], open_[:554], close[:554], np.ones(554, bool), 0, 0, 50) is None  # exactly two years
    up = np.zeros(len(close), bool)
    up[:-1] = open_[1:] < close[1:]                                       # knows tomorrow's open-to-close move
    seen = t(up, 5)
    assert seen["value"] > 0.2 and seen["value"] > seen["luck_mean"] + 3 * seen["luck_sd"]
    assert seen["trades_per_year"] > 50 and 0.3 < seen["exposure"] < 0.7
    rng = np.random.default_rng(3)
    coin = np.repeat(rng.random(len(close) // 50 + 1) < 0.5, 50)[:len(close)]
    luck = t(coin, 5)
    assert abs(luck["value"] - luck["luck_mean"]) < 3 * luck["luck_sd"]   # a coin is within its own luck band


def test_declines_report_each_fall_with_its_rebound():
    path = np.r_[np.linspace(100, 60, 50), np.linspace(60, 100, 50), np.linspace(100, 130, 50)]
    dates = [(date(2020, 1, 1) + timedelta(days=i)).isoformat() for i in range(len(path))]
    out_in_the_fall = (np.arange(len(path)) >= 60)                         # flat until the rebound is under way
    [d] = evaluate.declines(dates, path, path, out_in_the_fall, 0, 0, 0)
    assert d["peak"] == dates[0] and d["trough"] == dates[49] and d["rebound"] is None   # still rising: no new high yet
    assert abs(d["fall"] + 0.4) < 1e-9 and d["rule_fall"] == 0
    assert abs(d["cycle"] - 0.3) < 1e-9 and 0 < d["rule_cycle"] < 130 / 64 - 1            # missed part of the rebound
    nested = np.r_[np.linspace(100, 70, 20), np.linspace(70, 90, 20), np.linspace(90, 60, 20), np.linspace(60, 80, 20)]
    falls = evaluate.declines(dates[:80], nested, nested, np.zeros(80, bool), 0, 0, 0)
    assert [round(d["fall"], 2) for d in falls] == [-0.3, -0.33]                          # falls inside an unrecovered one count


V1 = """CREATE TABLE instruments (
  symbol TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, code TEXT NOT NULL,
  market TEXT NOT NULL, currency TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '',
  window INTEGER NOT NULL, ema INTEGER NOT NULL, buy REAL NOT NULL, sell REAL NOT NULL,
  start_date TEXT NOT NULL, buy_bps REAL NOT NULL, sell_bps REAL NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
  refreshed_at TEXT, refresh_error TEXT,
  hold_code TEXT, hold_unit TEXT NOT NULL DEFAULT '股', lot REAL NOT NULL DEFAULT 1,
  full_mode TEXT NOT NULL DEFAULT 'amount', full_value REAL, hold_price REAL, hold_price_at TEXT,
  params_origin TEXT NOT NULL DEFAULT 'seed', advice INTEGER NOT NULL DEFAULT 0 CHECK (advice IN (0, 1))
)"""


def test_migration_moves_v1_databases_to_the_current_schema(tmp_path):
    db = sqlite3.connect(tmp_path / "old.db")
    db.executescript(V1 + ";CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, kind TEXT NOT NULL,"
                     " date TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL,"
                     " UNIQUE (symbol, kind, date, action)); PRAGMA user_version=1;")
    row = "INSERT INTO instruments (symbol, name, provider, code, market, currency, window, ema, buy, sell, start_date," \
          " buy_bps, sell_bps, params_origin, advice) VALUES (?, 'x', 'yahoo', 'x', 'cn', 'CNY', ?, ?, ?, ?, '2010-01-04', 3, 3, ?, ?)"
    db.execute(row, ("AU9999", 55, 1, 0.175, -0.275, "manual", 1))
    db.execute(row, ("601328", 250, 21, 0.02, 0.0, "seed", 0))
    db.execute("INSERT INTO events (symbol, kind, date, action, detail, created_at) VALUES ('601328', 'params', '2026-12-01', 'UPDATE', ?, 'x')",
               ('{"from": {"window": 20, "ema": 5, "buy": 0.2, "sell": -0.2}, "to": {"window": 250, "ema": 21, "buy": 0.02, "sell": 0.0}, "origin": "seed"}',))
    db.commit()
    db.close()
    store = Store(tmp_path / "old.db")
    inst = {i["symbol"]: i for i in store.instruments()}
    assert rule_of(inst["AU9999"]) == Rule.of("ols", {"window": 55, "ema": 1}, 0.175, -0.275) and inst["AU9999"]["advice"] == 1
    assert rule_of(inst["601328"]).as_dict() == DEFAULT_RULE and inst["601328"]["params_origin"] == "seed"
    [e] = [e for e in store.events() if e["kind"] == "params"]
    assert e["detail"]["from"] == "回归外推（窗口 20 平滑 5）买 +0.2 卖 -0.2"
    fresh = Store(tmp_path / "fresh.db")
    shape = lambda s: [(c["name"], c["type"], c["notnull"], c["dflt_value"]) for c in s.q("PRAGMA table_info(instruments)")]
    assert shape(store) == shape(fresh)
    assert store.q("PRAGMA user_version") == fresh.q("PRAGMA user_version") == [{"user_version": 2}]
    Store(tmp_path / "old.db")                                              # reopening is a no-op
    assert store.events()[0]["detail"] == e["detail"]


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


def test_get_retries_transient_errors_and_fails_fast_on_client_error(monkeypatch):
    import httpx

    sleeps, calls = [], []
    monkeypatch.setattr(data._time, "sleep", sleeps.append)
    req = httpx.Request("GET", "https://example.test/kline")

    # Recovers after a stalled TLS handshake and a transient 503.
    outcomes = [
        httpx.ConnectTimeout("_ssl.c:994: The handshake operation timed out"),
        httpx.Response(503, request=req),
        httpx.Response(200, request=req, text="ok"),
    ]

    def fake_get(url, **kwargs):
        calls.append(kwargs["timeout"])
        out = outcomes.pop(0)
        if isinstance(out, Exception):
            raise out
        return out

    monkeypatch.setattr(httpx, "get", fake_get)
    r = data._get("https://example.test/kline")
    assert r.text == "ok" and sleeps == [1, 2] and len(calls) == 3
    assert calls[0].connect == 10.0 and calls[0].read == 30.0

    # Non-transient 404 is not retried.
    sleeps.clear()
    monkeypatch.setattr(httpx, "get", lambda url, **kwargs: httpx.Response(404, request=req))
    with pytest.raises(httpx.HTTPStatusError):
        data._get("https://example.test/missing")
    assert sleeps == []

    # Persistent ConnectTimeout raises after RETRIES attempts.
    attempts = []
    def always_timeout(url, **kwargs):
        attempts.append(url)
        raise httpx.ConnectTimeout("The handshake operation timed out")

    monkeypatch.setattr(httpx, "get", always_timeout)
    with pytest.raises(httpx.ConnectTimeout):
        data._get("https://example.test/hang")
    assert len(attempts) == data.RETRIES and sleeps == [1, 2]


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


def test_rule_and_advice_are_set_through_patch(client):
    rule = {"operator": "linreg", "op_params": {"window": 120, "ema": 5}, "buy": 0.05, "sell": -0.05}
    r = client.patch("/api/instruments/601328", json={"rule": rule}, headers={"x-quant": "1"})
    assert r.status_code == 200
    bad = client.patch("/api/instruments/601328", json={"rule": {**rule, "op_params": {"window": 120}}}, headers={"x-quant": "1"})
    assert bad.status_code == 400
    assert client.patch("/api/instruments/601328", json={"advice": True}, headers={"x-quant": "1"}).status_code == 200
    import quant.app
    inst = quant.app.svc.store.instrument("601328")
    assert (inst["operator"], inst["params_origin"], inst["advice"]) == ("linreg", "manual", 1)
    for path in ("/api/instruments/601328/optimize", "/api/instruments/601328/apply", "/api/jobs/revalidate"):
        assert client.post(path, json={}, headers={"x-quant": "1"}).status_code in (404, 405)
