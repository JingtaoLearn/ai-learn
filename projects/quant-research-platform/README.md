# Trend Sentinel (趋势哨兵)

Private trend-following signal system: fits the trend of stocks, indices and gold with parameters trained on each instrument's own history, tells you **when to buy and sell** where you have switched advice on (reference only elsewhere), and pushes the signal to Feishu after the close and shortly before it when the price is already past a trigger. Every instrument carries an honest report card of what the trend timing has been worth. Signals only — no broker, no orders.

Live at `https://quant.ai.jingtao.fun` (ms-login SSO).

## The signal

A rule = a **trend operator** with its parameters, plus `buy` / `sell` thresholds:

1. The operator turns closes into a trend slope in %/day (`quant/operators.py`, a registry: adding an operator is one
   function plus `@operator(...)`; training searches it and the UI offers it). Built in:
   - `ols` 回归外推: OLS line over the last `window` log closes, projected one day ahead, EMA(`ema`)-smoothed (the
     original curve; `tests/test_engine.py` proves it bit-for-bit equal to the retired implementation);
   - `ema` 指数均线: EMA(`window`) of log price, smoothed again by EMA(`ema`);
   - `linreg` 回归斜率: slope of the OLS line over the last `window` log closes, EMA(`ema`)-smoothed.
2. Hysteresis: when flat, the slope crossing **up through `buy`** → BUY; when long, crossing **down through `sell`** →
   SELL. Decided at close t, executed at the open of t+1. Every rule starts after the same 500-bar warm-up.

Every operator is a linear filter of log price followed by linear EMAs, so the next slope is affine in the log of the
next close: two evaluations give the exact **trigger price** (the next close that would fire). When it is more than 10%
from the close it cannot fire on the next close; the app and messages then show how far the slope is from the line.
The same linearity gives the detail page's **threshold** line: one impulse response yields, for every n up to 250
trading days, the price a steady path must reach by day n to flip the signal, and the day a flat price flips it alone.

## Training: each instrument's own parameters, out of sample

`quant/train.py`, per instrument (no global rule):

- At the start of every half-year (first session of January and July), pick the rule — operator × window × ema × buy ×
  sell — with the highest neighbour-smoothed **timing value** on all bars **before** that session; trade it until the
  next pick. The first pick needs 3 years after the warm-up.
- Each candidate's positions are causal, so one pass per candidate over the history and prefix sums give every pick
  without look-ahead. Stitching the picks gives an **out-of-sample path** over the instrument's whole history (MSFT from
  1991); a parameter switch that flips the position is a trade on its own.
- Live = the last day of that path: the signal, the chart lane, the report card and "following the model" all use it.
- Training runs after the last close of June and December (Hermes `quant_train_*`, also at startup and on demand);
  "重新训练" replays the same schedule. Changes are reported that evening and executed at the next open.
- A first training waits for the owner: the detail page shows the picks and their out-of-sample card and offers
  「启用」 (`params_origin` seed → trained). A hand-picked rule locks the instrument (`manual`; training never changes it).
- The method (grid, objective, cadence) is frozen in `train.METHOD` with its date; changing it is a dated decision.

**Timing value** (`quant/evaluate.py`) = mean net daily return − average exposure × mean asset return, annualised and
net of costs: what being in on the rule's days earned against any other days at the same exposure. Start-independent,
never a buy-and-hold comparison; luck = the path shifted in time (same exposure and holding runs). Report cards also show
the deepest falls (≥ 25%) with what the model did in the fall and through the rebound to the next high.

Research run (the same walk-forward over 72 instruments): out-of-sample timing value about +1.5%/yr on
indices/ETFs and +1.0%/yr on stocks (positive on 69% / 61%); since 2019 +0.6 / −1.4%/yr. Only grid cells with a full
neighbourhood can win: edge cells average fewer, noisier scores, and on trendless random walks edge picks ran at
2–3× their share. The picks are out of sample; the method itself (grid, objective) was designed after seeing history.
Caveats: survivors-only universe, price indices (ETF dividends missed while out), CSI A500 history before 2024 is
back-calculated. An instrument needs about 2 years of bars before any rule trades and 5 before its first pick.

**Advice** is the owner's switch per instrument (`instruments.advice` 1/0): to-dos, buy/sell lines in messages and
pre-close alerts for 1; everything else is **reference only**. Turning it on while holding and model disagree first
states the instruction it will give.

## Features

| Area | What it does |
|---|---|
| Overview | Written from your real position: to-do list (signals to execute or confirm, model/you divergences), your holdings with cost, P&L, days held and sell trigger, watchlist cards (slope gauge, distance to trigger), your realized trades, signal log |
| Advice | Signals are about **your** holdings: your state (latest declared state + later trades) is compared with the model's target. Holding while the model is flat → sell; flat or under-weight while it is long → buy / top up (lot-rounded). "Didn't do it" is respected: no nagging until the slope crosses that line again or your holdings change; undoable. Intraday alerts watch the line on your side (holders: sell line, flat: buy line). Instruments without a declared state just relay the model's signal |
| Current state | "登记现状" declares what you hold right now (quantity, optional cost, what % of a full position it is) without inventing buy/sell history; later trades build on it, a new declaration replaces it |
| Results | Report card per instrument (timing value vs luck, deepest falls with their rebound, time in market, trades/yr). Since your declared start (advised instruments): your actual P&L vs following the model (the parameters it had at each date) |
| Position size | Trades are recorded by quantity in the vehicle you actually hold (e.g. 510300 for CSI 300, grams for CMB gold), with partial sells and average cost. Each instrument defines 100% by amount, quantity, or % of total capital; the app shows your real position % against the model target (0% or 100%) and suggests lot-rounded top-up/sell quantities once the gap exceeds 10%. Portfolio totals are in CNY (USD via the live USD/CNY rate) |
| Detail | Price with an info box for the bar under the mouse; position lane (held/flat stretches, trade prices, moves while flat, parameter switches); slope pane; training panel (picks per half-year, out-of-sample card, 启用 / 重新训练); report card; equity, metrics, trades |
| What-if | Pick an operator and its parameters → charts, backtest and (in-sample) report card re-run live; saving locks the instrument as manual |
| Alerts | Close signal per market; pre-close alert once per day per side when the live price is already past tomorrow's trigger (checks at 14:40/14:50 for A-shares, 15:10/15:20 for SGE gold); advised instruments only; none for US |
| Watchlist | Add A-shares (`600519`), indices (`sh000300`, `sh000510`), SGE gold (`AU9999`), US stocks (`AAPL`) from the UI; a new instrument trains right away and waits for 启用, reference only |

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
| `quant-signal-train-cn` | 17:10 Mon–Fri | `quant_train_cn.py` — half-yearly picks for CN/SGE when due (silent otherwise) |
| `quant-signal-train-us` | 06:50 Tue–Sat | `quant_train_us.py` — the same for US instruments |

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

Backups from before 2026-12-01 (schema without `user_version`) need the matching older image to open.

## Develop

```bash
pip install -e '.[dev]'
pytest
QUANT_AUTH=none QUANT_DB=/tmp/quant.db uvicorn quant.app:app --port 8000
```

| Module | Role |
|---|---|
| `quant/engine.py` | `ols` slope, hysteresis positions (vectorised across thresholds), v1-equivalent trigger |
| `quant/operators.py` | operator registry, rules, two-point trigger, snapshot |
| `quant/train.py` | per-instrument walk-forward picks and their stitched path |
| `quant/backtest.py` | next-open execution, costs, metrics, trades |
| `quant/evaluate.py` | timing value with its luck band, deepest falls with their rebound |
| `quant/data.py` | history providers, live quotes, market sessions |
| `quant/service.py` | refresh, live model (stitched picks), training jobs, views, report cards, daily signals, pre-close alerts |
| `quant/portfolio.py` | quantity ledger (average cost), position % vs model target, sizing suggestions, pending confirmations |
| `quant/app.py` | serving app |
| `research/study.py` | background panel study of fixed rules by era (network; not part of the image or tests) |
| `quant/static/` | dashboard (vanilla JS + vendored TradingView Lightweight Charts) |
