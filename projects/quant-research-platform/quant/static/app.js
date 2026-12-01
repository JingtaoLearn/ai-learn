"use strict";
const $ = (s, el = document) => el.querySelector(s);
const ACT = { BUY: "买入", SELL: "卖出", HOLD: "持有", WAIT: "观望" };
const UP = "#f0524f", DOWN = "#1fb57f", GOLD = "#e8b04b", DIM = "#8a8f98", LINE = "#262b34";
const OBJ = { sharpe: "夏普比率", calmar: "收益/回撤", cagr: "年化收益" };

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", "x-quant": "1", ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 401) { location.href = "/auth/login"; throw new Error("login"); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.detail || r.statusText);
  return data;
}
const toast = (msg) => { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove("show"), 2600); };
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const px = (v) => v == null ? "—" : v >= 1000 ? v.toLocaleString("en", { maximumFractionDigits: 2 }) : v >= 100 ? v.toFixed(2) : v.toFixed(3);
const pct = (v, d = 1) => v == null ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(d)}%`;
const sgn = (v, d = 3) => v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(d)}`;
const cls = (v) => v > 0 ? "up" : v < 0 ? "down" : "";

setInterval(() => { $("#clock").textContent = new Date().toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" }) + " 北京"; }, 1000);

/* ---------- overview ---------- */
function gauge(sig, inst) {
  const R = Math.max(Math.abs(inst.buy), Math.abs(inst.sell), Math.abs(sig.slope)) * 1.35 || 1;
  const at = (v) => `${Math.min(100, Math.max(0, (v + R) / (2 * R) * 100))}%`;
  return `<div class="gauge" title="趋势斜率 %/日">
    <div class="gauge-track">
      <span class="gauge-mark sell" style="left:${at(inst.sell)}"></span>
      <span class="gauge-mark buy" style="left:${at(inst.buy)}"></span>
      <span class="gauge-needle" style="left:${at(sig.slope)}"></span>
    </div>
    <div class="gauge-labels"><span class="down">卖 ${sgn(inst.sell)}</span><span class="${cls(sig.slope)}">斜率 ${sgn(sig.slope)}%/日</span><span class="up">买 ${sgn(inst.buy)}</span></div>
  </div>`;
}

function myTrigger(it) {
  const { signal: s, me } = it, a = me.advice || {}, t = a.trigger;
  if (a.side && !a.dismissed) return `<div class="trigger"><span class="${a.action === "SELL" ? "down" : "up"}">建议${ADV[a.action]}：${why(it.instrument, s, a.action)}</span></div>`;
  if (a.dismissed) return `<div class="trigger"><span class="faint">${adviceView(it).status}</span></div>`;
  if (!t) return `<div class="trigger"><span class="faint">${me.held ? "斜率已低于卖线" : "斜率已高于买线"}</span></div>`;
  const up = t.side === "BUY";
  return `<div class="trigger"><span class="dim">收盘 ${up ? "≥" : "≤"} <b class="${up ? "up" : "down"}">${px(t.price)}</b> ${up ? "提示你买入" : "提示你卖出"}</span><span class="dist ${up ? "up" : "down"}">${pct(t.price / s.close - 1, 2)}</span></div>`;
}

function trigger(sig, unit) {
  if (sig.buy_trigger) return `<div class="trigger"><span class="dim">收盘 ≥ <b class="up">${px(sig.buy_trigger)}</b> 触发买入</span><span class="dist up">${pct(sig.buy_trigger / sig.close - 1, 2)}</span></div>`;
  if (sig.sell_trigger) return `<div class="trigger"><span class="dim">收盘 ≤ <b class="down">${px(sig.sell_trigger)}</b> 触发卖出</span><span class="dist down">${pct(sig.sell_trigger / sig.close - 1, 2)}</span></div>`;
  return `<div class="trigger"><span class="faint">${sig.position ? "斜率已低于卖线，等待回升后再下穿" : "斜率已高于买线，等待回落后再上穿"}</span></div>`;
}

function turn(sig, plain) {
  const t = sig.buy_trigger || sig.sell_trigger, up = !!sig.buy_trigger;
  if (!t) return plain ? "" : `<div class="trigger"><span class="faint">模型${sig.position ? "持有" : "空仓"}</span></div>`;
  const txt = `下个收盘 ${up ? "≥" : "≤"} ${px(t)}（${pct(t / sig.close - 1, 2)}）模型转为${up ? "持有" : "空仓"}`;
  return plain ? txt : `<div class="trigger"><span class="dim">${txt}</span></div>`;
}

function spark(values, held) {
  if (!values || values.length < 2) return "";
  const w = 300, h = 54, lo = Math.min(...values), hi = Math.max(...values);
  const pts = values.map((v, i) => [i / (values.length - 1) * w, h - 4 - (v - lo) / (hi - lo || 1) * (h - 8)]);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("");
  const c = values.at(-1) >= values[0] ? UP : DOWN;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <defs><linearGradient id="g${held}${c.slice(1)}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".28"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
    <path d="${d}L${w},${h}L0,${h}Z" fill="url(#g${held}${c.slice(1)})"/><path d="${d}" fill="none" stroke="${c}" stroke-width="1.6"/></svg>`;
}

const seg = (id, opts, cur) => `<input type="hidden" id="${id}" value="${esc(cur)}"><div class="seg" data-for="${id}">${
  opts.map(([v, label]) => `<button type="button" data-v="${esc(v)}" class="${String(v) === String(cur) ? "on" : ""}">${label}</button>`).join("")}</div>`;
function setSeg(id, v) {
  $("#" + id).value = v;
  document.querySelectorAll(`.seg[data-for="${id}"] button`).forEach((b) => b.classList.toggle("on", b.dataset.v === String(v)));
}
const dock = (items) => `<nav class="dock">${items.map(([id, label]) => `<a data-goto="${id}">${label}</a>`).join("")}</nav>`;

/* the user's real position once they have confirmed anything; until then follow the model */
const myHeld = (item) => (item.me?.tracked ? item.me.held : !!item.signal?.position);

function card(item, i) {
  const inst = item.instrument;
  if (!item.ready) return `<article class="card" style="animation-delay:${i * 60}ms"><h2>${esc(inst.name)}</h2><p class="dim">${inst.refresh_error ? "数据获取失败：" + esc(inst.refresh_error) : "正在获取历史数据…"}</p></article>`;
  const s = item.signal, me = item.me, av = adviceView(item);
  const mine = me.tracked ? (me.held ? '<span class="up">● 你持有</span>' : '<span class="dim">○ 你空仓</span>') : '<span class="faint">模型' + (s.position ? "持有" : "空仓") + "</span>";
  return `<article class="card ${myHeld(item) ? "held" : ""} act-${av.cls}" style="animation-delay:${i * 60}ms" data-href="#/s/${encodeURIComponent(inst.symbol)}">
    <div class="card-head">
      <div><h2>${esc(inst.name)}</h2><div class="code">${esc(inst.symbol)} · ${s.date}${s.provisional ? " · 临时收盘" : ""}</div></div>
      <span class="badge ${av.cls || (me.held ? "HOLD" : "WAIT")}">${av.badge}</span>
    </div>
    <div class="price-row"><span class="price">${px(s.close)}</span><span class="chg ${cls(s.change)}">${pct(s.change, 2)}</span>
      <span class="small" style="margin-left:auto">${mine}${me.held && me.pnl != null ? ` <span class="${cls(me.pnl)}">${pnlTxt(me.pnl)}</span>` : ""}</span></div>
    ${spark(item.spark, s.position)}
    ${gauge(s, inst)}
    ${av.info ? turn(s) : me.tracked ? myTrigger(item) : trigger(s, inst.unit)}
  </article>`;
}

function feedRow(e, names) {
  const d = e.detail;
  let what;
  if (e.kind === "close_alert") what = `⏰ 临近收盘 ${e.action === "BUY" ? '<span class="up">高于买入价</span>' : '<span class="down">低于卖出价</span>'} 现价 ${px(d.price)} / 触发 ${px(d.trigger)}`;
  else if (e.kind === "params") what = `参数更新 ${d.from.window}/${d.from.ema}/${d.from.buy}/${d.from.sell} → <span class="gold">${d.to.window}/${d.to.ema}/${d.to.buy}/${d.to.sell}</span>`;
  else what = `<span class="badge ${e.action}">${ACT[e.action]}</span> 收盘 ${px(d.close)}，斜率 ${sgn(d.slope)}%/日`;
  return `<div class="feed-row"><span class="mono faint small">${e.date.slice(0, 10)}</span><span>${esc(names[e.symbol] || e.symbol)}</span><span>${what}</span></div>`;
}

/* to-do items, written from the user's position; each carries its own buttons */
const tradeBtn = (i, side, date, price, label, signal_date, ghost, qty) =>
  `<button class="sm${ghost ? " ghost" : ""}" data-trade='${esc(JSON.stringify({ sym: i.symbol, name: i.name, unit: i.hold_unit, side, date, price, signal_date, qty }))}'>${label}</button>`;
const fq = (q, unit) => q == null ? "" : `${Number.isInteger(+q) ? (+q).toLocaleString() : (+q).toFixed(2)} ${unit || ""}`.trim();
const money = (v, cur) => v == null ? "—" : `${v < 0 ? "-" : ""}${cur === "USD" ? "$" : "¥"}${Math.abs(Math.round(v)).toLocaleString()}`;
const posTxt = (me) => me.ratio != null ? `仓位 ${(me.ratio * 100).toFixed(0)}%` : "";
const pnlTxt = (p) => p == null ? "" : p >= 0 ? `浮盈 ${pct(p)}` : `浮亏 ${pct(-p).replace("+", "")}`;
const MANUAL = "（手动开启·未经验证）";

/* advice -> what the page says; the same text drives to-dos, cards and the detail panel */
const ADV = { BUY: "买入", SELL: "卖出", HOLD: "持有", WAIT: "观望" };
function why(i, s, side) {
  const line = side === "SELL" ? i.sell : i.buy;
  if (side === "SELL" ? s.slope <= line : s.slope >= line) return `斜率 ${sgn(s.slope)}%/日 ${side === "SELL" ? "低于卖线" : "高于买线"} ${sgn(line)}`;
  return side === "SELL" ? "模型空仓中" : "模型满仓中";
}
function whipsaw(a) {
  const w = a.whipsaw;
  if (!w) return "";
  const sell = a.action === "SELL", d = w.dist;
  const cond = sell ? (d <= 0 ? `只要不低于 ${px(w.price)}（跌幅 ${pct(-d, 2).replace("+", "")} 以内）` : `≥ ${px(w.price)}（再涨 ${pct(d, 2)}）`)
    : (d >= 0 ? `只要不高于 ${px(w.price)}（涨幅 ${pct(d, 2).replace("+", "")} 以内）` : `≤ ${px(w.price)}（再跌 ${pct(-d, 2).replace("+", "")}）`);
  return `⚠️ 下个收盘${cond}模型就会${sell ? "买回——可能卖完又买回" : "卖出——可能买完又卖出"}，两边都付成本；按规则仍是${sell ? "卖出" : "买入"}`;
}
function adviceView(it) {
  const { instrument: i, signal: s, me } = it, a = me.advice || {}, u = i.hold_unit;
  if (a.basis === "info") return { badge: "仅参考", cls: "", info: true };
  if (a.basis === "model") {
    const act = a.action === "BUY" || a.action === "SELL";
    return { badge: `模型${ACT[s.action]}`, cls: act ? s.action : "", todo: act && {
      tone: s.action === "BUY" ? "up" : "down", title: `${i.name}：模型${ACT[s.action]}信号`,
      sub: "还没登记你的持仓。登记后，系统按你的实际情况给建议",
      btns: `<button class="sm" data-state='${esc(JSON.stringify({ sym: i.symbol, name: i.name, unit: u, qty: 0, price: me.price }))}'>登记现状</button>` } };
  }
  const sell0 = a.side === "SELL";
  if (a.dismissed) {
    return { badge: `未跟随${sell0 ? "卖出" : "买入"}${a.manual ? "·手动开启" : ""}`, cls: "",
      status: `你 ${a.skipped_on.slice(5)} 选择不${sell0 ? "卖" : "买"}；之后再${sell0 ? "跌" : "涨"}也不会重复提醒，要等模型下一次重新发出${sell0 ? "卖出" : "买入"}信号`,
      undo: { sym: i.symbol, signal_date: a.skipped_on, action: a.side } };
  }
  if (a.action !== "BUY" && a.action !== "SELL") return { badge: ADV[a.action] + (a.manual ? "·手动开启" : ""), cls: "" };
  const sell = a.action === "SELL", verb = sell ? "卖出" : a.topup ? "补仓" : "买入";
  const size = a.qty ? ` ${fq(a.qty, u)}` : "";
  const loss = sell && me.pnl != null && me.pnl < 0 ? "按趋势止损，与成本价无关" : "";
  const ctx = sell ? `你持有${me.pnl != null ? "，" + pnlTxt(me.pnl) : ""}` : a.topup ? posTxt(me) : "你空仓";
  return { badge: verb, cls: a.action, todo: {
    tone: sell ? "down" : "up", title: `${a.new ? "🆕 " : ""}${i.name}${a.manual ? MANUAL : ""}：${verb}${size}${a.amount ? `（${money(a.amount, i.currency)}）` : ""}`,
    sub: [ctx, loss, why(i, s, a.action), i.market === "sge" ? "下一交易时段开盘执行" : "下一交易日开盘执行", a.qty ? "" : (sell ? "" : "设置满仓额度后给出数量"), whipsaw(a)].filter(Boolean).join(" · "),
    btns: tradeBtn(i, a.action, null, me.price, sell ? "我已卖出" : "我已买入", s.date, false, a.qty) +
      `<button class="sm ghost" data-skip='${esc(JSON.stringify({ sym: i.symbol, signal_date: s.date, action: a.action }))}'>${sell ? "没卖" : "没买"}</button>` } };
}

function todos(items) {
  return items.filter((x) => x.ready).map((it) => ({ ...adviceView(it).todo, sym: it.instrument.symbol })).filter((t) => t.title);
}

/* strategy report card: does timing earn its keep on each instrument? (verdict of the live parameters) */
const VERDICT = { EDGE: ["✅", "择时有效：样本外收益与收益回撤比均不输一直持有"], SAFER: ["🛡️", "降回撤：样本外收益更低、回撤更小（是保险，不是增收）"],
  NONE: ["⚪", "择时无优势：样本外不如一直持有"] };
const BASIS = { current: "依据：现参数（默认值，未按历史挑选）在后 60% 历史上的表现", procedure: "依据：同一选参方法在未见过的数据上滚动检验；你现在的参数是看过历史后挑的，不能拿它自己的历史成绩当证据" };
function infoWhy(g) {
  if (g.advice === "off") return "你关闭了提醒";
  if (!g.verdict) return "待样本外检验";
  if (g.stale) return "参数已改，验证中";
  return g.verdict.verdict === "NONE" ? "样本外择时无优势" : "检验结论尚未连续确认";
}
function gateNote(g) {
  const parts = [];
  if (g.advice === "on" && !g.auto_active) parts.push("你手动开启了买卖提醒：该参数未经独立样本外验证");
  if (g.advice === "off") parts.push("你关闭了买卖提醒");
  if (!g.verdict) parts.push("还没有样本外检验");
  else parts.push(g.stale ? "参数或成本已改，验证中（暂按上次结论）" : BASIS[g.basis]);
  if (g.pending) parts.push("最近一次复核结论不同，需再确认一次才会改变提醒开关");
  return parts.join("；");
}
function verdictText(v) {
  if (v.verdict !== "SAFER") return VERDICT[v.verdict];
  const dc = (v.bh.cagr - v.s.cagr) * 100, dd = (v.s.max_drawdown - v.bh.max_drawdown) * 100;
  const ret = Math.abs(dc) < 0.05 ? "年化持平" : `年化${dc > 0 ? "少" : "多"} ${Math.abs(dc).toFixed(1)} 点`;
  return ["🛡️", `降回撤：${ret}，最大回撤少 ${dd.toFixed(0)} 点（是保险，不是增收）`];
}
function scorecard(items) {
  const rows = items.filter((x) => x.ready && x.score);
  return rows.map(({ instrument: i, score: sc, gate: g }) => {
    const y = sc.y1, a = sc.all, v = g.verdict, vv = v ? verdictText(v) : ["…", "待检验"];
    const who = g.basis === "procedure" ? "选参方法" : "当前参数";
    const oos = v ? `<div><label>${who} 样本外 ${v.from.slice(0, 4)} 起 年化</label><b class="${cls(v.s.cagr)}">${pct(v.s.cagr)}</b> / <span>${pct(v.bh.cagr)}</span></div>
        <div><label>样本外 最大回撤</label><b>${pct(v.s.max_drawdown, 0)}</b> / <span>${pct(v.bh.max_drawdown, 0)}</span></div>
        <div><label>收益回撤比</label><b>${v.s.calmar.toFixed(2)}</b> / <span>${v.bh.calmar.toFixed(2)}</span></div>` : "";
    const amt = y.strategy_amount != null ? `<div class="small faint">近一年按你的满仓额度：策略 ${money(y.strategy_amount, i.currency)} · 持有 ${money(y.hold_amount, i.currency)}</div>` : "";
    return `<div class="sc-row" data-href="#/s/${encodeURIComponent(i.symbol)}">
      <div class="sc-name"><b>${esc(i.name)}</b><span class="sc-v" title="${vv[1]}">${vv[0]} ${vv[1]}${v ? "（弱证据）" : ""}</span>
        <span class="chip">${!g.active ? "仅参考" : g.auto_active ? "提醒买卖" : "提醒买卖（手动·未验证）"}</span></div>
      <div class="sc-cols">${oos}
        <div><label>近一年 策略 / 持有</label><b class="${cls(y.strategy)}">${pct(y.strategy)}</b> / <span class="${cls(y.hold)}">${pct(y.hold)}</span></div>
        <div><label>全程（含选参期，偏乐观）</label><b class="${cls(a.strategy.cagr)}">${pct(a.strategy.cagr)}</b> / <span>${pct(a.hold.cagr)}</span></div>
      </div><div class="small faint">${esc(gateNote(g))}</div>${amt}</div>`;
  }).join("") + `<p class="note">每格「策略 / 持有」：策略＝完全按信号操作（含交易成本），持有＝一直拿着不动。样本外＝每次只用之前的数据，在后 60% 历史上滚动检验；收益回撤比＝年化 ÷ 最大回撤。样本外检验每月复核一次，连续两次结论一致才会开关买卖提醒。</p>`;
}

/* since you started tracking: your real result vs following the signals vs holding still */
function sinceTotals(items) {
  const rows = items.filter((x) => x.ready && x.gate.active && x.me.since && x.me.since.days > 0);
  if (!rows.length) return "";
  const sum = (k) => rows.reduce((a, x) => a + x.me.since[k].pnl * x.me.fx, 0);
  const act = sum("actual"), fol = sum("follow"), hold = sum("hold");
  return `<div class="since"><label>自登记以来（提醒买卖的 ${rows.length} 个标的）</label>
    <div><span>你的实际</span><b class="${cls(act)}">${money(act)}</b></div>
    <div><span>完全跟随策略（按当前参数回算）</span><b class="${cls(fol)}">${money(fol)}</b></div>
    <div><span>一直持有不动</span><b class="${cls(hold)}">${money(hold)}</b></div></div>`;
}

/* whole portfolio in CNY + per-instrument position bars (actual vs model target) */
function portfolioPanel(sum, items) {
  const rows = items.filter((x) => x.ready && (x.me.held || x.me.full_amount));
  const cap = sum.total_capital;
  const stat = (label, val, c = "") => `<div class="pstat"><label>${label}</label><b class="${c}">${val}</b></div>`;
  return `${sinceTotals(items)}<div class="pstats">
      ${stat("持仓市值", money(sum.value))}
      ${stat("浮动盈亏", sum.cost ? `${money(sum.pnl)} <small>${pct(sum.pnl_pct)}</small>` : "—", cls(sum.pnl))}
      ${stat("已实现盈亏", sum.realized ? money(sum.realized) : "—", cls(sum.realized))}
      ${cap ? stat("总资金 / 已投入", `${money(cap)} <small>${pct(sum.invested, 0).replace("+", "")}</small>`) : ""}
    </div>
    <div class="alloc">${rows.length ? rows.map(({ instrument: i, signal: s, me }) => {
      const r = me.ratio, tgt = s.position ? 100 : 0;
      const w = r == null ? (me.held ? 100 : 0) : Math.min(r * 100, 130);
      return `<div class="alloc-row" data-href="#/s/${encodeURIComponent(i.symbol)}">
        <span class="alloc-name">${esc(i.name)}</span>
        <span class="alloc-bar"><i class="${(me.advice?.side) ? "warn" : ""}" style="width:${w / 1.3}%"></i><em style="left:${tgt / 1.3}%" title="模型目标 ${tgt}%"></em></span>
        <span class="alloc-num">${r == null ? (me.held ? "未设满仓" : "—") : (r * 100).toFixed(0) + "%"}<small>${me.value ? money(me.value * me.fx) : ""}</small></span></div>`;
    }).join("") : '<div class="empty">登记持仓并设置满仓额度后，这里显示每个标的的实际仓位和模型目标</div>'}</div>
    <p class="note">条＝你的实际仓位，竖线＝模型目标（满仓 100% / 空仓 0%）。美元资产按 1 USD = ${sum.fx_usdcny.toFixed(4)} CNY 折算。
      <button class="sm ghost" id="set-capital">${cap ? "修改总资金" : "设置总资金"}</button></p>`;
}

function holdingsTable(items) {
  const rows = items.filter((x) => x.ready && myHeld(x));
  if (!rows.length) return '<div class="empty">当前没有持仓</div>';
  return `<table class="metrics hold"><thead><tr><th>标的</th><th>数量</th><th>仓位</th><th>市值</th><th>成本价</th><th>盈亏</th><th>模型</th><th>卖出触发</th></tr></thead><tbody>
    ${rows.map(({ instrument: i, signal: s, me }) => {
      const t = me.advice?.trigger, trig = t?.side === "SELL" ? t.price : null, k = me.vehicle_ratio || 1;
      return `<tr data-href="#/s/${encodeURIComponent(i.symbol)}"><td class="h-name">${esc(i.name)}${me.tracked ? "" : ' <span class="chip">按模型</span>'}</td>
        <td class="h-qty" data-label="数量">${me.qty ? fq(me.qty, i.hold_unit) : "—"}</td>
        <td class="h-ratio" data-label="仓位">${me.ratio != null ? (me.ratio * 100).toFixed(0) + "%" : "—"}</td>
        <td class="h-val" data-label="市值">${me.value ? money(me.value, i.currency) : "—"}</td>
        <td class="h-cost" data-label="成本价">${me.avg_cost ? px(me.avg_cost) : "—"}</td>
        <td class="h-pnl ${cls(me.pnl)}">${me.pnl != null ? pct(me.pnl) : "—"}</td>
        <td class="h-model" data-label="模型">${s.position ? '<span class="up">持有</span>' : '<span class="down">空仓</span>'}</td>
        <td class="h-trig" data-label="卖出触发">${trig ? `${px(trig * k)} <span class="faint">${pct(trig / s.close - 1)}</span>` : "—"}</td></tr>`;
    }).join("")}</tbody></table>`;
}

function myTrades(items) {
  const done = items.filter((x) => x.ready).flatMap((x) => x.me.realized.map((t) => ({ ...t, name: x.instrument.name, unit: x.instrument.hold_unit, cur: x.instrument.currency, fx: x.me.fx })))
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!done.length) return '<div class="empty">还没有卖出记录。按信号买卖后点「我已买入 / 我已卖出」，这里会记录你的真实收益。</div>';
  const wins = done.filter((t) => t.return > 0).length, total = done.reduce((a, t) => a + t.pnl * t.fx, 0);
  return `<p class="note">共卖出 <b>${done.length}</b> 次 · 盈利 <b>${wins}</b> 次 · 已实现合计 <b class="${cls(total)}">${money(total)}</b></p>
    <div class="xscroll"><table class="metrics"><thead><tr><th>标的</th><th>卖出</th><th>数量</th><th>成本→卖价</th><th>收益</th></tr></thead><tbody>
    ${done.map((t) => `<tr><td>${esc(t.name)}</td><td>${t.date}</td><td>${fq(t.qty, t.unit)}</td><td>${px(t.avg_cost)} → ${px(t.price)}</td>
      <td class="${cls(t.return)}">${pct(t.return)}<div class="small">${money(t.pnl, t.cur)}</div></td></tr>`).join("")}</tbody></table></div>`;
}

async function overview() {
  const view = $("#view");
  const { items, events, summary } = await api("/api/overview");
  const ready = items.filter((x) => x.ready);
  const names = Object.fromEntries(items.map((x) => [x.instrument.symbol, x.instrument.name]));
  const latest = ready.map((x) => x.signal.date).sort().at(-1) || "";
  const list = todos(items);
  const tracked = ready.some((x) => x.me.tracked);
  const held = ready.filter(myHeld);
  view.innerHTML = `
    <section class="verdict" id="sec-todo">
      <div><div class="eyebrow">${latest} 收盘 · ${tracked ? "按你的真实持仓" : "按模型仓位"}</div>
        <h1>${list.length ? `你有 <em>${list.length}</em> 件事要处理` : "今天不用操作"}</h1>
        <p>${list.length ? "执行了就点确认、没执行就点「没买 / 没卖」，之后的提醒都按你的真实仓位来。"
          : `持有 ${held.length} 个 · 观察 ${ready.length - held.length} 个。离触发价越近，下个收盘越可能出信号。`}</p></div>
    </section>
    ${list.length ? `<section class="todo">${list.map((t, k) => `<div class="todo-item ${t.tone}" style="animation-delay:${k * 70}ms">
      <div class="todo-text" data-href="#/s/${encodeURIComponent(t.sym)}"><b>${esc(t.title)}</b><div class="small dim">${esc(t.sub)}</div></div>
      <div class="todo-btns">${t.btns}</div></div>`).join("")}</section>` : ""}
    ${tracked ? "" : `<p class="note onboard">💡 还没登记你的真实持仓，下面暂按模型仓位展示。进入每个标的点「登记现状」，直接填你现在持有多少、相当于几成仓位，之后所有提醒都按你的实际仓位。</p>`}
    <div class="section-title" id="sec-pf"><h3>我的组合</h3><span class="small faint">实际仓位 vs 模型目标</span></div>
    <section class="panel">${portfolioPanel(summary, items)}</section>
    <div class="section-title" id="sec-score"><h3>策略成绩单</h3><span class="small faint">信号本身的效果</span></div>
    <section class="panel">${scorecard(items)}</section>
    <div class="section-title" id="sec-hold"><h3>我的持仓</h3><span class="small faint">点行进入详情</span></div>
    <section class="panel">${holdingsTable(items)}</section>
    <div class="section-title" id="sec-watch"><h3>观察列表</h3><span class="small faint">卡片底部是距触发价的涨跌幅</span></div>
    <section class="grid">${items.map(card).join("")}</section>
    <div class="section-title" id="sec-trades"><h3>我的交易</h3><span class="small faint">你确认过的真实买卖</span></div>
    <section class="panel">${myTrades(items)}</section>
    <div class="section-title" id="sec-log"><h3>信号日志</h3><span class="small faint">收盘信号 · 盘中预警 · 参数变更</span></div>
    <section class="feed">${events.length ? events.map((e) => feedRow(e, names)).join("") : '<div class="empty">暂无记录，首次收盘任务运行后出现</div>'}</section>
    ${dock([["sec-todo", list.length ? `待办 ${list.length}` : "今日"], ["sec-pf", "组合"], ["sec-score", "成绩"], ["sec-hold", "持仓"], ["sec-watch", "观察"], ["sec-trades", "交易"]])}`;
  $("#set-capital").onclick = async () => {
    const v = prompt("总投资资金（人民币，元）。按比例定义满仓的标的会用它计算满仓额度；留空表示不设置。", summary.total_capital || "");
    if (v === null) return;
    await api("/api/settings", { method: "PUT", body: { total_capital: v.trim() ? +v : null } }); toast("已保存"); route();
  };
  if (items.some((x) => !x.ready && !x.instrument.refresh_error)) setTimeout(() => route(), 4000);
}

/* ---------- record a real trade / skip a signal ---------- */
function tradeDialog(o) {
  const d = $("#dlg-trade");
  d.dataset.sym = o.sym; d.dataset.signal = o.signal_date || "";
  $("#t-title").textContent = `${o.name} · ${o.side === "BUY" ? "登记买入" : "登记卖出"}`;
  setSeg("t-side", o.side);
  $("#t-date").value = o.date || new Date().toISOString().slice(0, 10);
  $("#t-price").value = o.price ? +(+o.price).toFixed(4) : "";
  $("#t-qty").value = o.qty ? +o.qty : ""; $("#t-note").value = "";
  $("#t-unit").textContent = o.unit ? `（${o.unit}）` : "";
  $("#t-hint").textContent = (o.signal_date ? `对应 ${o.signal_date} 收盘信号。预填的是建议数量和模型假设的次日开盘价，请改成你的实际成交。` : "填你的实际成交日期、价格和数量。")
    + (o.side === "SELL" ? "卖出数量留空＝全部卖出。" : "");
  d.showModal();
}
function stateDialog(o) {
  const d = $("#dlg-state");
  d.dataset.sym = o.sym;
  $("#st-title").textContent = `${o.name} · 登记现状`;
  $("#st-unit").textContent = o.unit ? `（${o.unit}）` : "";
  $("#st-qty").value = o.qty ? +o.qty : ""; $("#st-cost").value = ""; $("#st-pct").value = 100;
  $("#st-date").value = "";
  $("#st-hint").textContent = `成本价不填则按现价 ${px(o.price)} 计；日期不填＝该市场最近一个收盘，对比从那里开始算。仓位填 100 表示这些就是满仓，系统会据此设定满仓额度；留空则不改满仓定义。`;
  d.showModal();
}
async function saveState() {
  const d = $("#dlg-state"), qty = $("#st-qty").value;
  if (qty === "") return toast("请填写当前持有数量（空仓填 0）");
  const body = { qty: +qty, cost: $("#st-cost").value ? +$("#st-cost").value : null,
    position_pct: $("#st-pct").value ? +$("#st-pct").value : null, date: $("#st-date").value || null };
  try { await api(`/api/instruments/${encodeURIComponent(d.dataset.sym)}/state`, { method: "POST", body }); d.close(); toast("现状已登记"); route(); }
  catch (e) { toast(e.message); }
}
async function saveTrade() {
  const d = $("#dlg-trade");
  const body = { side: $("#t-side").value, date: $("#t-date").value, price: +$("#t-price").value,
    qty: $("#t-qty").value ? +$("#t-qty").value : null, note: $("#t-note").value || null, signal_date: d.dataset.signal || null };
  if (!(body.price > 0)) return toast("请填写成交价");
  try { await api(`/api/instruments/${encodeURIComponent(d.dataset.sym)}/trades`, { method: "POST", body }); d.close(); toast("已记录"); route(); }
  catch (e) { toast(e.message); }
}
document.addEventListener("click", async (e) => {
  const sb = e.target.closest(".seg button");
  if (sb) return setSeg(sb.parentElement.dataset.for, sb.dataset.v);
  const t = e.target.closest("[data-trade],[data-state],[data-skip],[data-unskip],[data-del-trade],[data-href],[data-goto]");
  if (!t) return;
  e.stopPropagation();
  if (t.dataset.goto) return $("#" + t.dataset.goto)?.scrollIntoView({ behavior: "smooth", block: "start" });
  if (t.dataset.trade) return tradeDialog(JSON.parse(t.dataset.trade));
  if (t.dataset.state) return stateDialog(JSON.parse(t.dataset.state));
  if (t.dataset.skip) {
    const s = JSON.parse(t.dataset.skip);
    await api(`/api/instruments/${encodeURIComponent(s.sym)}/skip`, { method: "POST", body: { signal_date: s.signal_date, action: s.action } });
    toast(s.action === "BUY" ? "已记为没买：你仍空仓，等新的买点再提醒" : "已记为没卖：你仍持有，等新的卖点再提醒"); return route();
  }
  if (t.dataset.unskip) {
    const u = JSON.parse(t.dataset.unskip);
    await api(`/api/instruments/${encodeURIComponent(u.sym)}/skip?signal_date=${u.signal_date}&action=${u.action}`, { method: "DELETE" });
    toast("已撤销，恢复提醒"); return route();
  }
  if (t.dataset.delTrade) {
    if (!confirm("删除这条交易记录？")) return;
    await api(`/api/trades/${t.dataset.delTrade}`, { method: "DELETE" }); toast("已删除"); return route();
  }
  location.hash = t.dataset.href;
});

/* ---------- detail ---------- */
const chartBase = (el, h) => LightweightCharts.createChart(el, {
  height: h, autoSize: true,
  layout: { background: { color: "transparent" }, textColor: DIM, fontFamily: "JetBrains Mono, monospace", fontSize: 11 },
  grid: { vertLines: { color: "rgba(38,43,52,.5)" }, horzLines: { color: "rgba(38,43,52,.5)" } },
  rightPriceScale: { borderColor: LINE }, timeScale: { borderColor: LINE },
  crosshair: { mode: 0 }, localization: { locale: "zh-CN" },
});

let D = null; // current detail state

function markers(dates, pos) {
  const out = [];
  for (let t = 1; t < pos.length; t++) {
    if (pos[t] === pos[t - 1]) continue;
    const buy = pos[t] === 1, pending = t === pos.length - 1;
    out.push({ time: pending ? dates[t] : dates[t + 1], position: buy ? "belowBar" : "aboveBar", color: buy ? UP : DOWN,
      shape: pending ? "circle" : buy ? "arrowUp" : "arrowDown", text: pending ? `明日${buy ? "买" : "卖"}` : buy ? "买" : "卖" });
  }
  return out;
}

function drawCharts(v, p) {
  const dates = v.bars.map((b) => b[0]);
  const s = D.series;
  s.candle.setData(v.bars.map((b) => ({ time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] })));
  s.trend.setData(dates.map((t, i) => v.trend[i] == null ? { time: t } : { time: t, value: v.trend[i] }));
  s.hold.setData(dates.map((t, i) => ({ time: t, value: i >= v.start_index && v.position[i - 1] ? 1 : 0 })));
  const known = new Set(dates);
  const mine = (D.v.me ? D.v.me.trades : []).filter((t) => known.has(t.date)).map((t) => ({ time: t.date, position: t.side === "SELL" ? "aboveBar" : "belowBar",
    color: GOLD, shape: t.side === "INIT" ? "circle" : "square", text: { BUY: "我买", SELL: "我卖", INIT: "现状" }[t.side] }));
  s.candle.setMarkers([...markers(dates, v.position).filter((m) => m.time >= dates[v.start_index]), ...mine]
    .sort((a, b) => a.time.localeCompare(b.time)));
  s.slope.setData(dates.map((t, i) => v.slope[i] == null ? { time: t } : { time: t, value: v.slope[i], color: v.slope[i] >= 0 ? "rgba(240,82,79,.6)" : "rgba(31,181,127,.6)" }));
  (D.lines || []).forEach((l) => s.slope.removePriceLine(l));
  D.lines = [
    s.slope.createPriceLine({ price: p.buy, color: UP, lineWidth: 1, lineStyle: 2, title: "买线" }),
    s.slope.createPriceLine({ price: p.sell, color: DOWN, lineWidth: 1, lineStyle: 2, title: "卖线" }),
  ];
  const bt = v.backtest;
  s.eq.setData(bt.dates.map((t, i) => ({ time: t, value: bt.equity[i] })));
  s.bh.setData(bt.dates.map((t, i) => ({ time: t, value: bt.buy_hold_equity[i] })));
  D.eq.timeScale().fitContent();
}

function metricsTable(rows) {
  const keys = [["total_return", "累计收益", pct], ["cagr", "年化收益", pct], ["max_drawdown", "最大回撤", pct], ["sharpe", "夏普比率", (v) => v.toFixed(2)], ["volatility", "年化波动", pct]];
  return `<table class="metrics"><thead><tr><th></th>${rows.map((r) => `<th>${r[0]}</th>`).join("")}</tr></thead><tbody>
    ${keys.map(([k, label, f]) => {
      const vals = rows.map((r) => r[1]?.[k]);
      const best = k === "volatility" ? null : Math.max(...vals.filter((x) => x != null));
      return `<tr><td>${label}</td>${vals.map((x) => `<td class="${x === best && rows.length > 1 ? "gold" : ""}">${x == null ? "—" : f(x)}</td>`).join("")}</tr>`;
    }).join("")}</tbody></table>`;
}

/* inline diverging bar: red up / green down, scaled to the column's largest move */
const bar = (v, max) => v == null ? "—" : `<span class="bar"><i class="${v >= 0 ? "pos" : "neg"}" style="width:${Math.min(100, Math.abs(v) / (max || 1) * 100)}%"></i></span><span class="${cls(v)}">${pct(v)}</span>`;

function periodsTable(rows) {
  if (!rows?.length) return "";
  const max = Math.max(...rows.flatMap((r) => [Math.abs(r.strategy), Math.abs(r.buy_hold)]));
  const beat = rows.filter((r) => r.strategy > r.buy_hold).length;
  const safer = rows.filter((r) => r.strategy_mdd > r.buy_hold_mdd).length;
  return `<h4 style="margin-top:6px">分年度表现</h4>
    <p class="note">${rows.length} 个年度中，策略收益跑赢持有 <b>${beat}</b> 年，回撤小于持有 <b>${safer}</b> 年。首尾年份不是完整年度。</p>
    <div class="xscroll"><table class="metrics periods"><thead><tr><th>年份</th><th>策略</th><th>买入持有</th><th>超额</th><th>策略回撤</th><th>持有回撤</th><th>交易</th><th>持仓</th></tr></thead><tbody>
    ${rows.slice().reverse().map((r) => `<tr><td>${r.period}</td><td>${bar(r.strategy, max)}</td><td>${bar(r.buy_hold, max)}</td>
      <td class="${cls(r.strategy - r.buy_hold)}">${pct(r.strategy - r.buy_hold)}</td>
      <td class="${r.strategy_mdd > r.buy_hold_mdd ? "gold" : ""}">${pct(r.strategy_mdd)}</td><td>${pct(r.buy_hold_mdd)}</td>
      <td>${r.trades}</td><td>${(r.exposure * 100).toFixed(0)}%</td></tr>`).join("")}</tbody></table></div>`;
}

function renderBacktest(v) {
  const st = v.backtest.strategy;
  $("#bt").innerHTML = metricsTable([["趋势策略", st], ["买入持有", v.backtest.buy_hold]]) +
    `<p class="note">自 <b>${v.backtest.dates[0]}</b> 起回测 · 完成 <b>${st.trades}</b> 笔交易 · 胜率 <b>${st.win_rate == null ? "—" : pct(st.win_rate, 0)}</b> · 持仓时间占比 <b>${pct(st.exposure, 0)}</b>。收盘出信号、次日开盘成交，已扣除买卖成本。</p>`;
  $("#periods").innerHTML = periodsTable(v.backtest.periods);
  const tr = v.backtest.trades.slice().reverse();
  const leg = (d, p) => `${d}<div class="faint small">@ ${px(p)}</div>`;
  $("#trades").innerHTML = tr.length ? `<table class="metrics"><thead><tr><th>买入</th><th>卖出</th><th>收益</th></tr></thead><tbody>
    ${tr.map((t) => `<tr><td>${leg(t.entry_date, t.entry)}</td><td>${t.open ? `<span class="gold">持有中</span><div class="faint small">现价 ${px(t.exit)}</div>` : leg(t.exit_date, t.exit)}</td><td class="${cls(t.return)}">${pct(t.return)}</td></tr>`).join("")}</tbody></table>`
    : '<div class="empty">回测期内无交易</div>';
}

function paramValues() {
  return { window: +$("#p-window").value, ema: +$("#p-ema").value, buy: +$("#p-buy").value, sell: +$("#p-sell").value, start_date: $("#p-start").value };
}

function setParams(p) {
  for (const k of ["window", "ema", "buy", "sell"]) $(`#p-${k}`).value = p[k];
  if (p.start_date) $("#p-start").value = p.start_date;
  onParamInput();
}

function onParamInput() {
  const p = paramValues(), i = D.inst;
  const dirty = p.window !== i.window || p.ema !== i.ema || p.buy !== i.buy || p.sell !== i.sell || p.start_date !== i.start_date;
  $("#p-state").className = "chip" + (dirty ? " dirty" : "");
  $("#p-state").textContent = dirty ? "预览中 · 未保存" : "当前生效参数";
  $("#p-save").disabled = !dirty;
  clearTimeout(D.deb);
  D.deb = setTimeout(async () => {
    if (!(p.window >= 2 && p.ema >= 1 && p.buy > p.sell)) return;
    try {
      const v = await api(`/api/instruments/${D.sym}/preview`, { method: "POST", body: p });
      drawCharts({ ...D.v, ...v }, p);
      renderBacktest(v);
    } catch (e) { toast(e.message); }
  }, 300);
}

async function saveParams() {
  const p = paramValues(), i = D.inst;
  if (["window", "ema", "buy", "sell"].some((k) => +p[k] !== +i[k])) await api(`/api/instruments/${D.sym}/apply`, { method: "POST", body: p });
  if (p.start_date !== D.inst.start_date) await api(`/api/instruments/${D.sym}`, { method: "PATCH", body: { start_date: p.start_date } });
  toast("参数已保存，之后的信号按新参数计算");
  route();
}

function heatmap(h) {
  const vals = h.score.flat().filter((x) => x != null), lo = Math.min(...vals), hi = Math.max(...vals);
  const color = (v) => v == null ? "transparent" : `rgba(232,176,75,${0.08 + 0.85 * (v - lo) / (hi - lo || 1)})`;
  return `<div class="heat" style="grid-template-columns:44px repeat(${h.ema.length},1fr)">
    <div class="hd">窗口\\EMA</div>${h.ema.map((e) => `<div class="hd">${e}</div>`).join("")}
    ${h.window.map((w, i) => `<div class="hd">${w}</div>${h.score[i].map((v) => `<div style="background:${color(v)}" title="${v}">${v == null ? "" : v.toFixed(2)}</div>`).join("")}`).join("")}</div>`;
}

function stagesTable(folds) {
  const max = Math.max(...folds.flatMap((f) => [f.strategy, f.current, f.buy_hold].filter(Boolean).map((m) => Math.abs(m.total_return))));
  const best = (f) => { const c = [["s", f.strategy.total_return], ["c", f.current?.total_return], ["b", f.buy_hold.total_return]].filter((x) => x[1] != null); return c.sort((a, b) => b[1] - a[1])[0][0]; };
  return `<div class="xscroll"><table class="metrics periods"><thead><tr><th>阶段</th><th>检验区间</th><th>所选参数</th><th>滚动优化</th><th>当前参数</th><th>买入持有</th><th>优化回撤</th><th>持有回撤</th><th>买卖次数</th></tr></thead><tbody>
    ${folds.map((f, k) => { const w = best(f); return `<tr><td>${k + 1}</td><td>${f.test_start}<br><span class="faint">~ ${f.test_end}</span></td>
      <td>${f.params.window}/${f.params.ema}/${f.params.buy}/${f.params.sell}</td>
      <td class="${w === "s" ? "win" : ""}">${bar(f.strategy.total_return, max)}</td>
      <td class="${w === "c" ? "win" : ""}">${f.current ? bar(f.current.total_return, max) : "—"}</td>
      <td class="${w === "b" ? "win" : ""}">${bar(f.buy_hold.total_return, max)}</td>
      <td>${pct(f.strategy.max_drawdown)}</td><td>${pct(f.buy_hold.max_drawdown)}</td><td>${f.trades ?? "—"}</td></tr>`; }).join("")}
    </tbody></table></div><p class="note">金色底＝该阶段收益最高的一方。所选参数格式：窗口/EMA/买线/卖线。</p>`;
}

function drawWalkForward(wf) {
  const el = $("#c-wf");
  if (!el || !wf.equity) return;
  const ch = chartBase(el, 240);
  const line = (vals, opts) => { const s = ch.addLineSeries({ priceLineVisible: false, lastValueVisible: true, ...opts }); s.setData(wf.dates.map((t, i) => ({ time: t, value: vals[i] }))); return s; };
  const strat = line(wf.equity, { color: GOLD, lineWidth: 2, title: "优化" });
  if (wf.current_equity) line(wf.current_equity, { color: "#e9e6df", lineWidth: 1, lineStyle: 2, title: "当前" });
  line(wf.buy_hold_equity, { color: DIM, lineWidth: 1, title: "持有" });
  const known = new Set(wf.dates);
  strat.setMarkers(wf.folds.filter((f) => known.has(f.test_start)).map((f, k) => ({ time: f.test_start, position: "aboveBar", color: GOLD, shape: "arrowDown", text: `阶段${k + 1}` })));
  ch.timeScale().fitContent();
}

function renderOpt(runs) {
  const el = $("#opt");
  const run = runs[0];
  if (!run) { el.innerHTML = `<p class="note">在训练机（Feng，8 核）上做网格搜索：窗口 × EMA × 买线 × 卖线共约 9,500 组参数。评分先在相邻参数之间做平均，选的是<b>一片都表现好的区域</b>，而不是某个碰巧最好的单点。再用<b>滚动前推</b>验证：每一段都只用之前的数据选参数，在之后的数据上检验，看这个方法在样本外是否真的有效。</p>`; return; }
  if (run.status === "queued" || run.status === "running") {
    el.innerHTML = `<p><span class="spinner"></span> 正在${run.runner === "feng" ? "训练机 Feng" : "本机"}上优化（${OBJ[run.objective]}）…</p>`;
    clearTimeout(D.poll); D.poll = setTimeout(async () => { const v = await api(`/api/instruments/${D.sym}`); if (D?.sym === v.instrument.symbol) renderOpt(v.optimizations); }, 2500);
    return;
  }
  if (run.status === "failed") { el.innerHTML = `<p class="down">优化失败：${esc(run.error)}</p>`; return; }
  const r = run.result, wf = r.walk_forward, rec = r.recommended;
  const vp = r.verdict?.procedure, vc = r.verdict?.current;
  const mine = D.inst.params_origin === "seed" ? "当前参数（默认值，未按历史挑选）" : "你现在的参数（看过历史后挑的，偏乐观）";
  const verdict = vp ? `自动选参：${verdictText(vp).join(" ")}；${mine}：${verdictText(vc).join(" ")}（弱证据）。` : "";
  el.innerHTML = `
    <div class="rec"><span>推荐参数</span><b>窗口 ${rec.window} · EMA ${rec.ema} · 买 ${sgn(rec.buy)} · 卖 ${sgn(rec.sell)}</b>
      <button class="sm ghost" id="opt-try">载入预览</button><button class="sm" id="opt-apply">采用</button>
      <span class="small faint" style="margin-left:auto">${run.runner === "feng" ? "训练机 Feng" : "本机"} · ${r.combos} 组 · ${r.seconds}s · ${OBJ[r.objective]}</span></div>
    <h4>样本外检验（滚动前推，${wf.dates[0]} 起）</h4>
    ${metricsTable([["滚动优化", wf.strategy], ["当前参数", wf.current], ["买入持有", wf.buy_hold]])}
    <p class="note">${verdict}「当前参数」若是看过这段历史后挑的，它的样本外表现会被高估；「滚动优化」才是真正没见过数据的检验。</p>
    <h4 style="margin-top:14px">样本外净值（金＝滚动优化　白虚线＝当前参数　灰＝买入持有　竖标＝阶段起点）</h4>
    <div id="c-wf" class="chart eq"></div>
    <h4 style="margin-top:14px">各阶段表现（每段只用之前的数据选参数）</h4>
    ${stagesTable(wf.folds)}
    <h4 style="margin-top:14px">参数稳定性（窗口 × EMA）</h4>${heatmap(r.heatmap)}`;
  drawWalkForward(wf);
  $("#opt-try").onclick = () => { setParams(rec); window.scrollTo({ top: 0, behavior: "smooth" }); toast("已载入推荐参数，图表为预览效果"); };
  $("#opt-apply").onclick = async () => { if (!confirm(`采用推荐参数？之后的每日信号将按新参数计算，并自动重新做样本外检验。${vp ? "\n自动选参的样本外结论：" + verdictText(vp)[1] : ""}`)) return; await api(`/api/instruments/${D.sym}/apply`, { method: "POST", body: rec }); toast("已采用"); route(); };
}

function sincePanel(v) {
  const { instrument: i, me } = v, x = me.since;
  if (!x) return "";
  if (!x.days) return `<section class="panel"><h4>你的实际 vs 跟随策略 vs 一直持有</h4><p class="note">从 ${x.start} 开始对比。登记后每过一个交易日更新一次。</p></section>`;
  const cell = (label, r, c) => `<div class="pstat"><label>${label}</label><b class="${cls(r.pnl)}">${money(r.pnl, i.currency)}</b> <small class="${cls(r.pct)}">${pct(r.pct)}</small></div>`;
  const diff = x.actual.pnl - x.follow.pnl;
  const verdict = Math.abs(diff) < x.capital * 0.002 ? "你的操作和策略基本一致。"
    : diff > 0 ? `你没完全跟随策略，结果比跟随<b class="up">多赚 ${money(diff, i.currency)}</b>。`
    : `如果完全跟随策略，会比你现在<b class="up">多赚 ${money(-diff, i.currency)}</b>。`;
  return `<section class="panel" id="sec-since"><h4>你的实际 vs 跟随策略 vs 一直持有</h4>
    <div class="pstats">${cell("你的实际", x.actual)}${cell("完全跟随策略（按当前参数回算）", x.follow)}${cell("一直持有不动", x.hold)}</div>
    <p class="note">自 <b>${x.start}</b> 起 ${x.days} 个交易日，起始资金按 ${money(x.capital, i.currency)} 计。${verdict}${x.model_switches.length ? ` 期间模型切换 ${x.model_switches.length} 次（${x.model_switches.map((d) => d.slice(5)).join("、")}）。` : ""}</p>
    <div id="c-since" class="chart eq"></div></section>`;
}
function drawSince(v) {
  const el = $("#c-since"), x = v.me.since;
  if (!el || !x?.paths) return;
  const ch = chartBase(el, 220);
  const line = (vals, opts) => ch.addLineSeries({ priceLineVisible: false, ...opts }).setData(x.dates.map((t, k) => ({ time: t, value: vals[k] })));
  line(x.paths.actual, { color: UP, lineWidth: 2, title: "实际" });
  line(x.paths.follow, { color: GOLD, lineWidth: 2, title: "跟随" });
  line(x.paths.hold, { color: DIM, lineWidth: 1, lineStyle: 2, title: "持有" });
  ch.timeScale().fitContent();
}

function myPanel(v) {
  const { instrument: i, signal: s, me } = v, u = i.hold_unit, av = adviceView(v), a = me.advice || {};
  const vehicle = i.hold_code ? `持有品种 ${esc(i.hold_code)}（现价 ${px(me.price)}）` : `持有品种即 ${esc(i.name)}`;
  const status = !me.tracked ? "还没有登记你在这个标的上的持仓，下面按模型信号提示。点「登记现状」直接填你现在持有多少。"
    : me.held ? `持有 <b>${fq(me.qty, u)}</b>，成本价 ${px(me.avg_cost)}，市值 <b>${money(me.value, i.currency)}</b>，<b class="${cls(me.pnl)}">${pnlTxt(me.pnl)}</b>，${me.opened} 起持有。`
    : "你目前空仓。";
  const r = me.ratio, tgt = s.position ? 100 : 0;
  const gauge = me.full_amount ? `<div class="alloc-row big"><span class="alloc-name">实际仓位</span>
      <span class="alloc-bar"><i class="${a.side ? "warn" : ""}" style="width:${Math.min((r || 0) * 100, 130) / 1.3}%"></i><em style="left:${tgt / 1.3}%"></em></span>
      <span class="alloc-num">${((r || 0) * 100).toFixed(0)}%<small>满仓 ${money(me.full_amount, i.currency)}</small></span></div>` : "";
  const t = a.trigger;
  const next = t ? `下一个提醒：收盘${t.side === "SELL" ? "≤" : "≥"} <b>${px(t.price)}</b>（${pct(t.price / s.close - 1, 2)}）时提示你${t.side === "SELL" ? "卖出" : "买入"}。` : "";
  const g = v.gate;
  const sw = `<div class="fulldef"><label>买卖提醒</label>${seg("a-mode", [["", `自动（${g.auto_active ? "现为开启" : "现为仅参考"}）`], ["on", "始终提醒"], ["off", "不提醒"]], g.advice || "")}
      <button class="sm" id="a-save">保存</button></div><p class="small faint">${esc(gateNote(g))}</p>`;
  const advice = av.info ? `<p class="note">ℹ️ 仅参考（${infoWhy(g)}），不提醒买卖。模型${s.position ? "持有" : "空仓"}${turn(s, true) ? "；" + turn(s, true) : ""}。</p>`
    : av.todo ? `<div class="todo-item ${av.todo.tone}"><div class="todo-text"><b>${esc(av.todo.title)}</b><div class="small dim">${esc(av.todo.sub)}</div></div><div class="todo-btns">${av.todo.btns}</div></div>`
    : av.status ? `<p class="note">⏸ ${esc(av.status)} <button class="sm ghost" data-unskip='${esc(JSON.stringify(av.undo))}'>撤销</button></p>`
    : me.tracked ? `<p class="note">✅ 你的仓位和模型一致（模型${s.position ? "持有" : "空仓"}），不用操作。${next}</p>` : "";
  const rows = me.trades.slice().reverse().map((t) => `<tr><td>${t.date}</td><td class="${t.side === "BUY" ? "up" : t.side === "SELL" ? "down" : "gold"}">${{ BUY: "买入", SELL: "卖出", INIT: "现状" }[t.side]}</td><td>${px(t.price)}</td><td>${t.qty != null ? fq(t.qty, u) : "全部"}</td><td>${t.side === "INIT" ? "登记" : t.signal_date ? "按信号" : "自主"}</td><td>${esc(t.note || "")}</td><td><button class="sm ghost" data-del-trade="${t.id}">删除</button></td></tr>`).join("");
  const fm = i.full_mode || "amount";
  const stateBtn = `<button class="sm${me.tracked ? " ghost" : ""}" data-state='${esc(JSON.stringify({ sym: i.symbol, name: i.name, unit: u, qty: me.qty, price: me.price }))}'>登记现状</button>`;
  return `<section class="panel" id="sec-me"><h4><span>我的仓位与交易</span><span style="display:flex;gap:6px;flex-wrap:wrap;text-transform:none;letter-spacing:0">
      ${stateBtn}${tradeBtn(i, "BUY", s.date, me.price, "登记买入", null, true, a.action === "BUY" ? a.qty : null)}${tradeBtn(i, "SELL", s.date, me.price, "登记卖出", null, true, me.qty || null)}</span></h4>
    <p class="note">${status}</p>${gauge}${advice}${sw}
    <div class="fulldef">
      <label>满仓定义</label>
      ${seg("f-mode", [["amount", `按金额（${i.currency === "USD" ? "美元" : "元"}）`], ["qty", `按数量（${esc(u)}）`], ["weight", "按总资金比例（%）"]], fm)}
      <input id="f-value" type="number" step="any" min="0" placeholder="例如 100000" value="${i.full_value ?? ""}">
      <button class="sm" id="f-save">保存</button>
    </div>
    <p class="small faint">${vehicle}；每手 ${i.lot} ${esc(u)}。按总资金比例需要先在首页「我的组合」设置总资金。</p>
    ${rows ? `<div class="tbl-wrap xscroll"><table class="metrics"><thead><tr><th>日期</th><th>方向</th><th>价格</th><th>数量</th><th>来源</th><th>备注</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
  </section>`;
}

async function detail(sym) {
  const view = $("#view");
  view.innerHTML = `<p class="dim"><span class="spinner"></span> 加载中…</p>`;
  const v = await api(`/api/instruments/${encodeURIComponent(sym)}`);
  const inst = v.instrument;
  if (!v.ready) { view.innerHTML = `<a class="back" href="#/">← 总览</a><p>数据尚未就绪。</p>`; return; }
  const s = v.signal;
  D = { sym, inst, v };
  view.innerHTML = `
    <a class="back" href="#/">← 总览</a>
    <section class="d-head">
      <div><div class="code mono faint">${esc(inst.symbol)} · ${esc(inst.code)} · ${s.date}</div>
        <h1>${esc(inst.name)} <span class="badge ${adviceView(v).cls || (v.me.held ? "HOLD" : "WAIT")}" style="vertical-align:middle;font-size:14px">${adviceView(v).badge}</span></h1>
        <div class="price-row"><span class="price">${px(s.close)}</span><span class="chg ${cls(s.change)}">${pct(s.change, 2)}</span><span class="small dim">${esc(inst.unit)}</span></div></div>
      <div class="d-stats">
        <div class="stat"><label>你的仓位</label><b class="${v.me.held ? "up" : ""}">${v.me.tracked ? (v.me.held ? "持有" : "空仓") : "未登记"}</b></div>
        ${v.me.held && v.me.pnl != null ? `<div class="stat"><label>${v.me.pnl >= 0 ? "浮盈" : "浮亏"}</label><b class="${cls(v.me.pnl)}">${pct(v.me.pnl)}</b></div>` : ""}
        <div class="stat"><label>模型仓位</label><b class="${s.position ? "up" : ""}">${s.position ? "持有" : "空仓"}</b></div>
        <div class="stat"><label>趋势斜率</label><b class="${cls(s.slope)}">${sgn(s.slope)}%</b></div>
        <div class="stat"><label>${adviceView(v).info ? "模型转向价" : s.buy_trigger ? "买入触发" : "卖出触发"}</label><b class="${s.buy_trigger ? "up" : "down"}">${px(s.buy_trigger || s.sell_trigger)}</b></div>
        <div class="stat"><label>${adviceView(v).info ? "距转向价" : "距触发"}</label><b>${s.buy_trigger || s.sell_trigger ? pct((s.buy_trigger || s.sell_trigger) / s.close - 1, 2) : "—"}</b></div>
      </div>
    </section>
    ${myPanel(v)}
    ${v.gate.active ? sincePanel(v) : ""}
    <section class="panel" id="sec-chart"><h4><span>价格 · 趋势线 · 买卖点</span><span class="small faint" style="text-transform:none;letter-spacing:0">金线＝平滑趋势　浅红底＝模型持仓　金方块＝你的真实交易</span></h4>
      <div id="c-price" class="chart"></div><div id="c-slope" class="chart slope"></div></section>
    <section class="panel" id="sec-params"><h4><span>策略参数</span><span id="p-state" class="chip">当前生效参数</span></h4>
      <div class="params">
        <div><label>回归窗口（日）</label><input id="p-window" type="number" min="2" max="500" value="${inst.window}"></div>
        <div><label>EMA 平滑</label><input id="p-ema" type="number" min="1" max="100" value="${inst.ema}"></div>
        <div><label>买线 %/日</label><input id="p-buy" type="number" step="0.005" value="${inst.buy}"></div>
        <div><label>卖线 %/日</label><input id="p-sell" type="number" step="0.005" value="${inst.sell}"></div>
        <div><label>回测起点</label><input id="p-start" type="date" value="${inst.start_date}"></div>
      </div>
      <div class="param-actions"><button id="p-save" disabled>保存为生效参数</button><button class="ghost" id="p-reset">恢复</button>
        <span class="small faint">修改参数后图表和回测会实时预览，点保存后才影响每日信号</span></div>
    </section>
    <div class="cols">
      <section class="panel" id="sec-bt"><h4>策略 vs 买入持有</h4><div id="c-eq" class="chart eq"></div><div id="bt"></div><div id="periods"></div></section>
      <section class="panel"><h4>交易记录</h4><div class="tbl-wrap xscroll" id="trades"></div></section>
    </div>
    <section class="panel" id="sec-opt"><h4><span>参数优化 · 训练机</span><span style="display:flex;gap:8px;text-transform:none;letter-spacing:0">
      <button class="sm" id="o-run">开始优化（夏普比率）</button></span></h4><div id="opt"></div></section>
    <section class="panel"><h4><span>标的设置</span></h4>
      <div class="params">
        <div><label>名称</label><input id="s-name" value="${esc(inst.name)}"></div>
        <div><label>买入成本 bps</label><input id="s-bbps" type="number" value="${inst.buy_bps}"></div>
        <div><label>卖出成本 bps</label><input id="s-sbps" type="number" value="${inst.sell_bps}"></div>
        <div><label>持有品种代码</label><input id="s-hold" placeholder="同信号标的" value="${esc(inst.hold_code || "")}"></div>
        <div><label>持仓单位</label><input id="s-unit" value="${esc(inst.hold_unit || "")}"></div>
        <div><label>每手数量</label><input id="s-lot" type="number" step="any" min="0" value="${inst.lot}"></div>
        <div><label>每日推送</label>${seg("s-en", [["1", "开启"], ["0", "暂停"]], inst.enabled ? "1" : "0")}</div>
        <div><label>&nbsp;</label><div style="display:flex;gap:6px"><button class="sm" id="s-save">保存</button><button class="sm ghost" id="s-refresh">刷新数据</button><button class="sm ghost" id="s-del">删除</button></div></div>
      </div>
      <p class="note">持有品种代码填你实际交易的场内代码（新浪格式，如 sh510300、sz159915）；留空表示直接持有信号标的本身。<br>数据源 ${esc(inst.provider)}:${esc(inst.code)} · 更新于 ${esc((inst.refreshed_at || "").replace("T", " ").slice(0, 16))} UTC</p></section>
    ${dock([["sec-me", "仓位"], ["sec-chart", "图表"], ["sec-params", "参数"], ["sec-bt", "回测"], ["sec-opt", "优化"]])}`;

  const pc = chartBase($("#c-price"), 420), sc = chartBase($("#c-slope"), 150), eq = chartBase($("#c-eq"), 240);
  pc.applyOptions({ timeScale: { visible: false } });
  D.series = {
    hold: pc.addHistogramSeries({ priceScaleId: "hold", color: "rgba(240,82,79,.07)", priceLineVisible: false, lastValueVisible: false }),
    candle: pc.addCandlestickSeries({ upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN }),
    trend: pc.addLineSeries({ color: GOLD, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }),
    slope: sc.addHistogramSeries({ priceLineVisible: false, priceFormat: { type: "custom", formatter: (x) => x.toFixed(2) + "%" } }),
    eq: eq.addLineSeries({ color: GOLD, lineWidth: 2, title: "策略" }),
    bh: eq.addLineSeries({ color: DIM, lineWidth: 1, lineStyle: 2, title: "持有" }),
  };
  pc.priceScale("hold").applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });
  D.eq = eq;
  const sync = (a, b) => a.timeScale().subscribeVisibleLogicalRangeChange((r) => r && b.timeScale().setVisibleLogicalRange(r));
  sync(pc, sc); sync(sc, pc);
  drawCharts(v, inst);
  const n = v.bars.length;
  pc.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 260), to: n + 3 });
  renderBacktest(v);
  renderOpt(v.optimizations);
  drawSince(v);

  for (const k of ["window", "ema", "buy", "sell", "start"]) $(`#p-${k}`).addEventListener("input", onParamInput);
  $("#p-save").onclick = () => saveParams().catch((e) => toast(e.message));
  $("#p-reset").onclick = () => setParams(inst);
  $("#o-run").onclick = async () => {
    try { await api(`/api/instruments/${sym}/optimize`, { method: "POST" }); const d = await api(`/api/instruments/${sym}`); renderOpt(d.optimizations); }
    catch (e) { toast(e.message); }
  };
  $("#a-save").onclick = async () => {
    await api(`/api/instruments/${sym}`, { method: "PATCH", body: { advice: $("#a-mode").value } });
    toast("提醒设置已保存"); route();
  };
  $("#f-save").onclick = async () => {
    await api(`/api/instruments/${sym}`, { method: "PATCH", body: { full_mode: $("#f-mode").value, full_value: +$("#f-value").value || 0 } });
    toast("满仓定义已保存"); route();
  };
  $("#s-save").onclick = async () => {
    await api(`/api/instruments/${sym}`, { method: "PATCH", body: { name: $("#s-name").value, buy_bps: +$("#s-bbps").value, sell_bps: +$("#s-sbps").value, enabled: $("#s-en").value === "1",
      hold_code: $("#s-hold").value.trim(), hold_unit: $("#s-unit").value.trim() || "股", lot: +$("#s-lot").value || 1 } });
    toast("已保存"); route();
  };
  $("#s-refresh").onclick = async () => { $("#s-refresh").disabled = true; try { const r = await api(`/api/instruments/${sym}/refresh`, { method: "POST" }); toast(`已刷新 ${r.bars} 根日线`); route(); } catch (e) { toast(e.message); $("#s-refresh").disabled = false; } };
  $("#s-del").onclick = async () => { if (confirm(`删除 ${inst.name}？`)) { await api(`/api/instruments/${sym}`, { method: "DELETE" }); location.hash = "#/"; } };
}

/* ---------- add instrument ---------- */
let found = null;
$("#btn-add").onclick = () => { found = null; $("#add-result").innerHTML = ""; $("#add-confirm").disabled = true; $("#dlg-add").showModal(); $("#add-code").focus(); };
$("#add-lookup").onclick = async () => {
  try {
    found = await api(`/api/lookup?code=${encodeURIComponent($("#add-code").value)}`);
    $("#add-result").innerHTML = found.quote
      ? `<p><b>${esc(found.name || found.symbol)}</b> <span class="mono">${px(found.quote.price)}</span> <span class="faint small">${found.provider}:${found.code} · ${found.market}</span></p>`
      : `<p class="down">没有查到行情，检查代码是否正确</p>`;
    $("#add-confirm").disabled = !found.quote;
  } catch (e) { toast(e.message); }
};
$("#add-code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#add-lookup").click(); } });
$("#add-confirm").onclick = async () => {
  $("#add-confirm").disabled = true;
  $("#add-result").insertAdjacentHTML("beforeend", '<p class="dim"><span class="spinner"></span> 下载历史数据…</p>');
  try {
    await api("/api/instruments", { method: "POST", body: { symbol: found.symbol.replace(/^(SH|SZ)/, ""), name: found.name || found.symbol, provider: found.provider, code: found.code, market: found.market, currency: found.currency, unit: found.unit } });
    $("#dlg-add").close(); toast("已添加，建议进入详情页跑一次参数优化"); route();
  } catch (e) { toast(e.message); $("#add-confirm").disabled = false; }
};

/* ---------- router ---------- */
async function route() {
  clearTimeout(D?.poll); D = null;
  const m = location.hash.match(/^#\/s\/(.+)$/);
  try { m ? await detail(decodeURIComponent(m[1])) : await overview(); }
  catch (e) { if (e.message !== "login") $("#view").innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
}
window.addEventListener("hashchange", () => { route(); window.scrollTo(0, 0); });
route();
