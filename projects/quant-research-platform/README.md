# Trend Sentinel (趋势哨兵)

Private trend-following signal system: tells you **when to buy and sell** stocks, indices and gold — but only where the timing has earned it out of sample — and pushes the signal to Feishu after the close and shortly before it when the price is already past a trigger. Signals only — no broker, no orders.

Live at `https://quant.ai.jingtao.fun` (ms-login SSO).

## The signal

For each instrument with parameters `window`, `ema`, `buy`, `sell`:

1. Fit an OLS line to the last `window` log closes and project it one step ahead.
2. Smooth that projection with an EMA of span `ema` → the gold trend curve in the UI.
3. Slope = day-over-day change of the smoothed curve, in %/day.
4. Hysteresis: when flat, the slope crossing **up through `buy`** → BUY; when long, crossing **down through `sell`** → SELL. Decided at close t, executed at the open of t+1.

Because the slope is monotonic in the next close, the app solves in closed form for the **trigger price**: the next close that would fire the next signal. That price drives the overview cards ("+7.3% to buy"), the daily message and the intraday alerts.

`tests/test_engine.py` proves the engine is bit-for-bit equivalent to the retired production implementation (`tests/reference_v1.py`).

## Does the timing help? (verdict and advice gating)

Every optimization run is a 5-fold expanding walk-forward over the last 60% of the history (start 2010-01-04).
Each run stores two out-of-sample verdicts against buy & hold: one for the **selection procedure** (parameters re-picked
on past data only) and one for the **live parameters**. Calmar = CAGR / |max drawdown|.

| Verdict | Rule (all out of sample) |
|---|---|
| `EDGE` | Calmar ≥ B&H, CAGR ≥ B&H − 1pp, and Sharpe ≥ B&H in a majority of folds |
| `SAFER` | Max drawdown ≥ 5pp shallower, Calmar ≥ 0.9 × B&H (≥ B&H when B&H Calmar ≤ 0), and shallower in a majority of folds |
| `NONE` | otherwise |

Which verdict counts depends on where the live parameters came from (`instruments.params_origin`): `seed` defaults are
judged on themselves; `fitted` (optimizer pick) and `manual` (hand-picked) parameters are judged by the procedure,
because judging a choice on the data it was chosen from is hindsight.

Only runs with the fixed objective (Sharpe) count, and a run must match the live configuration (parameters, start
date, costs) — changing any of them starts a new run. Advice (to-dos, buy/sell lines in messages, pre-close alerts)
follows the verdicts of runs on distinct data (a rerun on the same closes is not a new confirmation): the first run
decides alone, after that the state only flips when two runs in a row agree, so one dissent changes nothing. Everything else is shown as **reference
only**: the model's state and its next turn, never an instruction. `instruments.advice` overrides this per instrument
(`on` / `off`); an override that advises without evidence is labelled「手动开启·未经验证」everywhere.

## Features

| Area | What it does |
|---|---|
| Overview | Written from your real position: to-do list (signals to execute or confirm, model/you divergences), your holdings with cost, P&L, days held and sell trigger, watchlist cards (slope gauge, distance to trigger), your realized trades, signal log |
| Advice | Signals are about **your** holdings: your state (latest declared state + later trades) is compared with the model's target. Holding while the model is flat → sell; flat or under-weight while it is long → buy / top up (lot-rounded). "Didn't do it" is respected: no nagging until the slope crosses that line again or your holdings change; undoable. Intraday alerts watch the line on your side (holders: sell line, flat: buy line). Instruments without a declared state just relay the model's signal |
| Current state | "登记现状" declares what you hold right now (quantity, optional cost, what % of a full position it is) without inventing buy/sell history; later trades build on it, a new declaration replaces it |
| Results | Strategy report card per instrument: the live parameters' out-of-sample verdict with its own numbers and basis, last year, whole backtest (labelled optimistic), last year in your money. Since your declared start (advised instruments): your actual P&L vs following the strategy (current parameters) vs holding still |
| Position size | Trades are recorded by quantity in the vehicle you actually hold (e.g. 510300 for CSI 300, grams for CMB gold), with partial sells and average cost. Each instrument defines 100% by amount, quantity, or % of total capital; the app shows your real position % against the model target (0% or 100%) and suggests lot-rounded top-up/sell quantities once the gap exceeds 10%. Portfolio totals are in CNY (USD via the live USD/CNY rate) |
| Detail | Candles + trend curve + buy/sell markers + holding shading, slope pane with threshold lines, strategy-vs-buy&hold equity and metrics, trade list |
| What-if | Edit parameters → charts and backtest re-run live; save to make them the signal parameters |
| Optimization | ~9.5k-combo grid on the Feng training VM, neighbour-smoothed scores (stable region, not a lucky peak), 5-fold expanding walk-forward vs current params vs buy&hold, window×EMA heatmap, one-click apply |
| Alerts | Close signal per market; pre-close alert once per day per side when the live price is already past tomorrow's trigger (checks at 14:40/14:50 for A-shares, 15:10/15:20 for SGE gold); advised instruments only; none for US |
| Watchlist | Add A-shares (`600519`), indices (`sh000300`, `sh000510`), SGE gold (`AU9999`), US stocks (`AAPL`) from the UI; a new instrument gets an optimization run right away and gives no advice until it has a verdict |

Data: Yahoo (stocks, dividend/split adjusted), Sina K-line (CN indices), Sina SGE history (gold), Sina hq (live quotes). A bar identical to the previous one (holiday copies, duplicated rows) is dropped at the source. Costs are bps per side per instrument.

## Topology

```
          Feishu ◄── Hermes cron (no-agent scripts) ──┐
                                                       │ POST /api/jobs/* (bearer token)
browser ─► nginx-proxy ─► quant-research-ui-proxy ──── ailearn ── ssh -L ──► zhlearn 127.0.0.1:18090
                                                       │                    quant-signal (FastAPI + SQLite)
                                                       │                         │ POST /optimize
                                            quant-train-tunnel (-L feng, -R zhlearn) :18095
                                                       └────────────────► Feng 127.0.0.1:18095
                                                                            quant-train-worker
```

- **zhlearn** (serving): `compose.yaml`, container `quant-signal`, SQLite in volume `quant-data`. Falls back to local optimization when Feng is unreachable.
- **Feng** (training, 8 cores): `compose.worker.yaml`, container `quant-train-worker`, stateless.
- **ailearn** (hub): public proxy (`vm/docker-services/quant-research-ui-proxy`), tunnels, Hermes jobs.

| Hermes job | Schedule (Asia/Shanghai) | Script |
|---|---|---|
| `quant-signal-cn-daily` | 15:42 and 16:42 Mon–Fri | `quant_daily_cn.py` — A-shares, CN indices, SGE gold; then an off-host DB backup |
| `quant-signal-us-daily` | 06:30 Tue–Sat | `quant_daily_us.py` — US stocks |
| `quant-signal-intraday-alerts` | every 10 min 14:00–15:59 Mon–Fri | `quant_alerts.py` — silent unless a pre-close trigger is hit |
| `quant-signal-revalidate` | 09:17 on the 1st of each month | `quant_revalidate.py` — fresh walk-forward for every instrument; reports only advice switching on/off |

Each session is reported once; a repeated run prints nothing, and Hermes stays silent on empty output. If a CN trading
day's close is missing at 15:42 the message says so and the 16:42 run reports it. `POST /api/jobs/daily?dry=1` renders
the latest session without recording it. A one-off text in `settings.notice` is printed at the top of the next daily
message and then cleared. `/api/jobs/*` is reachable only through the tunnel (the public proxy returns 404).

## Deploy

Secrets live only in `~/quant-signal/.env` on zhlearn and Feng and in `~/.config/quant-signal/env` on ailearn (see `.env.example`).

```bash
deploy/deploy.sh all      # or: serve | train | hermes
```

The script ships the tree through `ailearn`, builds on zhlearn (`sudo docker compose`) and Feng, installs the Hermes scripts and the training tunnel unit.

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
| `quant/optimize.py` | grid + smoothing + walk-forward + out-of-sample verdict |
| `quant/data.py` | history providers, live quotes, market sessions |
| `quant/service.py` | refresh, views, verdict gating, daily signals, pre-close alerts, optimization and revalidation |
| `quant/portfolio.py` | quantity ledger (average cost), position % vs model target, sizing suggestions, pending confirmations |
| `quant/app.py` / `quant/worker.py` | serving app / training worker |
| `quant/static/` | dashboard (vanilla JS + vendored TradingView Lightweight Charts) |
