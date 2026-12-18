# Feng-Learn Remote Compute Worker

Stateless Node 22+ pull worker (Node 24 recommended) for offloading heavy Tank Arena tournaments when `feng-learn` is online.

## Behavior

- **Light tournaments**: Run locally below both routing thresholds.
- **Heavy tournaments**: More than `HEAVY_TOURNAMENT_THRESHOLD` matches (default 8) **or** at least `HEAVY_CPU_SEC_THRESHOLD` estimated CPU seconds (default 5).
  - If `feng-learn` has sent a heartbeat within the last 35 seconds, `ailearn` routes the tournament to `feng-learn` (`computeTarget: "feng-learn"`).
  - If `feng-learn` is powered off or goes offline mid-tournament, `ailearn` automatically runs or resumes the remaining unplayed matches locally without losing already-saved matches.
  - A heartbeat confirms presence, not progress. An expired progress deadline also triggers local fallback.
  - On shutdown the worker reports in-flight matches and returns the remaining games to the server.

Leave `LOCAL_TOURNAMENT_CONCURRENCY` empty for automatic scheduling. Set it on the server to override the number of local slots; `WORKER_CONCURRENCY` is the corresponding worker setting.

## Setup on `feng-learn` (once online)

```bash
# 1. Sync built project to ~/tank-arena-worker (or clone repo and npm ci && npm run build:server)
mkdir -p ~/.config/systemd/user
cp deploy/feng-worker/tank-arena-worker.service ~/.config/systemd/user/

# 2. Shared token: must match COMPUTE_WORKER_TOKEN on ailearn. It is required there whenever
#    EVAL_CONSOLE_TOKEN or EVAL_TRIGGER_PASSCODE is set; leave it empty only on a fully open test server.
echo "COMPUTE_WORKER_TOKEN=..." > ~/tank-arena-worker/.env

# 3. Enable and start user service
systemctl --user daemon-reload
systemctl --user enable --now tank-arena-worker.service
systemctl --user status tank-arena-worker.service
```
