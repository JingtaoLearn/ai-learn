# Trend Sentinel (趋势哨兵)

Private trend-following signal system: fits the trend of stocks, indices and gold, tells you **when to buy and sell** where you have switched advice on (reference only elsewhere), and pushes the signal to Feishu after the close and shortly before it when the price is already past a trigger. Every instrument carries an honest report card of what the trend timing has been worth. Signals only — no broker, no orders.

Live at `https://quant.ai.jingtao.fun` (ms-login SSO).

## The signal

For each instrument with parameters `window`, `ema`, `buy`, `sell`:

1. Fit an OLS line to the last `window` log closes and project it one step ahead.
2. Smooth that projection with an EMA of span `ema` → the gold trend curve in the UI.
3. Slope = day-over-day change of the smoothed curve, in %/day.
4. Hysteresis: when flat, the slope crossing **up through `buy`** → BUY; when long, crossing **down through `sell`** → SELL. Decided at close t, executed at the open of t+1.

Because the slope is monotonic in the next close, the app solves in closed form for the **trigger price**: the next close that would fire the next signal. That price drives the overview cards ("+7.3% to buy"), the daily message and the intraday alerts.

`tests/test_engine.py` proves the engine is bit-for-bit equivalent to the retired production implementation (`tests/reference_v1.py`).

## Evaluation: does the timing help, and how the rule is chosen

**Timing value** (`quant/evaluate.py`) = mean net daily return − average exposure × mean asset return, annualised and net
of costs: what being in on the rule's days earned compared with any other days at the same average exposure. It is
start-independent (every day counts once; nothing is "bought on day X") and is never a buy-and-hold comparison. A
constant exposure scores 0; luck is measured by shifting the rule's own position path in time (same exposure, holding
runs and trade count). The report card per instrument shows the value against that luck band, plus the deepest falls
(≥ 25%, high → low) with what the rule did over the fall and over the rebound to the next high, so a late re-entry
counts too. It runs over all history after the trend warm-up; the backtest panel keeps its own start date.

**Panel study** (`research/study.py`, 71 instruments: 12 indices/ETFs incl. gold and bonds, 59 large CN/US stocks,
costs per side CN stock 8/13 bps, index 3/3, US 2/2). Findings that set the design:

- Per-instrument fitting selects noise: one instrument's luck band is ±2–4%/yr even over 20 years, larger than any
  trend edge, and walk-forward picks jump between folds.
- The value is regime-dependent. In prolonged falls (2005–10, 2015–19) slower rules win clearly (rank correlation of
  panel timing value with turnover −0.89 and −0.86); in calm years the ranking is noise. So turnover is the selection
  axis, not the best cell of a grid.
- Default rule `window 250, ema 21, buy +0.02, sell 0` (the smoothed one-year trend), taken from the flat region by
  lowest turnover: about one round trip a year, timing value 2010–2026 about +0.9%/yr on indices and on stocks
  (2005–10 about +10%/yr); the old 20/5/±0.2 lost about 1%/yr after costs at six trades a year.
- What this is: risk control for long, deep declines, not a return engine. The evidence is weak and rests on a few
  episodes (2008 above all). Caveats: survivors-only universe (biases against trend exits), Sina CN indices are price
  indices (ETF dividends missed while out), exits on suspended or limit-down days are slightly optimistic.

When a line is more than 10% from the close it cannot fire on the next close; the app and messages then show how far
the slope is from the line instead of a price.

**Advice** is the owner's switch per instrument (`instruments.advice` 1/0): to-dos, buy/sell lines in messages and
pre-close alerts for 1; everything else is **reference only** (the model's state and its next turn, never an
instruction). Per-instrument evidence is too noisy to switch this automatically. Turning it on while your holding and
the model disagree first states the instruction it will give (e.g. sell, flat since date X at price Y).
`params_origin` is `seed` for the default rule and `manual` otherwise; the panel conclusions apply only to `seed`.

## Features

| Area | What it does |
|---|---|
| Overview | Written from your real position: to-do list (signals to execute or confirm, model/you divergences), your holdings with cost, P&L, days held and sell trigger, watchlist cards (slope gauge, distance to trigger), your realized trades, signal log |
| Advice | Signals are about **your** holdings: your state (latest declared state + later trades) is compared with the model's target. Holding while the model is flat → sell; flat or under-weight while it is long → buy / top up (lot-rounded). "Didn't do it" is respected: no nagging until the slope crosses that line again or your holdings change; undoable. Intraday alerts watch the line on your side (holders: sell line, flat: buy line). Instruments without a declared state just relay the model's signal |
| Current state | "登记现状" declares what you hold right now (quantity, optional cost, what % of a full position it is) without inventing buy/sell history; later trades build on it, a new declaration replaces it |
| Results | Report card per instrument (timing value vs luck, deepest falls with their rebound, time in market, trades/yr). Since your declared start (advised instruments): your actual P&L vs following the strategy (current parameters) vs doing nothing from that date |
| Position size | Trades are recorded by quantity in the vehicle you actually hold (e.g. 510300 for CSI 300, grams for CMB gold), with partial sells and average cost. Each instrument defines 100% by amount, quantity, or % of total capital; the app shows your real position % against the model target (0% or 100%) and suggests lot-rounded top-up/sell quantities once the gap exceeds 10%. Portfolio totals are in CNY (USD via the live USD/CNY rate) |
| Detail | Candles + trend curve + buy/sell markers + holding shading, slope pane with threshold lines, report card, the strategy's own equity, metrics and trade list |
| What-if | Edit parameters → charts, backtest and report card re-run live; save (PATCH, all four together) to make them the signal parameters |
| Alerts | Close signal per market; pre-close alert once per day per side when the live price is already past tomorrow's trigger (checks at 14:40/14:50 for A-shares, 15:10/15:20 for SGE gold); advised instruments only; none for US |
| Watchlist | Add A-shares (`600519`), indices (`sh000300`, `sh000510`), SGE gold (`AU9999`), US stocks (`AAPL`) from the UI; a new instrument starts on the default rule, reference only |

Data: Yahoo (stocks, dividend/split adjusted), Sina K-line (CN indices), Sina SGE history (gold), Sina hq (live quotes). A bar identical to the previous one (holiday copies, duplicated rows) is dropped at the source. Costs are bps per side per instrument.

## Topology

```
          Feishu ◄── Hermes cron (no-agent scripts) ──┐
                                                       │ POST /api/jobs/* (bearer token)
browser ─► nginx-proxy ─► quant-research-ui-proxy ──── ailearn ── ssh -L ──► zhlearn 127.0.0.1:18090
                                                                            quant-signal (FastAPI + SQLite)
```

- **zhlearn** (serving): `compose.yaml`, container `quant-signal`, SQLite in volume `quant-data`.
- **ailearn** (hub): public proxy (`vm/docker-services/quant-research-ui-proxy`), tunnels, Hermes jobs.

| Hermes job | Schedule (Asia/Shanghai) | Script |
|---|---|---|
| `quant-signal-cn-daily` | 15:42 and 16:42 Mon–Fri | `quant_daily_cn.py` — A-shares, CN indices, SGE gold; then an off-host DB backup |
| `quant-signal-us-daily` | 06:30 Tue–Sat | `quant_daily_us.py` — US stocks |
| `quant-signal-intraday-alerts` | every 10 min 14:00–15:59 Mon–Fri | `quant_alerts.py` — silent unless a pre-close trigger is hit |

Each session is reported once; a repeated run prints nothing, and Hermes stays silent on empty output. If a CN trading
day's close is missing at 15:42 the message says so and the 16:42 run reports it. `POST /api/jobs/daily?dry=1` renders
the latest session without recording it. A one-off text in `settings.notice` is printed at the top of the next daily
message and then cleared. `/api/jobs/*` is reachable only through the tunnel (the public proxy returns 404).

## Deploy

Secrets live only in `~/quant-signal/.env` on zhlearn and in `~/.config/quant-signal/env` on ailearn (see `.env.example`).

```bash
deploy/deploy.sh all      # or: serve | hermes
```

The script ships the tree through `ailearn`, builds on zhlearn (`sudo docker compose`) and installs the Hermes scripts.
The database schema carries `PRAGMA user_version`; the app migrates an older database when it starts.

### Backup and restore

The CN daily job saves `~/.local/share/quant-signal/backups/quant-YYYY-MM-DD.db` on ailearn (verified SQLite header,
owner-only, newest 30 kept). To restore on zhlearn:

```bash
cd ~/quant-signal && sudo docker compose stop quant
v=$(sudo docker volume inspect -f '{{.Mountpoint}}' quant-signal_quant-data)
sudo cp quant-YYYY-MM-DD.db "$v/quant.db" && sudo rm -f "$v/quant.db-wal" "$v/quant.db-shm"
sudo chown 10001:10001 "$v/quant.db" && sudo docker compose start quant
```

## Develop

```bash
pip install -e '.[dev]'
pytest
QUANT_AUTH=none QUANT_DB=/tmp/quant.db uvicorn quant.app:app --port 8000
```

| Module | Role |
|---|---|
| `quant/engine.py` | slope, hysteresis positions (vectorised across thresholds), trigger price |
| `quant/backtest.py` | next-open execution, costs, metrics, trades |
| `quant/evaluate.py` | timing value with its luck band, deepest falls with their rebound |
| `quant/data.py` | history providers, live quotes, market sessions |
| `quant/service.py` | refresh, views, report cards, parameters, daily signals, pre-close alerts |
| `quant/portfolio.py` | quantity ledger (average cost), position % vs model target, sizing suggestions, pending confirmations |
| `quant/app.py` | serving app |
| `research/study.py` | the panel study behind the default rule (network; not part of the image or tests) |
| `quant/static/` | dashboard (vanilla JS + vendored TradingView Lightweight Charts) |
