import json

import numpy as np
import pytest

from quant import data, messages, operators, train
from quant.operators import OPERATORS, Operator, Rule
from quant.service import Service, rule_of
from quant.store import Store

from .test_engine import synthetic


@pytest.fixture
def small_grid(monkeypatch):
    """The real search, on a grid small enough for unit tests."""
    for name, op in list(OPERATORS.items()):
        monkeypatch.setitem(OPERATORS, name, Operator(name, op.label, {"window": [20, 40, 60, 120], "ema": [1, 3, 5]}, op.fn, op.level))
    monkeypatch.setattr(train, "BUY", [0.0, 0.02, 0.05, 0.1])  # only inner cells can win: 40/60, 3, .02/.05
    monkeypatch.setattr(train, "SELL", [0.0, -0.02, -0.05, -0.1])


@pytest.mark.parametrize("name", list(OPERATORS))
def test_operators_are_causal_and_their_trigger_is_exact(name):
    _, _, c = synthetic(900)
    rule = Rule.of(name, {"window": 40, "ema": 5}, 0.05, -0.05)
    s = operators.slope(c, rule)
    assert np.allclose(operators.slope(c[:700], rule), s[:700], equal_nan=True)   # later bars never move earlier slopes
    nxt = [operators.slope(np.append(c, x), rule)[-1] for x in (c[-1] * 0.98, c[-1], c[-1] * 1.02)]
    assert nxt[0] < nxt[1] < nxt[2]                                            # monotone in the next close
    for target in (0.05, -0.05):
        price = operators.trigger(c, rule, target)
        assert abs(operators.slope(np.append(c, price), rule)[-1] - target) < 1e-9


def test_walk_forward_uses_only_the_past(small_grid):
    dates, o, c = synthetic(1900)
    picks = train.walk_forward(dates, o, c, 5, 5)
    assert len(picks) >= 3
    assert all(p["op_params"]["window"] in (40, 60) and p["op_params"]["ema"] == 3 and p["buy"] in (0.02, 0.05) for p in picks)
    cut = train.first_index(dates, picks[1]["half"])
    early = train.walk_forward(dates[:cut + 30], o[:cut + 30], c[:cut + 30], 5, 5)
    assert early[:2] == picks[:2]                                              # extra future bars change no past pick
    pos, spans = train.stitch(dates, c, picks)
    a = spans[1][0]
    own = operators.positions(c, Rule.of(picks[1]["operator"], picks[1]["op_params"], picks[1]["buy"], picks[1]["sell"]))[1]
    assert (pos[a:spans[2][0]] == own[a:spans[2][0]]).all()                    # each half follows its own pick


def trained_service(tmp_path, monkeypatch, bars=1900):
    store = Store(tmp_path / "t.db")
    dates, o, c = synthetic(bars)
    rows = [{"date": d, "open": x, "high": max(x, y), "low": min(x, y), "close": y} for d, x, y in zip(dates, o, c)]
    store.replace_bars("601328", rows)
    for i in store.instruments():
        if i["symbol"] != "601328":
            store.delete_instrument(i["symbol"])
    monkeypatch.setattr(data, "history", lambda provider, code: rows)
    return Service(store), dates, o, c


def test_training_waits_for_the_owner_then_the_live_signal_is_the_out_of_sample_path(tmp_path, monkeypatch, small_grid):
    svc, dates, o, c = trained_service(tmp_path, monkeypatch)
    inst = svc.store.instrument("601328")
    assert svc.due(inst)
    assert svc.train(inst)["pending"] and rule_of(svc.store.instrument("601328")) == rule_of(inst)  # nothing switches by itself
    assert not svc.due(svc.store.instrument("601328"))                        # trained this half-year: a repeat is a no-op
    assert svc.train_due()["changes"] == []
    svc.use_training("601328")
    inst = svc.store.instrument("601328")
    tr = svc.store.training("601328")
    assert tr["live_from"] == dates[-1]                                        # switched on at today's close
    pos, spans = train.stitch(dates, c, tr["picks"], tr["live_from"])
    v = svc.view(inst)
    assert inst["params_origin"] == "trained" and rule_of(inst) == spans[-1][1]
    assert v["position"] == pos.astype(int).tolist() and v["signal"]["position"] == int(pos[-1])
    assert v["oos"] and v["start_index"] == spans[0][0] + 1
    view = svc.training_view(inst)
    assert view["status"] == "trained" and view["card"]["timing"] and len(view["periods"]) == len(tr["picks"])
    svc.store.update_instrument("601328", buy_bps=20)                          # costs feed the objective
    assert svc.due(svc.store.instrument("601328"))


def test_a_pick_that_flips_the_position_is_tonights_signal(tmp_path, monkeypatch, small_grid):
    svc, dates, o, c = trained_service(tmp_path, monkeypatch)
    picks = train.walk_forward(dates, o, c, 8, 13)
    last = Rule.of(picks[-1]["operator"], picks[-1]["op_params"], picks[-1]["buy"], picks[-1]["sell"])
    held = bool(operators.positions(c, last)[1][-1])
    # a pick for the half that starts at the next session, chosen to disagree with today's position
    flip = next(r for r in (Rule.of("ols", {"window": w, "ema": 1}, b, s) for w in (20, 60) for b, s in ((0.0, 0.0), (0.3, 0.2)))
                if bool(operators.positions(c, r)[1][-1]) != held)
    svc.store.add_training("601328", dates[-1], train.METHOD, [*picks, {"half": "2099-01", **flip.as_dict(), "score": 0}])
    svc.store.update_instrument("601328", params_origin="trained", advice=1)
    v = svc.view(svc.store.instrument("601328"), with_backtest=False)
    assert v["signal"]["switch"] and v["signal"]["action"] == ("SELL" if held else "BUY")
    text = messages.daily(svc.daily(["cn"], refresh=False))
    assert "半年训练换了参数" in text


def test_a_manual_lock_is_never_overwritten_by_training(tmp_path, monkeypatch, small_grid):
    svc, *_ = trained_service(tmp_path, monkeypatch)
    svc.set_params("601328", "linreg", {"window": 60, "ema": 5}, 0.1, 0.0)
    locked = rule_of(svc.store.instrument("601328"))
    out = svc.train(svc.store.instrument("601328"))
    assert out["pending"] and rule_of(svc.store.instrument("601328")) == locked
    assert svc.training_view(svc.store.instrument("601328"))["status"] == "pending"


def test_daily_and_alerts_never_train(tmp_path, monkeypatch):
    svc, *_ = trained_service(tmp_path, monkeypatch, bars=900)
    monkeypatch.setattr(train, "walk_forward", lambda *a, **k: pytest.fail("trained inside a job"))
    svc.daily(["cn"], refresh=False)
    monkeypatch.setattr(data, "closing_session", lambda m, now=None: None)
    assert svc.check_alerts() == []


def test_next_half_is_due_after_the_last_session_before_it():
    from quant.service import next_half
    assert next_half(["2026-12-30", "2026-12-31"]) == "2027-01"              # Thursday 31st: next weekday is in January
    assert next_half(["2026-12-28", "2026-12-29"]) is None
    assert next_half(["2027-06-29", "2027-06-30"]) == "2027-07"
    assert json.loads(json.dumps(train.METHOD))["frozen"] == "2026-12-02"


def test_a_retrain_that_reverses_todays_instruction_says_so():
    assert Service._flip_note((1, "BUY"), 0) == "取消今天的买入：模型改为空仓"
    assert Service._flip_note((0, "WAIT"), 1) == "模型转为持有，下一交易日开盘买入"
    assert Service._flip_note((1, "HOLD"), 1) == "模型仓位不变（持有）"


def test_a_manual_lock_saved_while_training_runs_wins(tmp_path, monkeypatch, small_grid):
    svc, *_ = trained_service(tmp_path, monkeypatch)
    svc.train(svc.store.instrument("601328"))
    svc.use_training("601328")
    real = train.walk_forward

    def slow(*a, **k):  # the owner saves a rule while the walk-forward is running
        svc.set_params("601328", "ema", {"window": 60, "ema": 3}, 0.05, -0.05)
        return real(*a, **k)
    monkeypatch.setattr(train, "walk_forward", slow)
    svc.train(svc.store.instrument("601328"))
    inst = svc.store.instrument("601328")
    assert inst["params_origin"] == "manual" and rule_of(inst) == Rule.of("ema", {"window": 60, "ema": 3}, 0.05, -0.05)

