# Feng-Learn Remote Compute Worker

Stateless Node 22+ pull worker (Node 24 recommended) for offloading heavy Tank Arena tournaments when `feng-learn` is online.

## Behavior

- **Light tournaments**: Run locally below both routing thresholds.
- **Heavy tournaments**: More than `HEAVY_TOURNAMENT_THRESHOLD` matches (default 8) **or** at least `HEAVY_CPU_SEC_THRESHOLD` estimated CPU seconds (default 5).
  - If `feng-learn` has sent a heartbeat within the last 35 seconds, `ailearn` routes the tournament to `feng-learn` (`computeTarget: "feng-learn"`).
  - If `feng-learn` is powered off or goes offline mid-tournament, `ailearn` automatically runs or resumes the remaining unplayed matches locally without losing already-saved matches.
  - A heartbeat confirms presence, not progress. An expired progress deadline also triggers local fallback.
  - On shutdown the worker reports in-flight matches and returns the remaining games to the server.
- **Sparring**: Each of the worker's `WORKER_SPARRING_SLOTS` (default 2; 0 disables) waits in a long-poll claim. A sparring request goes to an idle slot of a worker that is not running a tournament; otherwise it runs on `ailearn`. The relay is off unless `COMPUTE_WORKER_TOKEN` is set, because requests carry unsubmitted code.
  - The worker runs the request within the caller's remaining 35 s budget and pings every 2 s. On a worker error, a stopping worker, or 6 s without a ping, `ailearn` reruns the request locally within the same budget. A worker that vanishes without closing its connections (power loss, network cut) can therefore cost up to `WORKER_SPARRING_SLOTS` requests 6 s each.
  - A caller that disconnects is passed to the worker on its next ping, which starts no further games.
  - Upgrade the server before the worker. A worker facing a server without the relay serves tournaments only and checks again every 5 minutes.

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
