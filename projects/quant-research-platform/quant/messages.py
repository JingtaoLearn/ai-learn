"""Plain-text Feishu messages (Hermes delivers script stdout; empty output = no message)."""
from __future__ import annotations

URL = "https://quant.ai.jingtao.fun"
INFO_HEAD = "【仅参考｜不提醒买卖】"


def _px(v: float | None) -> str:
    return "—" if v is None else (f"{v:,.2f}" if v >= 100 else f"{v:.3f}")


def _qty(q: float | None, unit: str) -> str:
    if q is None:
        return ""
    return f"{q:,.0f} {unit}" if abs(q - round(q)) < 1e-9 else f"{q:,.2f} {unit}"


def _money(v: float | None, cur: str) -> str:
    return "" if v is None else f"≈{'$' if cur == 'USD' else '¥'}{v:,.0f}"


def _pnl(p: float | None) -> str:
    return "" if p is None else (f"浮盈 {p:+.1%}" if p >= 0 else f"浮亏 {-p:.1%}")


def _pos(me: dict) -> str:
    return f"仓位 {me['ratio']:.0%}" if me.get("ratio") is not None else ""


def _exec(i: dict) -> str:
    return "下一交易时段开盘执行" if i["market"] == "sge" else "下一交易日开盘执行"


def _why(i: dict, s: dict, side: str) -> str:
    if s.get("switch"):
        return f"半年训练换了参数：{s['rule_label']}"
    rule = s.get("rule") or i
    line = rule["sell"] if side == "SELL" else rule["buy"]
    rel = "低于卖线" if side == "SELL" else "高于买线"
    if (side == "SELL" and s["slope"] <= line) or (side == "BUY" and s["slope"] >= line):
        return f"斜率 {s['slope']:+.3f}%/日 {rel} {line:+.3f}"
    return f"模型{'空仓' if side == 'SELL' else '满仓'}中"


def _whipsaw(a: dict) -> str:
    w = a.get("whipsaw")
    if not w:
        return ""
    sell = a["action"] == "SELL"
    d = w["dist"]
    if sell:
        cond = f"只要不低于 {_px(w['price'])}（跌幅 {-d:.2%} 以内）" if d <= 0 else f"≥ {_px(w['price'])}（再涨 {d:.2%}）"
        back = "买回——可能卖完又买回"
    else:
        cond = f"只要不高于 {_px(w['price'])}（涨幅 {d:.2%} 以内）" if d >= 0 else f"≤ {_px(w['price'])}（再跌 {-d:.2%}）"
        back = "卖出——可能买完又卖出"
    return f"\n   ⚠️ 下个收盘{cond}模型就会{back}，两边都付成本；按规则仍是{'卖出' if sell else '买入'}"


def _far(s: dict, side: str) -> str:
    line = s.get(f"far_{side}")
    return "" if line is None else (f"斜率 {s['slope']:+.3f}%/日，{'买' if side == 'buy' else '卖'}线 {line:+.3f}%/日，"
                                    f"还差 {abs(line - s['slope']):.3f}（慢速趋势，通常要几周以上）")


def _todo(r: dict) -> list[str]:
    """What to do now, written from the user's real holdings (advised instruments only)."""
    i, s, me = r["instrument"], r["signal"], r.get("me") or {}
    a = me.get("advice") or {}
    name, unit, cur = i["name"], i.get("hold_unit") or "", i["currency"]
    new = "🆕" if a.get("new") else ""
    if a.get("basis") == "model":
        if a["action"] in ("BUY", "SELL"):
            why = f"{_why(i, s, a['action'])}｜" if s.get("switch") else ""
            return [f"📌 {name}：模型{'买入' if a['action'] == 'BUY' else '卖出'}信号（{why}还没登记你的持仓，登记后会按你的实际情况提醒）"]
        return []
    size = f" {_qty(a['qty'], unit)}{_money(a.get('amount'), cur)}" if a.get("qty") else ""
    if a["action"] == "SELL":
        p = me.get("pnl")
        pnl = f"，{_pnl(p)}" + ("，按趋势止损，与成本价无关" if p is not None and p < 0 else "") if p is not None else ""
        return [f"🟢{new} {name}：卖出{size}（你持有{pnl}｜{_why(i, s, 'SELL')}｜{_exec(i)}）{_whipsaw(a)}"]
    if a["action"] == "BUY":
        verb = "补仓" if a.get("topup") else "买入"
        mine = _pos(me) if a.get("topup") else "你空仓"
        hint = "" if size else "，设置满仓额度后给出数量"
        return [f"🔴{new} {name}：{verb}{size}（{mine}｜{_why(i, s, 'BUY')}｜{_exec(i)}{hint}）{_whipsaw(a)}"]
    return []


def _held_size(r: dict) -> str:
    i, me = r["instrument"], r.get("me") or {}
    return " ".join(x for x in (_qty(me["qty"], i.get("hold_unit") or ""), _pos(me), _pnl(me.get("pnl"))) if x)


def _skipped(a: dict) -> str:
    sell = a["side"] == "SELL"
    return (f"你 {a['skipped_on'][5:]} 选择不{'卖' if sell else '买'}；之后再{'跌' if sell else '涨'}也不会重复提醒，"
            f"要等斜率先回到{'卖' if sell else '买'}线{'以上' if sell else '以下'}、再次{'下穿' if sell else '上穿'}时才再提醒")


def _line(r: dict) -> str:
    """An advised instrument in the holdings / watchlist sections."""
    i, s, me = r["instrument"], r["signal"], r.get("me") or {}
    a = me.get("advice") or {}
    head = f"{i['name']} {_px(s['close'])}（{s['change']:+.2%}）"
    if not me.get("tracked"):
        trig = s["sell_trigger"] or s["buy_trigger"]
        side = "卖出" if s["sell_trigger"] else "买入"
        far = _far(s, "sell" if s["position"] else "buy")
        return f"  {head}｜未登记持仓，模型{'持有' if s['position'] else '空仓'}" + (
            f"，收盘{'≤' if s['sell_trigger'] else '≥'} {_px(trig)} {side}" if trig else f"，{far}" if far else "")
    tail = ""
    t = a.get("trigger")
    if a.get("dismissed"):
        tail = f"｜{_skipped(a)}"
    elif t and a["action"] not in ("BUY", "SELL"):
        tail = f"｜收盘 {'≤' if t['side'] == 'SELL' else '≥'} {_px(t['price'])}（{t['price'] / s['close'] - 1:+.1%}）{'卖出' if t['side'] == 'SELL' else '买入'}"
    elif a["action"] not in ("BUY", "SELL") and _far(s, "sell" if me.get("held") else "buy"):
        tail = f"｜{_far(s, 'sell' if me.get('held') else 'buy')}"
    return f"  {head} {_held_size(r)}{tail}" if me.get("held") else f"  {head}{tail}"


def _info_line(r: dict) -> str:
    """A reference-only instrument: the model's state and its next turn, never an instruction."""
    i, s, me = r["instrument"], r["signal"], r.get("me") or {}
    mine = ""
    if me.get("held"):
        mine = " " + " ".join(x for x in (_qty(me["qty"], i.get("hold_unit") or ""), _pnl(me.get("pnl"))) if x)
    level = "指数" if i.get("unit") == "点" else "收盘"
    t = s["buy_trigger"] or s["sell_trigger"]
    far = _far(s, "sell" if s["position"] else "buy")
    turn = (f"；下个收盘 {'≥' if s['buy_trigger'] else '≤'} {_px(t)}（{t / s['close'] - 1:+.2%}）"
            f"模型转为{'持有' if s['buy_trigger'] else '空仓'}") if t else f"；{far}" if far else ""
    return (f"  {i['name']}{mine}｜{level} {_px(s['close'])}（{s['change']:+.2%}），"
            f"模型{'持有' if s['position'] else '空仓'}{turn}")


def daily(results: list[dict], notice: str | None = None) -> str:
    """Only new market sessions are reported; what to do first, then holdings, watchlist, reference-only."""
    fresh = [r for r in results if r.get("new")]
    errors = [r for r in results if r.get("error")]
    stale = [r for r in results if r.get("stale")]
    if not (fresh or errors or stale or notice):
        return ""
    advised = [r for r in fresh if (r.get("me") or {}).get("advice", {}).get("basis") != "info"]
    info = [r for r in fresh if r not in advised]
    todo = [t for r in advised for t in _todo(r)]
    if fresh:
        lines = [f"📊 趋势信号 {fresh[0]['signal']['date']} 收盘｜" + (f"{len(todo)} 件事要处理" if todo else "今天不用操作")]
    else:
        lines = ["📊 趋势信号" + ("｜收盘数据未到" if stale else "")]
    if notice:
        lines += ["", notice]
    if todo:
        lines += ["", "【要处理】", *todo]
    held = [r for r in advised if (r.get("me") or {}).get("held")]
    watching = [r for r in advised if r not in held]
    if held:
        lines += ["", "【持仓】", *map(_line, held)]
    if watching:
        lines += ["", "【观察】", *map(_line, watching)]
    if info:
        lines += ["", INFO_HEAD, *map(_info_line, info)]
    for r in stale:
        lines.append(f"\n⏳ {r['instrument']['name']} 今日收盘数据"
                     + ("未到，16:42 再查一次" if r.get("retry") else "仍未到，随下一交易日一起更新"))
    for r in errors:
        lines.append(f"\n❗{r['instrument']['name']} 数据刷新失败：{r['error'][:120]}")
    lines.append(f"\n{URL}　执行后请在网页确认，仅供参考")
    return "\n".join(lines)


def alerts(items: list[dict]) -> str:
    """Pre-close: the live price is already beyond the trigger, so the close will probably signal."""
    if not items:
        return ""
    lines = ["⏰ 临近收盘"]
    for a in items:
        i, unit = a["instrument"], a["instrument"].get("hold_unit") or ""
        sell = a["side"] == "SELL"
        mine = f"（你持有 {_qty(a['held_qty'], unit)}）" if sell and a.get("held_qty") else (
            "（你空仓）" if not sell and a.get("held_qty") is not None else "")
        lines.append(
            f"\n{i['name']}{mine} 现价 {_px(a['price'])}"
            f"（{a['price'] / a['prev_close'] - 1:+.2%}）仍{'低于卖出' if sell else '高于买入'}触发价 {_px(a['trigger'])}\n"
            f"  若按此收盘 → {'卖出' if sell else '买入'}信号（斜率 {a['slope_if_close']:+.3f}%/日），"
            f"{_exec(i)}。无需现在操作，以收盘提醒为准。"
        )
    lines.append(f"\n{URL}")
    return "\n".join(lines)


def training(run: dict) -> str:
    """Half-yearly training: only instruments whose live rule changed (or that failed); silent otherwise."""
    lines = []
    for ch in run["changes"]:
        name = ch["instrument"]["name"]
        if ch.get("error"):
            lines.append(f"❗{name} 训练失败：{ch['error'][:120]}")
        elif ch.get("pending"):
            continue  # not switched on: shown on its page, no message
        else:
            act = {"BUY": "模型转为持有，下一交易日开盘买入", "SELL": "模型转为空仓，下一交易日开盘卖出"}.get(ch.get("action"), "模型仓位不变")
            lines.append(f"🔁 {name} 半年训练更新参数：{ch['from']} → {ch['to']}；{act}")
    if run.get("left"):
        lines.append(f"⏳ 还有 {run['left']} 个标的待训练，下次任务继续")
    return "\n".join(lines + [f"\n{URL}"]) if lines else ""
