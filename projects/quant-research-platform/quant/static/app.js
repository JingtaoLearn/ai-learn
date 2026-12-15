"use strict";
const $ = (s, el = document) => el.querySelector(s);
const ACT = { BUY: "买入", SELL: "卖出", HOLD: "持有", WAIT: "观望" };
const UP = "#f0524f", DOWN = "#1fb57f", GOLD = "#e8b04b", DIM = "#8a8f98", LINE = "#262b34";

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
/* the trend value is the instrument's own operator output: it means something only against its own lines */
function trendBlock(sig) {
  const r = sig.rule, R = Math.max(Math.abs(r.buy), Math.abs(r.sell), Math.abs(sig.slope)) * 1.35 || 1;
  const at = (v) => Math.min(100, Math.max(0, (v + R) / (2 * R) * 100)), b = at(r.buy), s = at(r.sell);
  const zone = sig.slope <= r.sell ? "down" : sig.slope >= r.buy ? "up" : "dim";
  return `<div class="blk"><div class="blk-h"><span>趋势值 <b class="${zone}">${sgn(sig.slope)}</b></span><span class="faint">${esc(sig.rule_label.slice(0, sig.rule_label.indexOf("）") + 1))}</span></div>
    <div class="gauge"><div class="gauge-track">
      <span class="zone sell" style="width:${s}%"></span><span class="zone mid" style="left:${s}%;width:${b - s}%"></span><span class="zone buy" style="width:${100 - b}%"></span>
      <span class="gauge-mark sell" style="left:${s}%"></span><span class="gauge-mark buy" style="left:${b}%"></span>
      <span class="gauge-needle" style="left:${at(sig.slope)}%"></span></div>
    <div class="gauge-labels"><span class="down" style="left:0">卖出区 ≤ ${sgn(r.sell)}</span><span style="left:${(s + b) / 2}%;transform:translateX(-50%)">不动</span><span class="up" style="right:0">≥ ${sgn(r.buy)} 买入区</span></div></div>
    <p class="hint">白线＝今天的趋势值。持有时跌进卖出区就卖，空仓时涨进买入区就买。</p></div>`;
}

/* a slow trend cannot turn on one close: past this distance say how far the trend value is instead of a price */
const farGap = (s, side) => s[`far_${side}`] == null ? "" : `离${side === "buy" ? "买" : "卖"}线还差 ${Math.abs(s[`far_${side}`] - s.slope).toFixed(3)} · 慢速趋势`;
const farTxt = (s, side) => s[`far_${side}`] == null ? "" : `趋势值 ${sgn(s.slope)}，${side === "buy" ? "买" : "卖"}线 ${sgn(s[`far_${side}`])}，还差 ${Math.abs(s[`far_${side}`] - s.slope).toFixed(3)}（慢速趋势）`;
function myTrigger(it) {
  const { signal: s, me } = it, a = me.advice || {}, t = a.trigger;
  if (a.side && !a.dismissed) return `<div class="trigger"><span class="${a.action === "SELL" ? "down" : "up"}">建议${ADV[a.action]}：${why(it.instrument, s, a.action)}</span></div>`;
  if (a.dismissed) return `<div class="trigger"><span class="faint">${adviceView(it).status}</span></div>`;
  if (!t) return `<div class="trigger"><span class="faint">${farGap(s, me.held ? "sell" : "buy") || (me.held ? "趋势值已在卖出区" : "趋势值已在买入区")}</span></div>`;
  const up = t.side === "BUY";
  return `<div class="trigger"><span class="dim">收盘 ${up ? "≥" : "≤"} <b class="${up ? "up" : "down"}">${px(t.price)}</b> ${up ? "提示你买入" : "提示你卖出"}</span><span class="dist ${up ? "up" : "down"}">${pct(t.price / s.close - 1, 2)}</span></div>`;
}

function trigger(sig, unit) {
  if (sig.buy_trigger) return `<div class="trigger"><span class="dim">收盘 ≥ <b class="up">${px(sig.buy_trigger)}</b> 触发买入</span><span class="dist up">${pct(sig.buy_trigger / sig.close - 1, 2)}</span></div>`;
  if (sig.sell_trigger) return `<div class="trigger"><span class="dim">收盘 ≤ <b class="down">${px(sig.sell_trigger)}</b> 触发卖出</span><span class="dist down">${pct(sig.sell_trigger / sig.close - 1, 2)}</span></div>`;
  return `<div class="trigger"><span class="faint">${farGap(sig, sig.position ? "sell" : "buy") || (sig.position ? "趋势值已在卖出区，要先回升再跌破卖线" : "趋势值已在买入区，要先回落再涨过买线")}</span></div>`;
}

function turn(sig, plain) {
  const t = sig.buy_trigger || sig.sell_trigger, up = !!sig.buy_trigger;
  if (!t) return plain ? farTxt(sig, sig.position ? "sell" : "buy") : `<div class="trigger"><span class="faint">${farGap(sig, sig.position ? "sell" : "buy")}</span></div>`;
  const txt = `下个收盘 ${up ? "≥" : "≤"} ${px(t)}（${pct(t / sig.close - 1, 2)}）模型转为${up ? "持有" : "空仓"}`;
  return plain ? txt : `<div class="trigger"><span class="dim">${txt}</span></div>`;
}

function priceBlock(values, dates, close) {
  if (!values || values.length < 2) return "";
  const n = values.length, lo = Math.min(...values), hi = Math.max(...values), iHi = values.indexOf(hi), iLo = values.indexOf(lo);
  const y = (v) => 6 + (1 - (v - lo) / (hi - lo || 1)) * 88;  // % of the box height
  const d = values.map((v, i) => `${i ? "L" : "M"}${(i / (n - 1) * 300).toFixed(1)},${y(v).toFixed(2)}`).join("");
  const c = values.at(-1) >= values[0] ? UP : DOWN;
  const dot = (i, k) => `<span class="spark-dot ${k}" style="left:${i / (n - 1) * 100}%;top:${y(values[i])}%"></span>`;
  const ends = (iHi < iLo ? [[iHi, "up", "高"], [iLo, "down", "低"]] : [[iLo, "down", "低"], [iHi, "up", "高"]])
    .map(([i, k, w]) => `<span>${w} <b class="${k}">${px(values[i])}</b> ${dates[i].slice(5)}</span>`).join("");
  return `<div class="blk"><div class="blk-h"><span>价格 · 近 6 个月 <span class="mono faint">${dates[0].slice(5)} 起</span></span>
      <span>距高点 <b class="${cls(close / hi - 1)}">${pct(close / hi - 1)}</b></span></div>
    <div class="spark"><svg viewBox="0 0 300 100" preserveAspectRatio="none">
      <defs><linearGradient id="g${c.slice(1)}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".28"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
      <path d="${d}L300,100L0,100Z" fill="url(#g${c.slice(1)})"/><path d="${d}" fill="none" stroke="${c}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>
      ${dot(iHi, "up")}${dot(iLo, "down")}</div>
    <div class="spark-ends">${ends}</div></div>`;
}

const seg = (id, opts, cur) => `<input type="hidden" id="${id}" value="${esc(cur)}"><div class="seg" data-for="${id}">${
  opts.map(([v, label]) => `<button type="button" data-v="${esc(v)}" class="${String(v) === String(cur) ? "on" : ""}">${label}</button>`).join("")}</div>`;
function setSeg(id, v) {
  $("#" + id).value = v;
  document.querySelectorAll(`.seg[data-for="${id}"] button`).forEach((b) => b.classList.toggle("on", b.dataset.v === String(v)));
}
/* a section the owner can fold away; the choice is remembered per section id */
const folded = (id) => localStorage.getItem("fold:" + id) === "1";
const foldTitle = (id, title, note) => `<div class="section-title" id="${id}"><h3>${title}</h3><span class="title-side">
  <span class="small faint">${note}</span><button class="sm ghost" data-fold="${id}">${folded(id) ? "展开" : "收起"}</button></span></div>`;
const foldBody = (id, html) => `<div data-fold-body="${id}" ${folded(id) ? "hidden" : ""}>${html}</div>`;
function setFold(id, on) {
  localStorage.setItem("fold:" + id, on ? "1" : "0");
  document.querySelector(`[data-fold-body="${id}"]`).hidden = on;
  document.querySelector(`[data-fold="${id}"]`).textContent = on ? "展开" : "收起";
}
const dock = (items) => `<nav class="dock">${items.map(([id, label]) => `<a data-goto="${id}">${label}</a>`).join("")}</nav>`;
function watchDock() {  /* the last section whose title has scrolled under the header is the current one */
  const links = [...document.querySelectorAll(".dock a")];
  const update = () => {
    let cur = links[0]?.dataset.goto;
    for (const a of links) if ((document.getElementById(a.dataset.goto)?.getBoundingClientRect().top ?? 1e9) <= 140) cur = a.dataset.goto;
    links.forEach((a) => a.classList.toggle("on", a.dataset.goto === cur));
  };
  window.onscroll = links.length ? update : null;
  update();
}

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
    ${priceBlock(item.spark, item.spark_dates, s.close)}
    ${trendBlock(s)}
    ${av.info ? turn(s) : me.tracked ? myTrigger(item) : trigger(s, inst.unit)}
  </article>`;
}

function feedRow(e, names) {
  const d = e.detail;
  let what;
  if (e.kind === "close_alert") what = `⏰ 临近收盘 ${e.action === "BUY" ? '<span class="up">高于买入价</span>' : '<span class="down">低于卖出价</span>'} 现价 ${px(d.price)} / 触发 ${px(d.trigger)}`;
  else if (e.kind === "params") what = `${{ trained: "半年训练换参数", manual: "手动参数", seed: "默认规则" }[d.origin] || "参数更新"} ${esc(d.from)} → <span class="gold">${esc(d.to)}</span>`;
  else what = `<span class="badge ${e.action}">${ACT[e.action]}</span> 收盘 ${px(d.close)}，趋势值 ${sgn(d.slope)}`;
  return `<div class="feed-row"><span class="mono faint small">${e.date.slice(0, 10)}</span><span>${esc(names[e.symbol] || e.symbol)}</span><span>${what}</span></div>`;
}

/* to-do items, written from the user's position; each carries its own buttons */
const tradeBtn = (i, side, date, price, label, signal_date, ghost, qty) =>
  `<button class="sm${ghost ? " ghost" : ""}" data-trade='${esc(JSON.stringify({ sym: i.symbol, name: i.name, unit: i.hold_unit, side, date, price, signal_date, qty }))}'>${label}</button>`;
const fq = (q, unit) => q == null ? "" : `${Number.isInteger(+q) ? (+q).toLocaleString() : (+q).toFixed(2)} ${unit || ""}`.trim();
const money = (v, cur) => v == null ? "—" : `${v < 0 ? "-" : ""}${cur === "USD" ? "$" : "¥"}${Math.abs(Math.round(v)).toLocaleString()}`;
const smoney = (v, cur) => v == null ? "—" : (v > 0 ? "+" : "") + money(v, cur);
const posTxt = (me) => me.ratio != null ? `仓位 ${(me.ratio * 100).toFixed(0)}%` : "";
const pnlTxt = (p) => p == null ? "" : p >= 0 ? `浮盈 ${pct(p)}` : `浮亏 ${pct(-p).replace("+", "")}`;

/* advice -> what the page says; the same text drives to-dos, cards and the detail panel */
const ADV = { BUY: "买入", SELL: "卖出", HOLD: "持有", WAIT: "观望" };
function why(i, s, side) {
  if (s.switch) return `半年训练换了参数（${s.rule_label}）`;
  i = s.rule || i;
  const line = side === "SELL" ? i.sell : i.buy;
  if (side === "SELL" ? s.slope <= line : s.slope >= line) return `趋势值 ${sgn(s.slope)} ${side === "SELL" ? "低于卖线" : "高于买线"} ${sgn(line)}`;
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
  if (a.basis === "info") return { badge: "仅参考", cls: "INFO", info: true };
  if (a.basis === "model") {
    const act = a.action === "BUY" || a.action === "SELL";
    return { badge: `模型${ACT[s.action]}`, cls: act ? s.action : "", todo: act && {
      tone: s.action === "BUY" ? "up" : "down", title: `${i.name}：模型${ACT[s.action]}信号`,
      sub: "还没登记你的持仓。登记后，系统按你的实际情况给建议",
      btns: `<button class="sm" data-state='${esc(JSON.stringify({ sym: i.symbol, name: i.name, unit: u, qty: 0, price: me.price }))}'>登记现状</button>` } };
  }
  const sell0 = a.side === "SELL";
  if (a.dismissed) {
    return { badge: `未跟随${sell0 ? "卖出" : "买入"}`, cls: "",
      status: `你 ${a.skipped_on.slice(5)} 选择不${sell0 ? "卖" : "买"}；之后再${sell0 ? "跌" : "涨"}也不会重复提醒，要等趋势值先回到${sell0 ? "卖线以上、再次下穿" : "买线以下、再次上穿"}时才再提醒`,
      undo: { sym: i.symbol, signal_date: a.skipped_on, action: a.side } };
  }
  if (a.action !== "BUY" && a.action !== "SELL") return { badge: ADV[a.action], cls: "" };
  const sell = a.action === "SELL", verb = sell ? "卖出" : a.topup ? "补仓" : "买入";
  const size = a.qty ? ` ${fq(a.qty, u)}` : "";
  const loss = sell && me.pnl != null && me.pnl < 0 ? "按趋势止损，与成本价无关" : "";
  const ctx = sell ? `你持有${me.pnl != null ? "，" + pnlTxt(me.pnl) : ""}` : a.topup ? posTxt(me) : "你空仓";
  return { badge: verb, cls: a.action, todo: {
    tone: sell ? "down" : "up", title: `${a.new ? "🆕 " : ""}${i.name}：${verb}${size}${a.amount ? `（${money(a.amount, i.currency)}）` : ""}`,
    sub: [ctx, loss, why(i, s, a.action), i.market === "sge" ? "下一交易时段开盘执行" : "下一交易日开盘执行", a.qty ? "" : (sell ? "" : "设置满仓额度后给出数量"), whipsaw(a)].filter(Boolean).join(" · "),
    btns: tradeBtn(i, a.action, null, me.price, sell ? "我已卖出" : "我已买入", s.date, false, a.qty) +
      `<button class="sm ghost" data-skip='${esc(JSON.stringify({ sym: i.symbol, signal_date: s.date, action: a.action }))}'>${sell ? "没卖" : "没买"}</button>` } };
}

function todos(items) {
  return items.filter((x) => x.ready).map((it) => ({ ...adviceView(it).todo, sym: it.instrument.symbol })).filter((t) => t.title);
}

/* the rule's report card: timing value against luck, and what it did in the deepest falls (never vs buy & hold) */
const tv = (x) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%/年`;
function judge(t) {  /* rank among 100 time-shifted copies of the rule's own positions */
  if (t.luck_sd < 1e-6) return ["看不出差别", "dim"];  /* never switched in this window: nothing to rank */
  return t.beat >= 0.95 ? ["高于运气范围", "up"] : t.beat <= 0.05 ? ["低于运气范围", "down"] : ["看不出差别", "dim"];
}
const PANEL = "方法：每个品种只用当时之前的数据、每半年重新选一次参数，再看之后真实发生的结果（样本外）。72 个品种平均：指数/ETF +1.5%/年，个股 +1.0%/年；" +
  "2019 年以来指数 +0.6%/年、个股 -1.4%/年。作用主要是躲开持续深跌，平时常常小亏交易成本。参数是样本外选的，但方法本身（搜索范围、目标）是看过全部历史后设计的。";
const BASIS = { true: "样本外：每半年只用之前的数据选参数，拼接而成", trained: "样本外：每半年只用之前的数据选参数，拼接而成",
  seed: "默认规则（还没启用逐期训练）：规则是看过全部历史后选的，偏乐观", manual: "样本内：你选的参数用全部历史评估，偏乐观" };
const PRICE_INDEX = "指数为价格指数、发布前的历史是回溯计算的；大跌表里不含 ETF 分红（空仓期的现金利息也未计入）。";
function declineRows(ds) {
  if (!ds?.length) return '<p class="note">数据期内没有 25% 以上的下跌。</p>';
  return `<p class="small dim">最深的几次下跌里规则做了什么（看行为，不是收益证据）：</p>
    <div class="xscroll"><table class="metrics"><thead><tr><th>大跌（高点 → 低点）</th><th>同期市场跌幅（背景）</th><th>按规则进出</th><th>连同反弹到下一个高点：市场 / 规则</th></tr></thead><tbody>
    ${ds.map((d) => `<tr><td>${d.peak} → ${d.trough}</td><td class="down">${pct(d.fall, 0)}</td><td class="${cls(d.rule_fall)}">${d.rule_fall === 0 ? "全程空仓" : pct(d.rule_fall, 0)}</td>
      <td>${pct(d.cycle, 0)} / <b class="${cls(d.rule_cycle - d.cycle)}">${pct(d.rule_cycle, 0)}</b> <span class="faint small">${d.rebound ? `至 ${d.rebound.slice(0, 7)}` : "高点未确认，算至今"}</span></td></tr>`).join("")}</tbody></table></div>`;
}
const EXPLAIN = "择时贡献＝在规则持有的那些日子里多赚（或少亏）的部分：对照是「同样的平均仓位、但不择时」，已扣成本；不依赖某个买入日，但取决于样本里有哪些年份（例如是否包含 2008）。" +
  "运气范围＝把规则自己的持仓节奏在时间上平移 100 次的结果；胜过 95 次以上才算高于运气。";
function evalBody(ev, i, note = true) {
  const t = ev?.timing;
  if (!t) return '<p class="note">历史数据不足两年，暂不评估。</p>';
  const [word, c] = judge(t);
  return `<div class="sc-cols">
      <div><label>择时贡献（${t.from.slice(0, 4)} 起）</label><b class="${cls(t.value)}">${tv(t.value)}</b> <span class="${c}">${word}</span>
        <div class="small faint">胜过 ${Math.round(t.beat * 100)}/100 次运气平移</div></div>
      <div><label>${ev.recent ? `${ev.recent.from.slice(0, 4)} 年起（不含 2008）` : "运气范围"}</label>${ev.recent
        ? `<b class="${cls(ev.recent.value)}">${tv(ev.recent.value)}</b> <span class="${judge(ev.recent)[1]}">${judge(ev.recent)[0]}</span>`
        : `<span>${tv(t.luck_mean)}，上下约 ${(t.luck_sd * 100).toFixed(1)} 个点</span>`}</div>
      <div><label>持仓时间 · 交易</label><span>${pct(t.exposure, 0).replace("+", "")} · ${t.trades_per_year.toFixed(1)} 次/年</span></div></div>
    ${declineRows(ev.declines)}
    ${note ? `<p class="note">${EXPLAIN}${PANEL}${i.unit === "点" ? PRICE_INDEX : ""}${i.symbol === "000510" ? "中证A500 指数 2024 年发布，之前为回溯数据。" : ""}</p>` : ""}`;
}
function scorecard(items) {
  const rows = items.filter((x) => x.ready && x.evaluation);
  return rows.map(({ instrument: i, evaluation: ev }) => {
    const t = ev.timing, r = ev.recent, worst = (ev.declines || []).slice().sort((a, b) => a.fall - b.fall)[0];
    return `<details class="sc-row"><summary>
        <span class="sc-n">${esc(i.name)}</span>
        <span class="sc-v">${t ? `${tv(t.value)} <span class="${judge(t)[1]}">${judge(t)[0]}</span>${r ? ` · 2010 起 ${tv(r.value)}` : ""}` : "—"}</span>
        <span class="small dim">${worst ? `最深 ${pct(worst.fall, 0)}，含反弹：市场 ${pct(worst.cycle, 0)} / 规则 ${pct(worst.rule_cycle, 0)}` : ""}</span>
        <span class="chip">${i.advice ? "提醒买卖" : "仅参考"}</span></summary>
      ${evalBody(ev, i, false)}
      <p class="small faint">${BASIS[ev.oos ? "trained" : ev.origin]} · <a class="gold" href="#/s/${encodeURIComponent(i.symbol)}">看详情 →</a></p></details>`;
  }).join("") + `<p class="note">点一行展开。${EXPLAIN}${PANEL}${PRICE_INDEX}是否提醒买卖由你在每个标的的设置里决定。</p>`;
}

/* since you started tracking: your real result vs following the signals vs holding still */
function sinceTotals(items) {
  const rows = items.filter((x) => x.ready && x.instrument.advice && x.me.since && x.me.since.days > 0);
  if (!rows.length) return "";
  const sum = (k) => rows.reduce((a, x) => a + x.me.since[k].pnl * x.me.fx, 0);
  const act = sum("actual"), fol = sum("follow");  // follow = the model's own positions at each date (trained: the parameters it had then)
  return `<div class="since"><label>自登记以来（提醒买卖的 ${rows.length} 个标的）</label>
    <div><span>你的实际</span><b class="${cls(act)}">${smoney(act)}</b></div>
    <div><span>完全跟随模型（按当时参数）</span><b class="${cls(fol)}">${smoney(fol)}</b></div></div>`;
}

/* whole portfolio in CNY, then one row per position */
function holdStats(sum) {
  const cap = sum.total_capital;
  const stat = (label, val, c = "") => `<div class="pstat"><label>${label}</label><b class="${c}">${val}</b></div>`;
  return `<div class="pstats">
      ${stat("持仓市值", money(sum.value))}
      ${stat("浮动盈亏", sum.cost ? `${smoney(sum.pnl)} <small>${pct(sum.pnl_pct)}</small>` : "—", cls(sum.pnl))}
      ${stat("已实现盈亏", sum.realized ? smoney(sum.realized) : "—", cls(sum.realized))}
      ${cap ? stat("总资金 / 已投入", `${money(cap)} <small>${pct(sum.invested, 0).replace("+", "")}</small>`) : ""}
    </div>`;
}

function holdingsTable(items) {
  const rows = items.filter((x) => x.ready && myHeld(x));
  if (!rows.length) return '<div class="empty">当前没有持仓</div>';
  const sized = rows.some(({ me }) => me.ratio != null && Math.abs(me.ratio - 1) > 0.005);
  return `<table class="metrics hold${sized ? "" : " nosize"}"><thead><tr><th>标的</th><th>数量</th>${sized ? "<th>仓位</th>" : ""}<th>市值</th><th>成本价</th><th>盈亏</th></tr></thead><tbody>
    ${rows.map(({ instrument: i, me }) => `<tr data-href="#/s/${encodeURIComponent(i.symbol)}"><td class="h-name">${esc(i.name)}${me.tracked ? "" : ' <span class="chip">按模型</span>'}</td>
        <td class="h-qty" data-label="数量">${me.qty ? fq(me.qty, i.hold_unit) : "—"}</td>
        ${sized ? `<td class="h-ratio" data-label="仓位">${me.ratio != null ? (me.ratio * 100).toFixed(0) + "%" : "—"}</td>` : ""}
        <td class="h-val" data-label="市值">${me.value ? money(me.value, i.currency) : "—"}</td>
        <td class="h-cost" data-label="成本价">${me.avg_cost ? px(me.avg_cost) : "—"}</td>
        <td class="h-pnl ${cls(me.pnl)}">${me.pnl != null ? pct(me.pnl) : "—"}</td></tr>`).join("")}</tbody></table>`;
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
  const routine = (e) => e.kind === "signal" && (e.action === "HOLD" || e.action === "WAIT");
  const log = events.filter((e) => !routine(e)).slice(0, 20);
  view.innerHTML = `
    <section class="verdict" id="sec-todo">
      <div><div class="eyebrow">${latest} 收盘 · ${tracked ? "按你的真实持仓" : "按模型仓位"}</div>
        <h1>${list.length ? `你有 <em>${list.length}</em> 件事要处理` : "今天不用操作"}</h1>
        <p>${list.length ? "执行了就点确认、没执行就点「没买 / 没卖」，之后的提醒都按你的真实仓位来。"
          : `持有 ${held.length} 个${ready.length > held.length ? ` · 只观察 ${ready.length - held.length} 个` : ""}。`}</p></div>
    </section>
    ${list.length ? `<section class="todo">${list.map((t, k) => `<div class="todo-item ${t.tone}" style="animation-delay:${k * 70}ms">
      <div class="todo-text" data-href="#/s/${encodeURIComponent(t.sym)}"><b>${esc(t.title)}</b><div class="small dim">${esc(t.sub)}</div></div>
      <div class="todo-btns">${t.btns}</div></div>`).join("")}</section>` : ""}
    ${tracked ? "" : `<p class="note onboard">💡 还没登记你的真实持仓，下面暂按模型仓位展示。进入每个标的点「登记现状」，直接填你现在持有多少、相当于几成仓位，之后所有提醒都按你的实际仓位。</p>`}
    <div class="section-title" id="sec-hold"><h3>我的持仓</h3><span class="small faint">点行进入详情</span></div>
    <section class="panel">${holdStats(summary)}${holdingsTable(items)}
      <p class="note">美元资产按 1 USD = ${summary.fx_usdcny.toFixed(4)} CNY 折算。<button class="sm ghost" id="set-capital">${summary.total_capital ? "修改总资金" : "设置总资金"}</button></p></section>
    <div class="section-title" id="sec-watch"><h3>信号</h3><span class="small faint">每个标的离下一次信号多远</span></div>
    <section class="grid">${items.map(card).join("")}</section>
    <div class="section-title" id="sec-trades"><h3>我的交易</h3><span class="small faint">你确认过的真实买卖</span></div>
    <section class="panel">${myTrades(items)}</section>
    ${foldTitle("sec-evidence", "证据", "趋势规则帮了多少、大跌时躲掉多少")}
    ${foldBody("sec-evidence", `<section class="panel">${sinceTotals(items)}${scorecard(items)}</section>`)}
    <div class="section-title" id="sec-log"><h3>信号日志</h3><span class="small faint">买卖 · 预警 · 参数</span></div>
    <section class="feed">${log.length ? log.map((e) => feedRow(e, names)).join("") : '<div class="empty">暂无买卖信号</div>'}</section>
    ${dock([["sec-todo", list.length ? `待办 ${list.length}` : "今日"], ["sec-hold", "持仓"], ["sec-watch", "信号"], ["sec-trades", "交易"], ["sec-evidence", "证据"]])}`;
  watchDock();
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
  if (sb) {
    setSeg(sb.parentElement.dataset.for, sb.dataset.v);
    if (sb.parentElement.dataset.for === "a-mode") {
      const on = sb.dataset.v === "1";
      if (on && !confirm(adviceOnText(D.v))) return setSeg("a-mode", "0");
      await api(`/api/instruments/${encodeURIComponent(D.sym)}`, { method: "PATCH", body: { advice: on } });
      toast(on ? "已开启买卖提醒" : "已改为仅参考"); route();
    }
    return;
  }
  const t = e.target.closest("[data-trade],[data-state],[data-skip],[data-unskip],[data-del-trade],[data-href],[data-goto],[data-fold]");
  if (!t) return;
  e.stopPropagation();
  if (t.dataset.fold) return setFold(t.dataset.fold, !folded(t.dataset.fold));
  if (t.dataset.goto) {
    if (folded(t.dataset.goto)) setFold(t.dataset.goto, false);  // jumping to a folded section opens it
    return $("#" + t.dataset.goto)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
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
  layout: { background: { color: "transparent" }, textColor: DIM, fontFamily: "JetBrains Mono, monospace", fontSize: 11, attributionLogo: false },
  grid: { vertLines: { color: "rgba(38,43,52,.5)" }, horzLines: { color: "rgba(38,43,52,.5)" } },
  rightPriceScale: { borderColor: LINE }, timeScale: { borderColor: LINE },
  crosshair: { mode: 1 }, localization: { locale: "zh-CN", timeFormatter: (t) => typeof t === "string" ? t
    : `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}` },
});

let D = null; // current detail state
// fixed 0..1 range: marker margins would otherwise squeeze (even invert) the lane bar
const laneOpts = { priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 1 } }),
  priceFormat: { type: "custom", formatter: () => "" } };

/* the model's position as a lane under the price: held stretches with entry/exit price and the trade's result,
   flat stretches with how far the price moved meanwhile (fell = avoided, rose = missed); fills are next-day opens */
function drawLane(v) {
  const { bars, position: pos, start_index: si } = v, n = bars.length;
  const held = (i) => i >= si && i > 0 && !!pos[i - 1];
  D.series.lane.setData(bars.map((b, i) => ({ time: b[0], value: 1,
    color: i < si ? "rgba(0,0,0,0)" : held(i) ? "rgba(240,82,79,.72)" : "rgba(138,143,152,.28)" })));
  D.series.laneTop.setData(bars.map((b) => ({ time: b[0], value: 1.35 })));
  D.series.laneLow.setData(bars.map((b) => ({ time: b[0], value: 0 })));
  const m = [];  // [bar index, marker]
  for (let a = si; a < n;) {
    let b = a;
    while (b + 1 < n && held(b + 1) === held(a)) b++;
    const end = b + 1 < n ? bars[b + 1][1] : bars[n - 1][4], move = end / bars[a][1] - 1, open = b + 1 >= n;
    const mid = (a + b) >> 1, tone = move >= 0 ? UP : DOWN;
    if (held(a)) {
      m.push([a, { time: bars[a][0], position: "aboveBar", color: UP, shape: "arrowDown", size: 1, text: `买 ${px(bars[a][1])}` }]);
      if (!open) m.push([b + 1, { time: bars[b + 1][0], position: "aboveBar", color: tone, shape: "arrowDown", size: 1, text: `卖 ${px(end)} ${pct(move)}` }]);
      else m.push([mid, { time: bars[mid][0], position: "belowBar", color: tone, shape: "circle", size: 0.6, text: `持有至今 ${pct(move)}`, keep: true }]);
    } else if (b > a || open) {
      m.push([mid, { time: bars[mid][0], position: "belowBar", color: tone, shape: "circle", size: 0.6, keep: open,
        text: `空仓${open ? "至今" : ""} ${pct(move)}${move < 0 ? " 躲过" : " 踏空"}` }]);
    }
    a = b + 1;
  }
  (v.rules_at || []).forEach(([a, label], k) => {
    if (k && label !== v.rules_at[k - 1][1] && a + 1 < n) m.push([a + 1, { time: bars[a + 1][0], position: "belowBar", color: GOLD, shape: "square", size: 0.5, text: "换参" }]);
  });
  if (n > 1 && pos[n - 1] !== pos[n - 2]) m.push([n - 1, { time: bars[n - 1][0], position: "aboveBar", color: GOLD, shape: "circle", size: 1, text: `明日开盘${pos[n - 1] ? "买入" : "卖出"}` }]);
  D.laneMarks = m.sort((x, y) => x[0] - y[0]);
  labelLane();
}

/* labels only where they fit at the current zoom: crowded ones keep the arrow (flat dots go), details come back on zoom or hover */
function labelLane() {
  const r = D.pc.timeScale().getVisibleLogicalRange(), w = $("#c-lane").clientWidth - 74;
  const gap = r ? 120 / (w / Math.max(r.to - r.from, 1)) : 0, last = {};
  const out = [];
  for (const [k, { keep, ...mk }] of D.laneMarks) {  // where things stand now (keep) is always labelled
    const room = keep || last[mk.position] == null || k - last[mk.position] >= gap;
    if (room) last[mk.position] = k;
    if (room) out.push(mk);
    else if (mk.shape !== "circle") out.push({ ...mk, text: "" });
  }
  D.series.laneLow.setMarkers(out.filter((mk) => mk.position !== "aboveBar"));
  D.series.laneTop.setMarkers(out.filter((mk) => mk.position === "aboveBar"));
}

/* the bar under the mouse (or the latest) in words: never a value read off an arbitrary mouse height */
function showBar(k) {
  const v = D.cur, b = v.bars[k], prev = v.bars[k - 1], chg = prev ? b[4] / prev[4] - 1 : null;
  const ra = (v.rules_at || []).filter(([a]) => a < k).at(-1);
  const state = k < v.start_index ? "" : ` · 模型${k > 0 && v.position[k - 1] ? "持有" : "空仓"}${ra ? `（${esc(ra[1])}）` : ""}`;
  $("#bar-info").innerHTML = `<b>${b[0]}</b> 开 ${px(b[1])} 高 ${px(b[2])} 低 ${px(b[3])} 收 <b class="${cls(chg)}">${px(b[4])}</b>`
    + `${chg == null ? "" : ` <span class="${cls(chg)}">${pct(chg, 2)}</span>`}　<span class="gold">趋势 ${v.trend[k] == null ? "—" : px(v.trend[k])}</span>`
    + `　趋势值 ${v.slope[k] == null ? "—" : sgn(v.slope[k])}${state}`;
}

function drawCharts(v, p) {
  const dates = v.bars.map((b) => b[0]);
  const s = D.series;
  s.candle.setData(v.bars.map((b) => ({ time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] })));
  s.trend.setData(dates.map((t, i) => v.trend[i] == null ? { time: t } : { time: t, value: v.trend[i] }));
  drawLane(v);
  const known = new Set(dates);
  const mine = (D.v.me ? D.v.me.trades : []).filter((t) => known.has(t.date)).map((t) => ({ time: t.date, position: t.side === "SELL" ? "aboveBar" : "belowBar",
    color: GOLD, size: 1.5, shape: t.side === "INIT" ? "circle" : "square", text: { BUY: "我买", SELL: "我卖", INIT: "登记" }[t.side] }));
  s.candle.setMarkers(mine);
  D.cur = v;
  D.idx = new Map(dates.map((d, i) => [d, i]));
  showBar(v.bars.length - 1);
  s.slope.setData(dates.map((t, i) => v.slope[i] == null ? { time: t } : { time: t, value: v.slope[i], color: v.slope[i] >= 0 ? "rgba(240,82,79,.6)" : "rgba(31,181,127,.6)" }));
  (D.lines || []).forEach((l) => s.slope.removePriceLine(l));
  D.lines = [
    s.slope.createPriceLine({ price: p.buy, color: UP, lineWidth: 1, lineStyle: 2, title: "买线" }),
    s.slope.createPriceLine({ price: p.sell, color: DOWN, lineWidth: 1, lineStyle: 2, title: "卖线" }),
  ];
  drawGate(v);
  const bt = v.backtest;
  s.eq.setData(bt.dates.map((t, i) => ({ time: t, value: bt.equity[i] })));
  D.eq.timeScale().fitContent();
}

/* the price a steady path must reach by each coming trading day to flip the signal; a flat price flips on flat_day */
function drawGate(v) {
  const t = v.threshold, sec = $("#sec-gate");
  const close = v.bars.at(-1)[4], sell = t?.side === "sell", tone = sell ? DOWN : UP;
  const lad = (t?.ladder || []).filter(([, p]) => sell ? p >= close * 0.55 : p <= close * 1.6);  // beyond: not a real-world move
  sec.hidden = !lad.length;
  if (sec.hidden) return;
  const past = v.bars.slice(-120), P = past.map((b) => b[4]);
  const end = t.flat_day || t.ladder.at(-1)[0];
  const el = $("#c-gate"), W = el.clientWidth, H = el.clientHeight, L = 8, R = 58, T = 12, B = 22;
  let lo = Math.min(...P, ...lad.map((r) => r[1])), hi = Math.max(...P, ...lad.map((r) => r[1]));
  const pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
  const x = (i) => L + (i + P.length - 1) / (P.length - 1 + end) * (W - L - R);  // i: 0 = today, past < 0
  const y = (p) => T + (1 - (p - lo) / (hi - lo)) * (H - T - B);
  const pts = (rows) => rows.map(([i, p]) => `${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(" ");
  const edge = t.flat_day ? [...lad, [t.flat_day, close]] : lad;
  const base = y(sell ? lo : hi);
  const mag = 10 ** Math.floor(Math.log10((hi - lo) / 4)), ticks = mag * ([1, 2, 5].find((k) => (hi - lo) / (k * mag) <= 6) || 10);
  const grid = [];
  for (let p = Math.ceil(lo / ticks) * ticks; p <= hi; p += ticks) grid.push(p);
  const dec = Math.max(0, -Math.floor(Math.log10(ticks))), fp = (p) => p.toFixed(dec);
  const placed = [];
  const dot = (i, p, label, up) => {
    const lx = x(i) + (i === end ? -7 : 7), hit = (yy) => placed.some(([px_, py]) => Math.abs(px_ - lx) < 90 && Math.abs(py - yy) < 15);
    let ly = y(p) + (up ? -8 : 15);
    if (hit(ly)) ly = y(p) + (up ? 15 : -8);  // flip to the other side of the dot
    placed.push([lx, ly]);
    return `<circle cx="${x(i)}" cy="${y(p)}" r="4" fill="${tone}" stroke="var(--ink-2)" stroke-width="2"/>`
      + `<text x="${lx}" y="${ly}" ${i === end ? 'text-anchor="end"' : ""} class="gate-lbl">${label}</text>`;
  };
  const lp = (p) => p.toFixed(p >= 1000 ? 0 : p >= 100 ? 1 : 2), days = (W < 560 ? [20] : [20, 40, 60]).filter((n) => n < end);
  const marks = days.map((n) => lad.find((r) => r[0] === n)).filter(Boolean).map(([n, p]) => dot(n, p, `${n} 天 ${lp(p)}`, !sell)).join("");
  el.innerHTML = `<svg width="${W}" height="${H}">
    ${grid.map((p) => `<line x1="${L}" x2="${W - R}" y1="${y(p)}" y2="${y(p)}" class="gate-grid"/><text x="${W - R + 6}" y="${y(p) + 4}" class="gate-ax">${fp(p)}</text>`).join("")}
    <path d="M${x(edge[0][0])},${base}L${edge.map(([n, p]) => `${x(n).toFixed(1)},${y(p).toFixed(1)}`).join("L")}L${x(end)},${base}Z" fill="${tone}" fill-opacity=".14"/>
    <polyline points="${pts(lad)}" fill="none" stroke="${tone}" stroke-width="2"/>
    <polyline points="${pts(P.map((p, k) => [k - P.length + 1, p]))}" fill="none" stroke="${DIM}" stroke-width="1.6"/>
    <line x1="${x(0)}" x2="${x(end)}" y1="${y(close)}" y2="${y(close)}" stroke="${DIM}" stroke-dasharray="3 4"/>
    <circle cx="${x(0)}" cy="${y(close)}" r="3.5" fill="var(--text)"/>
    ${marks}${t.flat_day ? dot(t.flat_day, close, `不动 第 ${t.flat_day} 天`, sell) : ""}
    <text x="${x(end * 0.62)}" y="${sell ? base - 10 : base + 18}" text-anchor="middle" class="gate-zone" fill="${tone}">${sell ? "卖出区" : "买入区"}</text>
    <text x="${x(-P.length + 1)}" y="${H - 6}" class="gate-ax">${past[0][0].slice(5)}</text>
    <text x="${x(0)}" y="${H - 6}" text-anchor="middle" class="gate-ax">今天</text>
    ${days.map((n) => `<text x="${x(n)}" y="${H - 6}" text-anchor="middle" class="gate-ax">+${n}</text>`).join("")}
    <text x="${x(end)}" y="${H - 6}" text-anchor="middle" class="gate-ax">+${end}</text>
    <g class="gate-hover" visibility="hidden"><line y1="${T}" y2="${H - B}" stroke="${DIM}"/><circle r="4" fill="${tone}"/><text class="gate-lbl"/></g>
    <rect x="${x(1)}" y="0" width="${x(end) - x(1)}" height="${H}" fill="transparent"/></svg>`;
  $("#gate-h").textContent = sell ? "卖出门槛" : "买入门槛";
  const g = el.querySelector(".gate-hover"), [ln, c, tx] = g.children;
  el.querySelector("rect").onmousemove = (e) => {
    const r = el.getBoundingClientRect(), n = Math.round((e.clientX - r.left - L) / (W - L - R) * (P.length - 1 + end) - P.length + 1);
    const row = t.ladder.find((q) => q[0] === n);
    g.setAttribute("visibility", row ? "visible" : "hidden");
    if (!row) return;
    ln.setAttribute("x1", x(n)); ln.setAttribute("x2", x(n));
    c.setAttribute("cx", x(n)); c.setAttribute("cy", y(Math.min(Math.max(row[1], lo), hi)));
    tx.setAttribute("x", x(n) + (x(n) > W * 0.7 ? -8 : 8)); tx.setAttribute("y", T + 12);
    tx.setAttribute("text-anchor", x(n) > W * 0.7 ? "end" : "start");
    tx.textContent = `${n} 天内到 ${lp(row[1])}（${pct(row[1] / close - 1)}）`;
  };
  el.querySelector("rect").onmouseleave = () => g.setAttribute("visibility", "hidden");
}

function metricsTable(rows) {
  const keys = [["total_return", "累计收益", pct], ["cagr", "年化收益", pct], ["max_drawdown", "最大回撤", pct], ["sharpe", "夏普比率", (v) => v.toFixed(2)], ["volatility", "年化波动", pct]];
  return `<table class="metrics"><thead><tr><th></th>${rows.map((r) => `<th>${r[0]}</th>`).join("")}</tr></thead><tbody>
    ${keys.map(([k, label, f]) => {
      const vals = rows.map((r) => r[1]?.[k]);
      const best = k === "volatility" || rows.length < 2 ? null : Math.max(...vals.filter((x) => x != null));
      return `<tr><td>${label}</td>${vals.map((x) => `<td class="${x === best && rows.length > 1 ? "gold" : ""}">${x == null ? "—" : f(x)}</td>`).join("")}</tr>`;
    }).join("")}</tbody></table>`;
}

function renderBacktest(v) {
  const st = v.backtest.strategy;
  $("#bt").innerHTML = metricsTable([["趋势策略", st]]) +
    `<p class="note">自 <b>${v.backtest.dates[0]}</b> 起回测 · 完成 <b>${st.trades}</b> 笔交易 · 胜率 <b>${st.win_rate == null ? "—" : pct(st.win_rate, 0).replace("+", "")}</b> · 持仓时间占比 <b>${pct(st.exposure, 0).replace("+", "")}</b>。收盘出信号、次日开盘成交，已扣除买卖成本。</p>`;
  const tr = v.backtest.trades.slice().reverse();
  const leg = (d, p) => `${d}<div class="faint small">@ ${px(p)}</div>`;
  $("#trades").innerHTML = tr.length ? `<table class="metrics"><thead><tr><th>买入</th><th>卖出</th><th>收益</th></tr></thead><tbody>
    ${tr.map((t) => `<tr><td>${leg(t.entry_date, t.entry)}</td><td>${t.open ? `<span class="gold">持有中</span><div class="faint small">现价 ${px(t.exit)}</div>` : leg(t.exit_date, t.exit)}</td><td class="${cls(t.return)}">${pct(t.return)}</td></tr>`).join("")}</tbody></table>`
    : '<div class="empty">回测期内无交易</div>';
}

function paramValues() {
  const op = $("#p-op").value, spec = D.v.operators.find((o) => o.name === op);
  return { operator: op, op_params: Object.fromEntries(spec.params.map((k) => [k, +$(`#p-${k}`).value])), buy: +$("#p-buy").value, sell: +$("#p-sell").value };
}

function setParams(r) {
  $("#p-op").value = r.operator;
  for (const [k, v] of Object.entries(r.op_params)) $(`#p-${k}`).value = v;
  $("#p-buy").value = r.buy; $("#p-sell").value = r.sell;
  onParamInput();
}

function onParamInput() {
  const p = paramValues(), r = D.v.signal.rule;
  const dirty = JSON.stringify(p) !== JSON.stringify({ ...r, op_params: Object.fromEntries(Object.keys(p.op_params).map((k) => [k, r.op_params[k]])) });
  $("#p-state").className = "chip" + (dirty ? " dirty" : "");
  $("#p-state").textContent = dirty ? "预览中 · 未保存" : "当前生效参数";
  $("#p-save").disabled = !dirty;
  clearTimeout(D.deb);
  D.deb = setTimeout(async () => {
    if (!(Object.values(p.op_params).every((x) => x >= 1) && p.buy >= p.sell)) return;
    try {
      const v = await api(`/api/instruments/${D.sym}/preview`, { method: "POST", body: p });
      drawCharts({ ...D.v, ...v }, p);
      renderBacktest(v);
      renderEval(v.evaluation, dirty);
    } catch (e) { toast(e.message); }
  }, 300);
}

async function saveParams() {
  if (!confirm("保存后这个标的锁定为你的手动参数：半年训练不再自动更新它，成绩单是样本内的（偏乐观）。可在「训练」里随时恢复逐期训练。确定保存？")) return;
  await api(`/api/instruments/${D.sym}`, { method: "PATCH", body: { rule: paramValues() } });
  toast("已保存为手动参数（已锁定）");
  route();
}

function renderEval(ev, trial) {
  $("#eval").innerHTML = `<p class="small dim">${trial ? "试算参数（样本内，偏乐观）" : BASIS[ev?.oos ? "trained" : ev?.origin] || ""}</p>` + evalBody(ev, D.inst);
}

/* the instrument's own walk-forward: what it picked each half-year and how that did afterwards */
function trainingPanel(v) {
  const t = v.training, i = v.instrument;
  if (t.status === "none") return `<p class="note">${t.running ? '<span class="spinner"></span> 正在训练…' : `历史不足（需要约 ${Math.round((t.method.warmup + 756) / 252)} 年数据），暂用默认规则。`}</p>`;
  const flip = t.position_trained !== t.position_now ? `模型仓位会由${t.position_now ? "持有" : "空仓"}变为${t.position_trained ? "持有" : "空仓"}` : `模型仓位不变（${t.position_now ? "持有" : "空仓"}）`;
  const head = t.status === "trained"
    ? `<p>按逐期训练运行。当前参数：<b class="gold">${esc(t.latest_label)}</b>　<span class="small faint">${t.created_at.slice(0, 10)} 训练，数据截至 ${t.data_end}；6 月、12 月最后一个交易日收盘后重训，当晚通知，次日开盘执行</span></p>`
    : `<div class="todo-item"><div class="todo-text"><b>${t.origin === "manual" ? "你锁定了手动参数" : "训练结果待启用"}：最新选出 ${esc(t.latest_label)}</b>
        <div class="small dim">启用后改按逐期训练的参数运行，${flip}。启用前，信号仍按现在的参数（${esc(v.signal.rule_label)}）。</div></div>
        <div class="todo-btns"><button class="sm" id="t-use">${t.origin === "manual" ? "启用逐期训练（放弃手动参数）" : "启用"}</button></div></div>`;
  const rows = t.periods.slice().reverse().map((p, k, arr) => {
    const changed = k + 1 < arr.length && arr[k + 1].label !== p.label;
    return `<tr><td>${p.half.replace("-01", " 上半年").replace("-07", " 下半年")}</td><td class="${changed ? "gold" : ""}">${esc(p.label)}</td>
      <td>${p.next ? "下一交易日起" : `${p.held_days}/${p.days} 天`}</td><td class="${cls(p.timing)}">${p.timing == null ? "—" : pct(p.timing, 1)}</td>
      <td>${p.forced ? "是" : ""}</td></tr>`;
  }).join("");
  return `${head}
    <h4 style="margin-top:12px">样本外成绩单（${t.card.timing ? t.card.timing.from.slice(0, 4) : ""} 年至今，每半年只用之前的数据选参数）</h4>${evalBody(t.card, i)}
    <h4 style="margin-top:14px">每半年选了什么</h4>
    <div class="tbl-wrap xscroll"><table class="metrics"><thead><tr><th>半年</th><th>选出的参数（金色＝换了参数）</th><th>持有天数</th><th>该半年择时贡献（未年化）</th><th>换参引起交易</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="note">方法（${t.method.frozen} 冻结）：在拟合算子 × 窗口 × 平滑 × 买线 × 卖线的网格里，用截至当时的全部历史，选「相邻参数平均后」择时贡献最高的一组；搜索范围、目标和节奏都固定，改动会记录日期。
      ${i.symbol === "000510" ? "中证A500 指数 2024 年发布，之前为回溯数据，选股名单带有后见之明。" : ""}
      <button class="sm ghost" id="t-run" ${t.running ? "disabled" : ""}>${t.running ? "训练中…" : "重新训练（按同一时间表重放）"}</button></p>`;
}

/* turning advice on mid-regime: say exactly what the first instruction will be */
function adviceOnText(v) {
  const { signal: s, me, instrument: i } = v, at = (d) => v.bars.find((b) => b[0] === d)?.[4], lvl = i.unit === "点" ? "指数" : "收盘";
  if (me.tracked && me.held && !s.position) {
    const d = s.sell_cross;
    return `开启后会立即建议你卖出 ${fq(me.qty, i.hold_unit)}：模型${d ? ` ${d}（${lvl} ${px(at(d))}）起` : ""}已空仓，现在${lvl} ${px(s.close)}。`
      + `${s.buy_trigger ? `之后收盘 ≥ ${px(s.buy_trigger)} 会再提示买回。` : `买回要等趋势值回到买线 ${sgn(i.buy)} 以上。`}`
      + `\n规则卖出时通常已从高点跌了一段；这是按规则执行，不是预测还会跌。慢速趋势一年约交易一次，价值在躲开持续深跌，不是每次都对。确定开启？`;
  }
  if (me.tracked && !me.held && s.position) {
    const d = s.buy_cross;
    return `开启后会立即建议你买入：模型${d ? ` ${d}（${lvl} ${px(at(d))}）起` : ""}已持有，现在${lvl} ${px(s.close)}。确定开启？`;
  }
  return "开启后，模型的买卖信号会作为提醒推送给你，并在收盘前预警。确定开启？";
}

function sincePanel(v) {
  const { instrument: i, me } = v, x = me.since;
  if (!x) return "";
  if (!x.days) return `<section class="panel"><h4>你的实际 vs 跟随策略</h4><p class="note">从 ${x.start} 开始对比。登记后每过一个交易日更新一次。</p></section>`;
  const cell = (label, r) => `<div class="pstat"><label>${label}</label><b class="${cls(r.pnl)}">${smoney(r.pnl, i.currency)}</b> <small class="${cls(r.pct)}">${pct(r.pct)}</small></div>`;
  const diff = x.actual.pnl - x.follow.pnl;
  const verdict = Math.abs(diff) < x.capital * 0.002 ? "你的操作和策略基本一致。"
    : diff > 0 ? `你没完全跟随策略，结果比跟随<b class="up">多赚 ${money(diff, i.currency)}</b>。`
    : `如果完全跟随策略，会比你现在<b class="up">多赚 ${money(-diff, i.currency)}</b>。`;
  return `<section class="panel" id="sec-since"><h4>你的实际 vs 跟随策略</h4>
    <div class="pstats">${cell("你的实际", x.actual)}${cell(D.v.oos ? "完全跟随模型（按当时参数）" : "完全跟随模型（按当前参数回算）", x.follow)}</div>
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
  ch.timeScale().fitContent();
}

function myPanel(v) {
  const { instrument: i, signal: s, me } = v, u = i.hold_unit, av = adviceView(v), a = me.advice || {};
  const status = !me.tracked ? "还没有登记你在这个标的上的持仓，下面按模型信号提示。点「登记现状」直接填你现在持有多少。"
    : me.held ? `持有 <b>${fq(me.qty, u)}</b>${me.ratio != null ? `（仓位 ${(me.ratio * 100).toFixed(0)}%）` : ""}，成本价 ${px(me.avg_cost)}，市值 <b>${money(me.value, i.currency)}</b>，<b class="${cls(me.pnl)}">${pnlTxt(me.pnl)}</b>，${me.opened} 起持有。`
    : "你目前空仓。";
  const t = a.trigger;
  const next = t ? `下一个提醒：收盘${t.side === "SELL" ? "≤" : "≥"} <b>${px(t.price)}</b>（${pct(t.price / s.close - 1, 2)}）时提示你${t.side === "SELL" ? "卖出" : "买入"}。`
    : farTxt(s, me.held ? "sell" : "buy") ? farTxt(s, me.held ? "sell" : "buy") + "。" : "";
  const advice = av.info ? `<p class="note">ℹ️ 仅参考（你没有开启买卖提醒，可在下方设置里开启）。模型${s.position ? "持有" : "空仓"}${turn(s, true) ? "；" + turn(s, true) : ""}。</p>`
    : av.todo ? `<div class="todo-item ${av.todo.tone}"><div class="todo-text"><b>${esc(av.todo.title)}</b><div class="small dim">${esc(av.todo.sub)}</div></div><div class="todo-btns">${av.todo.btns}</div></div>`
    : av.status ? `<p class="note">⏸ ${esc(av.status)} <button class="sm ghost" data-unskip='${esc(JSON.stringify(av.undo))}'>撤销</button></p>`
    : me.tracked ? `<p class="note">✅ 你的仓位和模型一致（模型${s.position ? "持有" : "空仓"}），不用操作。${next}</p>` : "";
  const rows = me.trades.slice().reverse().map((t) => `<tr><td>${t.date}</td><td class="${t.side === "BUY" ? "up" : t.side === "SELL" ? "down" : "gold"}">${{ BUY: "买入", SELL: "卖出", INIT: "现状" }[t.side]}</td><td>${px(t.price)}</td><td>${t.qty != null ? fq(t.qty, u) : "全部"}</td><td>${t.side === "INIT" ? "登记" : t.signal_date ? "按信号" : "自主"}</td><td>${esc(t.note || "")}</td><td><button class="sm ghost danger" data-del-trade="${t.id}">删除</button></td></tr>`).join("");
  const stateBtn = `<button class="sm${me.tracked ? " ghost" : ""}" data-state='${esc(JSON.stringify({ sym: i.symbol, name: i.name, unit: u, qty: me.qty, price: me.price }))}'>登记现状</button>`;
  return `<section class="panel" id="sec-me"><h4><span>我的仓位与交易</span><span class="h4-btns">
      ${stateBtn}${tradeBtn(i, "BUY", s.date, me.price, "登记买入", null, true, a.action === "BUY" ? a.qty : null)}${tradeBtn(i, "SELL", s.date, me.price, "登记卖出", null, true, me.qty || null)}</span></h4>
    <p class="note">${status}</p>${advice}
    ${rows ? `<div class="tbl-wrap xscroll"><table class="metrics"><thead><tr><th>日期</th><th>方向</th><th>价格</th><th>数量</th><th>来源</th><th>备注</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
  </section>`;
}

/* settings: how advice, a full position and the instrument itself are defined */
function settingsPanel(v) {
  const { instrument: i, me } = v, u = i.hold_unit, fm = i.full_mode || "amount";
  const vehicle = i.hold_code ? `持有品种 ${esc(i.hold_code)}（现价 ${px(me.price)}）` : `持有品种即 ${esc(i.name)}`;
  return `<section class="panel"><h4><span>买卖提醒与满仓</span></h4>
      <div class="setrow"><label>买卖提醒</label>${seg("a-mode", [["1", "提醒买卖"], ["0", "仅参考"]], i.advice ? "1" : "0")}</div>
      <p class="small faint">提醒买卖：按你的持仓给出买卖建议和收盘前预警；仅参考：只显示模型状态。由你决定——单个标的的历史证据太弱，系统不自动开关。</p>
      <div class="setrow"><label>满仓定义</label>
        ${seg("f-mode", [["amount", `按金额（${i.currency === "USD" ? "美元" : "元"}）`], ["qty", `按数量（${esc(u)}）`], ["weight", "按总资金比例（%）"]], fm)}
        <span class="setval"><input id="f-value" type="number" step="any" min="0" placeholder="例如 100000" value="${i.full_value ?? ""}"><button class="sm" id="f-save">保存</button></span></div>
      <p class="small faint">${vehicle}；每手 ${i.lot} ${esc(u)}。按总资金比例需要先在首页设置总资金。</p></section>
    <section class="panel"><h4><span>标的设置</span></h4>
      <div class="params">
        <div><label>名称</label><input id="s-name" value="${esc(i.name)}"></div>
        <div><label>买入成本 bps</label><input id="s-bbps" type="number" value="${i.buy_bps}"></div>
        <div><label>卖出成本 bps</label><input id="s-sbps" type="number" value="${i.sell_bps}"></div>
        <div><label>持有品种代码</label><input id="s-hold" placeholder="同信号标的" value="${esc(i.hold_code || "")}"></div>
        <div><label>持仓单位</label><input id="s-unit" value="${esc(i.hold_unit || "")}"></div>
        <div><label>每手数量</label><input id="s-lot" type="number" step="any" min="0" value="${i.lot}"></div>
        <div><label>每日推送</label>${seg("s-en", [["1", "开启"], ["0", "暂停"]], i.enabled ? "1" : "0")}</div>
      </div>
      <div class="param-actions"><button class="sm" id="s-save">保存设置</button><button class="sm ghost" id="s-refresh">刷新数据</button>
        <button class="sm ghost danger" id="s-del">删除标的</button></div>
      <p class="note">持有品种代码填你实际交易的场内代码（新浪格式，如 sh510300、sz159915）；留空表示直接持有信号标的本身。<br>数据源 ${esc(i.provider)}:${esc(i.code)} · 更新于 ${esc((i.refreshed_at || "").replace("T", " ").slice(0, 16))} UTC · 图表 <a class="gold" href="https://www.tradingview.com/" target="_blank" rel="noopener">TradingView Lightweight Charts</a></p></section>`;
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
        <h1>${esc(inst.name)} <span class="badge ${adviceView(v).cls || (v.me.held ? "HOLD" : "WAIT")}">${adviceView(v).badge}</span></h1>
        <div class="price-row"><span class="price">${px(s.close)}</span><span class="chg ${cls(s.change)}">${pct(s.change, 2)}</span><span class="small dim">${esc(inst.unit)}</span></div></div>
      <div class="d-stats">
        <div class="stat"><label>你的仓位</label><b>${v.me.tracked ? (v.me.held ? "持有" : "空仓") : "未登记"}</b></div>
        <div class="stat"><label>${v.me.held && v.me.pnl != null ? (v.me.pnl >= 0 ? "浮盈" : "浮亏") : "盈亏"}</label><b class="${cls(v.me.pnl)}">${v.me.held && v.me.pnl != null ? pct(v.me.pnl) : "—"}</b></div>
        <div class="stat"><label>模型</label><b>${s.position ? "持有" : "空仓"}</b></div>
        <div class="stat"><label>${adviceView(v).info || (v.me.tracked && v.me.held !== !!s.position) ? "模型转向价" : s.buy_trigger ? "买入触发" : "卖出触发"}</label><b class="${s.buy_trigger ? "up" : "down"}">${px(s.buy_trigger || s.sell_trigger)}</b>
          <small class="faint">${s.buy_trigger || s.sell_trigger ? pct((s.buy_trigger || s.sell_trigger) / s.close - 1, 2) : farTxt(s, s.position ? "sell" : "buy") ? "还远" : ""}</small></div>
      </div>
    </section>
    ${myPanel(v)}
    <section class="panel" id="sec-chart"><h4><span>价格 · 趋势线 · 买卖点</span><span class="small faint h4-note">金线、趋势值＝按当前参数回看　金点/方块＝你的登记与交易　鼠标停在图上看当天行情</span></h4>
      <div class="chart-wrap"><div id="bar-info" class="bar-info"></div><div id="c-price" class="chart"></div></div>
      <div class="lane-note small faint">模型仓位：<span class="up">红条＝持有</span>（标买入价、卖出价和这笔收益）　<span class="dim">灰条＝空仓</span>（标这段时间股价涨跌：跌了＝躲过，涨了＝踏空）</div>
      <div id="c-lane" class="chart lane"></div><div id="c-slope" class="chart slope"></div></section>
    <section class="panel" id="sec-gate" hidden><h4 id="gate-h"></h4><div id="c-gate" class="gate"></div></section>
    ${foldTitle("sec-evidence", "证据", "有疑问时看这里：信号靠不靠谱")}
    <div data-fold-body="sec-evidence" ${folded("sec-evidence") ? "hidden" : ""}>
    ${inst.advice ? sincePanel(v) : ""}
    <section class="panel" id="sec-train"><h4>训练（这个品种自己的参数）</h4><div id="train">${trainingPanel(v)}</div></section>
    <section class="panel" id="sec-eval"><h4>当前运行的成绩单</h4><div id="eval"></div></section>
    <section class="panel" id="sec-bt"><h4>全程回测（策略自身）</h4><div id="c-eq" class="chart eq"></div><div id="bt"></div>
      <h4 style="margin-top:14px">回测交易记录</h4><div class="tbl-wrap xscroll" id="trades"></div></section>
    <section class="panel" id="sec-params"><h4><span>策略参数（可试算）</span><span id="p-state" class="chip">当前生效参数</span></h4>
      <div class="params">
        <div><label>拟合算子</label><select id="p-op">${v.operators.map((o) => `<option value="${o.name}" ${o.name === v.signal.rule.operator ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select></div>
        <div><label>窗口（日）</label><input id="p-window" type="number" min="2" max="500" value="${v.signal.rule.op_params.window}"></div>
        <div><label>平滑（EMA）</label><input id="p-ema" type="number" min="1" max="100" value="${v.signal.rule.op_params.ema}"></div>
        <div><label>买线</label><input id="p-buy" type="number" step="0.005" value="${v.signal.rule.buy}"></div>
        <div><label>卖线</label><input id="p-sell" type="number" step="0.005" value="${v.signal.rule.sell}"></div>
      </div>
      <div class="param-actions"><button id="p-save" disabled>保存为生效参数</button><button class="ghost" id="p-reset">恢复</button>
        <span class="small faint">改参数后图表、回测和成绩单实时预览（样本内）；保存会把这个标的锁定为手动参数</span></div>
    </section></div>
    <div class="section-title" id="sec-set"><h3>设置</h3><span class="small faint">提醒开关 · 满仓定义 · 标的</span></div>
    ${settingsPanel(v)}
    ${dock([["sec-me", "仓位"], ["sec-chart", "图表"], ["sec-evidence", "证据"], ["sec-set", "设置"]])}`;
  watchDock();

  const pc = chartBase($("#c-price"), 420), lc = chartBase($("#c-lane"), 104), sc = chartBase($("#c-slope"), 150), eq = chartBase($("#c-eq"), 240);
  pc.applyOptions({ crosshair: { mode: 0 } });  // price at the mouse height on the right axis, its date on the axis just below
  sc.applyOptions({ timeScale: { visible: false } });
  lc.applyOptions({ timeScale: { visible: false }, grid: { horzLines: { visible: false } }, crosshair: { horzLine: { visible: false, labelVisible: false } },
    rightPriceScale: { ticksVisible: false } });
  for (const c of [pc, lc, sc]) c.applyOptions({ rightPriceScale: { minimumWidth: 74 } });  // one axis width, so the three panes line up
  D.series = {
    lane: lc.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, base: 0, ...laneOpts }),
    laneTop: lc.addLineSeries({ lineVisible: false, crosshairMarkerVisible: false, ...laneOpts }),  // trade labels, a gap above the bar
    laneLow: lc.addLineSeries({ lineVisible: false, crosshairMarkerVisible: false, ...laneOpts }),  // flat-stretch labels, under the bar
    candle: pc.addCandlestickSeries({ upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN }),
    trend: pc.addLineSeries({ color: GOLD, lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }),
    slope: sc.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "custom", formatter: (x) => x.toFixed(2) + "%" } }),
    eq: eq.addLineSeries({ color: GOLD, lineWidth: 2, title: "策略" }),
  };
  D.series.lane.priceScale().applyOptions({ scaleMargins: { top: 0.385, bottom: 0.44 } });
  D.eq = eq;
  const panes = [[pc, D.series.candle, (k) => D.cur.bars[k][4]], [lc, D.series.lane, () => 1], [sc, D.series.slope, (k) => D.cur.slope[k]]];
  D.pc = pc;
  pc.timeScale().subscribeVisibleLogicalRangeChange(() => { cancelAnimationFrame(D.relabel); D.relabel = requestAnimationFrame(() => D?.laneMarks && labelLane()); });
  for (const [a] of panes) {
    for (const [b] of panes) if (a !== b) a.timeScale().subscribeVisibleLogicalRangeChange((r) => r && b.timeScale().setVisibleLogicalRange(r));
    a.subscribeCrosshairMove((m) => {  // one date across all panes, described in words above the chart
      if (!D?.cur) return;  // a previous page's chart can still fire while the route changes
      const t = m.time && (typeof m.time === "string" ? m.time : `${m.time.year}-${String(m.time.month).padStart(2, "0")}-${String(m.time.day).padStart(2, "0")}`);
      const k = t ? D.idx.get(t) ?? null : null;  // by date: the axis label and the box always name the same bar
      showBar(k != null && k >= 0 && k < D.cur.bars.length ? k : D.cur.bars.length - 1);
      if (!m.sourceEvent) return;
      for (const [b, series, val] of panes) {
        if (b === a) continue;
        const y = k != null ? val(k) : null;
        if (y == null) b.clearCrosshairPosition(); else b.setCrosshairPosition(y, m.time, series);
      }
    });
  }
  drawCharts(v, v.signal.rule);
  const n = v.bars.length;
  pc.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 750), to: n + 5 });  // ~3 years: a slow rule trades about once a year
  renderBacktest(v);
  renderEval(v.evaluation);
  drawSince(v);

  for (const k of ["op", "window", "ema", "buy", "sell"]) $(`#p-${k}`).addEventListener("input", onParamInput);
  $("#p-save").onclick = () => saveParams().catch((e) => toast(e.message));
  $("#p-reset").onclick = () => setParams(v.signal.rule);
  wireTraining(v);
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

function wireTraining(v) {
  const t = v.training;
  $("#t-use")?.addEventListener("click", async () => {
    const msg = `改按逐期训练的参数运行：${t.latest_label}。\n${t.position_trained !== t.position_now ? `模型仓位会由${t.position_now ? "持有" : "空仓"}变为${t.position_trained ? "持有" : "空仓"}${v.instrument.advice ? "；你开着买卖提醒，登记了持仓的话会按你的仓位给出买卖建议" : ""}。` : "模型仓位不变。"}\n之后每半年自动重训，换参数时当晚通知。确定？`;
    if (!confirm(msg)) return;
    try { const r = await api(`/api/instruments/${D.sym}/use-training`, { method: "POST" }); toast(`已启用逐期训练。${r.note || ""}`); route(); } catch (e) { toast(e.message); }
  });
  $("#t-run")?.addEventListener("click", async () => {
    try { await api(`/api/instruments/${D.sym}/train`, { method: "POST" }); toast("开始训练，约半分钟"); pollTraining(); } catch (e) { toast(e.message); }
  });
  if (t.running) pollTraining();
}
function pollTraining() {
  const sym = D.sym;
  clearTimeout(D.poll);
  D.poll = setTimeout(async () => {
    if (D?.sym !== sym) return;
    const v = await api(`/api/instruments/${encodeURIComponent(sym)}`);
    if (D?.sym !== sym) return;
    D.v.training = v.training;
    $("#train").innerHTML = trainingPanel(v);
    wireTraining(v);
  }, 3000);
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
    $("#dlg-add").close(); toast("已添加：正在按它自己的历史训练，完成后在详情页启用（默认仅参考）"); route();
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
