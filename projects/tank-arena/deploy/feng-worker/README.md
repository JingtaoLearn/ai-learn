# Remote Compute Workers

Stateless Node pull workers that run Tank Arena tournament matches and sparring requests for the server. Any number of workers can be online at once: each heavy tournament is split into chunks that every eligible worker leases at the same time. A worker is a plain `dist` directory plus a user systemd unit, with no `node_modules`.

This guide covers `feng-learn` and an additional worker on a Linux or WSL2 workstation.

Workers need a Node release with `process.threadCpuUsage`: Node 22.x as on `feng-learn` (22.22.0), or later. Without it the worker exits at start with code 78, which the unit does not restart.

## Behavior

- **Light tournaments** run on the server: at most `HEAVY_TOURNAMENT_THRESHOLD` matches (default 8) and an estimated CPU cost below `HEAVY_CPU_SEC_THRESHOLD` seconds (default 5). This holds however many workers are online.
- **Heavy tournaments** go to the remote pool (`computeTarget: "remote"`) when at least one eligible worker has sent a heartbeat in the last 35 seconds. The routing reason names the workers and their slots. Older rows stored as `feng-learn` read as `remote`.
  - A cup that is heavy only by its CPU estimate (at most `HEAVY_TOURNAMENT_THRESHOLD` matches) stays on the server when every remote slot is leased and the server's slots would finish it within 60 s. The routing reason then gives that estimate.
- **Fair share**: while several remote tournaments are active, each lease goes to the one with the lowest share tag, the matches leased to it so far (start-time fair queuing). A tournament below the tag of the latest lease, such as a newly queued one or one whose chunks all came back, rejoins at that tag: it is served next but cannot claim the turns it missed. Ties go to the tournament with fewer matches left to hand out, then the older one.
  - Two large tournaments split the workers' matches evenly. A 4-game cup queued behind a 4,416-game final gets the next lease, one chunk of all 4 games.
  - After a server restart, every resumed tournament starts at the same tag, so the oldest of equal ones goes first.
- **Background work**: an Auto Eval experiment's final-evaluation stages run as background tournaments until its last round ends, so the official games play while later rounds code without taking anything from them.
  - A worker gets a background chunk only when no other work is available to it: no other tournament has a match to lease and no sparring batch is waiting for a remote slot. Background tournaments share their own fair-share clock, and a chunk holds one match per slot, so work that arrives later reaches the worker within about a match.
  - The server never runs background chunks: no server help and no fallback, even with no worker online. Background matches do not make a worker busy for sparring.
  - A worker started with `WORKER_BACKGROUND=0` never gets them. A worker that sends nothing, including one older than background work, accepts them. `GET /api/compute/status` shows each worker's `acceptsBackground`.
  - When the experiment's last round ends, its stages become ordinary tournaments, and every rule above applies. The flag is stored with the tournament, so a restart keeps it.
- **Server help**: while every slot of every worker that is taking work is leased, the server leases chunks to itself and runs them like a worker, recorded as `ailearn-local` under the same result rules. It runs one chunk at a time on at most its thread budget minus the sparring slots it keeps (`LOCAL_SPARRING_SLOTS`), and never more than its own tournament slots. Its own queued tournaments come first: a lent chunk stops at the next match and hands the rest back.
- **Chunks**: a lease holds `slots × 4` matches in plan order, so earlier waves finish first. A worker leases its next chunk while its slots still have a round of work.
  - Each new result renews every chunk the worker holds.
  - A chunk expires when its worker has been offline for 35 s, or has recorded nothing for the plan's worst-case match time plus a minute. That worst case lets every seat crash its match thread once, each crash restarting the hard timeout: about 10 minutes for a Classic duel and 29 minutes for a four-tank free-for-all. Only the chunk's unfinished matches go back to the pool.
  - A worker whose chunk expired, or that reported an error, waits 60 s before it may lease that tournament again.
  - Each lease request lists the chunks the worker is still running. The server returns any other chunk it holds for that worker, such as one whose reply was lost. A restarted worker process returns its previous chunks at its first heartbeat.
- **Results** are idempotent per plan index. The first valid result is recorded, including a late one from a worker whose chunk was reassigned. Later results are acknowledged and ignored.
  - Only a worker that held the match may report it. After a server restart, a match not yet leased again also accepts a late result.
  - The outcome must be a win with a participant as winner, or a draw. Ticks, kills and faults must be finite non-negative numbers.
  - A worker retries a finished result through network errors and server errors, such as a server restart, for as long as the chunk's lease lasts.
  - Each match records the worker that ran it (`workerId`, `ailearn-local` for the server). The tournament records `workerMatches`, `activeWorkers` and `uncalibratedWorkers`.
- **Fallback**: the server runs chunks of a remote tournament itself only while no remote worker can take them. This is the case when no worker is online, when every worker is stopping or waiting out a failure, or when none has asked for work for 35 s. When a worker can take the tournament again, the server finishes its current chunk and leaves the rest to the remote pool. A stopping worker finishes its running matches and returns the unstarted ones at once.
- **Platform and calibration**: thinking latency is measured in thread CPU time and scaled by each host's CPU calibration (`cpuScale`). A worker measures it once at start, before it takes work (about 0.3 s), and all its matches use that value; `CPU_SCALE` pins it instead. Windows thread clocks advance in about 15.6 ms steps, which makes outcomes there effectively random.
  - Workers must run on Linux (WSL2 counts) and report a calibration from 0.5 to 8. The server refuses other chunk leases with HTTP 403 and shows the reason in `GET /api/compute/status`.
  - A worker from before chunk leases reports neither. It is still served, one chunk per claim, and the tournament flags it as uncalibrated.
- **Sparring**: each of the worker's `WORKER_SPARRING_SLOTS` (default: its core count, at least 2; 0 disables) waits in a long-poll claim. A worker counts as busy for sparring only while every tournament slot holds a leased match that is not background work. The server hands an idle sparring slot of a worker that is not busy one batch of a sparring job: both seats of one seed against one opponent, played one game at a time, with the candidate's validation report so the worker does not validate it again. Batches go to idle remote slots before the server's own. The relay is off unless `COMPUTE_WORKER_TOKEN` is set, because batches carry unsubmitted code.
  - The worker plays the batch within its share of the job's remaining budget, pings every 2 s and reports how long the batch took, which is what the job is charged. On a worker error, a stopping worker, 6 s without a ping, or a batch that outlasts its share by more than one game's hard timeout, the server plays the batch itself. A worker that vanishes without closing its connections (power loss, network cut) can therefore delay up to `WORKER_SPARRING_SLOTS` batches 6 s each.
  - A cancelled or stopped job is passed to the worker on its next ping, which starts no further games.
  - A worker older than the job queue validates every batch again and keeps 2 sparring slots until it is upgraded.
- **Thread budget**: the server and every worker cap their CPU-bound threads with one budget per host, `MATCH_THREAD_BUDGET` (default: the cores the process may use). Tournament games, sparring games, single matches and strategy validations all count against it; the slots above decide how much work is asked for, the budget how much of it runs at once.
  - A freed thread goes to the waiting class that runs the fewest threads, so tournament chunks and sparring both keep moving when they compete. Within a class, requests are served in order.
  - The server's scoring, analysis, highlight and replay workers are not matches and stay outside the budget.

`GET /api/compute/status` lists each worker's protocol, platform, calibration (`cpuScale`, and `cpuCalibration` with its source, trials and spread), slots and leased matches, with a count of its tournaments. Their ids are included only with the worker token or the Console token (`x-eval-console-token`), because they span private environments. `threadBudget` gives a host's budget size, threads in use, and threads running and requests waiting per class: the server's under `local`, each worker's as of its last heartbeat (`null` for a worker older than the budget).

Leave `LOCAL_TOURNAMENT_CONCURRENCY` empty on the server for automatic scheduling of its own slots.

## Upgrade order

1. **Server first.** Workers that are not yet upgraded keep working. A server from before the calibration fix refuses scales above 2, which current workers on fast hosts report. Each claim now returns one chunk (`slots × 8` matches) instead of the whole tournament, and the old worker claims again when it finishes. Their matches are flagged as uncalibrated.
2. **Then each worker.** A new worker facing a server without chunk leases, for example after a rollback, claims whole tournaments as before and checks again every 5 minutes. A worker facing a server without the sparring relay serves tournaments only and checks again every 5 minutes.

## Configuration

Set these in `~/tank-arena-worker/.env` (mode 600). The file overrides the unit's defaults.

| Variable | Meaning |
|----------|---------|
| `TANK_ARENA_URL` | Server origin, for example `https://tank.example.org`. |
| `WORKER_ID` | Unique name for this worker (default: the hostname). Chunks, retries and per-match records use it. Two processes with the same ID keep returning each other's chunks. |
| `COMPUTE_WORKER_TOKEN` | The server's `COMPUTE_WORKER_TOKEN`, at least 32 characters. Without it the server rejects worker calls. |
| `WORKER_CONCURRENCY` | Tournament slots, at most 8 or the number of cores, whichever is larger. Empty sizes them from the cores and the load when the worker starts a run of chunks. |
| `WORKER_SPARRING_SLOTS` | Sparring requests served at once (default: the core count, at least 2; 0 leaves sparring to the server). |
| `MATCH_THREAD_BUDGET` | Tournament games, sparring games and validations that run at once on this host, all together (default: the cores the process may use). The server reads it too. |
| `WORKER_BACKGROUND` | `0` keeps background tournaments, final-evaluation stages that run while an experiment's later rounds code, off this host; set it where AI sandboxes code. Anything else, or empty, accepts them. |
| `CPU_SCALE` | Pins this host's `cpuScale` (0.5 to 8) instead of measuring it at start, for example to the value the status showed on an idle host. Empty measures. The server reads it too. |

`COMPUTE_WORKER_TOKEN` also authorizes the Cloud eval Runner's routes. Keep it in this file only, never in the repository, a Local Runner profile or anywhere an agent sandbox can read.

A worker is trusted. The token lets it name itself, lease queued matches and sparring batches with the strategy code they carry, and report results, which the server checks against the plan but does not replay. Run workers only on hosts you control, under an account that no agent sandbox or untrusted user shares.

## Setup on `feng-learn`

```bash
# 1. Sync the built project to ~/tank-arena-worker (or check out the server's revision and npm ci && npm run build:server)
mkdir -p ~/.config/systemd/user
cp deploy/feng-worker/tank-arena-worker.service ~/.config/systemd/user/

# 2. Keep the worker's name and add the shared token (see Configuration)
install -m 600 /dev/null ~/tank-arena-worker/.env
printf 'WORKER_ID=feng-learn\nCOMPUTE_WORKER_TOKEN=...\n' > ~/tank-arena-worker/.env

# 3. Enable and start the user service
systemctl --user daemon-reload
systemctl --user enable --now tank-arena-worker.service
systemctl --user status tank-arena-worker.service
```

## Additional worker on a Linux or WSL2 workstation

Use Linux or WSL2 with a user systemd session (on WSL2, `[boot]` `systemd=true` in `/etc/wsl.conf`) and a Node release with `process.threadCpuUsage` (see above). As your normal user, from `projects/tank-arena` at the server's revision:

```bash
npm ci && npm run build:server
mkdir -p ~/tank-arena-worker ~/.config/systemd/user
if [ -d ~/tank-arena-worker/dist ]; then mv ~/tank-arena-worker/dist ~/tank-arena-worker/dist.bak-"$(date +%Y%m%d%H%M%S)"; fi
cp -r dist ~/tank-arena-worker/dist
cp deploy/feng-worker/tank-arena-worker.service ~/.config/systemd/user/
install -m 600 /dev/null ~/tank-arena-worker/.env
```

Edit `~/tank-arena-worker/.env` with `WORKER_ID` (for example `wsl-desk`), `COMPUTE_WORKER_TOKEN`, `TANK_ARENA_URL` and `WORKER_CONCURRENCY`, then start it:

```bash
loginctl enable-linger "$USER"   # keep the unit running without an open login session
systemctl --user daemon-reload
systemctl --user enable --now tank-arena-worker.service
journalctl --user -u tank-arena-worker -f
```

Check that `GET /api/compute/status` shows the worker online with platform `linux`, a `cpuScale` and no `ineligibleReason`. A `cpuCalibration.spreadPct` well above 10 means the host was busy while it measured; restart the worker when it is idle, or pin `CPU_SCALE`. The unit pins `/usr/bin/node`; adjust `ExecStart` if Node is installed elsewhere. To update, stop the unit, replace `dist` as above and start it again. On WSL2 the worker runs only while the distro is running. A stopped distro is an offline worker, and the server falls back as described above.

### Sharing the workstation with the AI runner

The Auto Eval runner on the same machine needs CPU for its sandboxes (each has its own CPU ceiling, 1 vCPU by default) and for the agent CLIs.

- Set `MATCH_THREAD_BUDGET` to the cores you can spare; it caps tournament and sparring games together. On a 16-core workstation that also runs up to four sandboxes, 8 to 10 leave room. Set `WORKER_CONCURRENCY` no higher, since adaptive sizing reads the load only when a run of chunks starts and may take 15 or 16 tournament slots on an idle machine. The production WSL2 worker, `wsl-devbox`, runs with `MATCH_THREAD_BUDGET=8` and `WORKER_CONCURRENCY=8`.
- Do not oversubscribe the host. Thinking latency and the decision and boot caps (`decisionHardCapMs`, `initTimeoutMs`) count normalized thread CPU, so time a strategy spends preempted on a busy host costs it neither thinking ticks nor faults. A per-call wall-clock backstop of max(5 × cap, 2 s) only stops runaway code. Oversubscription still slows matches, though, and a call starved until it reaches the backstop counts as over its cap.
- Sparring requests from agents run on this worker only while a tournament slot is idle. Set `WORKER_SPARRING_SLOTS=0` to keep them all on the server.
- Set `WORKER_BACKGROUND=0` on a worker that shares its host with a Runner's sandboxes, as `wsl-devbox` does with the Local Runner. Final-evaluation stages then never run beside sandboxes that are coding, whose CPU use would slow the official games; the other workers take them, and they become ordinary work, which this worker takes too, once the experiment's last round ends.
- To free the machine for other work, stop the unit. The worker finishes its running matches and the server takes back the rest immediately.
