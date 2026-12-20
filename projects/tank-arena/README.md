# Tank Arena

AI strategy competition platform built with TypeScript, React, Vite, Fastify, and Node 24 built-in SQLite (`node:sqlite`).

## Environments and Auto Eval

- The canonical routes are `/env/<envId>/games/<variant>/...` and `/api/env/<envId>/...`. The legacy routes below select `public`. Variants are `classic` and `tactical-fog`.
- Set `EVAL_CONSOLE_TOKEN` to a private random 64-character hexadecimal value. Bookmark `/console/<token>` for management. `/env/<envId>/eval` shares a single experiment using its own independent 64-hex ID. No additional interactive password is required.
- Leaving `EVAL_CONSOLE_TOKEN` empty disables Portal management, including budget top-ups. The separate CLI trigger then needs `EVAL_TRIGGER_PASSCODE`; with neither set, the server creates no experiments (HTTP 409). Management calls on an experiment's environment always need a credential.
- **Cloud** is the default, including for existing experiments. Run `node scripts/eval-runner.mjs` on the host alongside the matching [AI Sandbox](../ai-sandbox/) revision. Keep the Runner and server on the same release and upgrade the server first.
- **Local** is optional and selected in the private Console. The entire experiment stays on its assigned Runner. [Configure the production server, manual WSL Runner or isolated Preview](deploy/local-runner/). Local does not poll the Cloud queue, expose a model endpoint or require a workstation port.
- Auto Eval and the remote worker require the same `COMPUTE_WORKER_TOKEN` on the server, the Cloud Runner and the worker. The server refuses to start if it, `EVAL_CONSOLE_TOKEN` or `EVAL_LOCAL_RUNNER_TOKEN` is set but shorter than 32 characters. Runner and worker routes have no open mode: without the token the server refuses to queue experiments and answers runner calls with HTTP 409 and worker calls with HTTP 401, before any AI spend. Never provide that token to Local. Each Runner creates its round's blind tournament through `POST /api/eval/runner/<experimentId>/tournaments` using its own credential, claim generation and the experiment's recorded submissions. Agents still cannot run rival matches.
- Each experiment pins its initial and iteration guide revisions (`promptVersions`) at creation. Every competitor, retry and resume uses them, even if another guide is activated later. Experiments created before pinning have no `promptVersions`; their unstarted tasks use the active guide and each task records its `promptVersion`.
- A submission counts only if it was recorded under one of its task's own [seats](#agent-access-seat-keys). Other records with the same name, including the environment owner's, are ignored. The registry treats a submission as a duplicate only when name, code, provenance (model, harness, guide, parent, tournament) and seat all match. If an agent fixes and resubmits, its latest submission counts, even when it repeats earlier code.
- A task retries once, in its kept workspace, only after an explicit transport failure (stream error, transport timeout, an upstream 429/5xx as the proxy's last inference status, or an explicit HTTP status on the CLI's stderr) with no submission under its seats. A thrown Sandbox error never publishes a draft.
- The Cloud Runner uses its configured LiteLLM endpoint directly. A model catalog or image probe counts as failed only after three failures over at least two minutes; until then the Runner keeps advertising what it last confirmed. A harness/model pair missing when its task is about to launch is retried every 30 s and parks only if it stays missing that long; other pairs keep launching, and the round saves `awaiting_provider` after peers settle. A probe never stops a running sandbox. Only a Console operator can resume after all original combinations are advertised again. Reconnecting alone never resumes work.
- Use **Pause experiment** on the experiment page as a Console operator. A queued experiment pauses immediately. A running experiment shows `pausing` until the Runner receives the request on its next heartbeat or progress update, interrupts active sandboxes, checks for submissions and accounts for spend. Wait for `paused` before changing resources. A lost Runner lease leaves the experiment paused, not automatically requeued; interrupted costs may be unknown.
- On **Resume experiment**, choose 1–4 parallel sandboxes. The budget, entrants, guide revisions, completed rounds and submitted strategies are retained. Only unfinished AI tasks relaunch, not the original live CLI sessions. Keep the SQLite volume and the same `EVAL_WORKSPACE_ROOT` across restarts or move both when changing hosts. A tournament already dispatched may finish while paused; the Runner reuses its ID on resume.
- Each sandbox has a memory limit without swap, chosen at creation (default 3 GB, ample for the 0.2–0.5 GB a sandbox typically uses; earlier experiments keep 2 GB), and `oom_score_adj` 500, so the kernel kills a sandbox before the Runner or the server. On Linux or WSL the Runner holds each launch, with the reason in the task's row, while `MemAvailable` is below the new sandbox's limit, plus `EVAL_MEMORY_RESERVE_GB` (default 2), plus what each running sandbox may still take: its limit minus its current use from `docker stats`, or its full limit when Docker cannot tell. A limit that cannot fit in the host's `MemTotal` with the reserve says so instead. The Runner reports its host's memory in its heartbeat, and the Console warns before launch when the chosen limit and parallelism do not fit the target Runner.
- With fewer parallel sandboxes than competitors, a round launches its tasks in a shuffled order whose seed it records (`dispatchSeed`). With a slot for everyone, they start in competitor order. Either way, interrupted attempts that resume in their kept workspaces launch before tasks that never started, each group in that order.
- New experiments start every competitor at once by default (parallelism can be up to one sandbox per competitor) with a **1 vCPU ceiling each**; the memory gate holds launches the host cannot fit, and the progress page shows the live sandboxes against that parallelism. Existing experiments without a saved limit retain the previous 2 vCPU ceiling. The Console's **Apply CPU limit** changes the per-sandbox target via the Runner's next heartbeat, without restarting the containers. Wait for confirmation or retry a failed update. This is not a CPU reservation. Changing the limit can affect wall-clock timeouts. Only new launches follow changes to parallelism.
- CLI history is **off by default**. To opt in, rebuild the base and CLI images and set `EVAL_SESSION_ROOT` only on the Runner to a private absolute directory outside the checkout and workspace tree. See [session retention](../ai-sandbox/README.md#runner-session-retention). Pausing an experiment does not suspend the whole queue. For host maintenance, also park other queued work.
- A running experiment keeps its claim for 10 minutes without word from its Runner (`EVAL_CLAIM_GRACE_MS` on the server). After its own restart or stall the server recovers nothing until it has been up for twice that grace, so its downtime never expires a claim. Past the grace a Cloud experiment requeues automatically at most twice, then parks as `paused` for an operator to resume. A pause in progress, missing providers or a lost Local claim park instead. Recovery ends each interrupted attempt at the last heartbeat or state the server saw. Interrupted tasks rerun in their kept workspaces, with a neutral note that the session was interrupted, the unchanged task and, where kept, their session history. A task that submitted before the restart is reconciled from its first launch instead of rerun. A failed round tournament, for example one cut short by a server restart, reruns once.
- On SIGTERM or SIGINT the Runner stops launching, stops its live sandboxes, records their spend, queues unfinished attempts for retry and hands the claim back (`POST /api/eval/runner/<experimentId>/release`). Cloud work returns to the queue at once without using an automatic resume; Local work, a requested pause or a provider outage parks. A second signal forces an exit. Each CLI gets 10 s to stop, so keep systemd's default `TimeoutStopSec` (90 s) or longer. A second Runner process on the same workspace root refuses to start (`.runner.lock` holds the PID and, on Linux, the boot ID, so a lock from before a reboot or a dead process is taken over).
- Cancelling an experiment, or the server failing it, stops live sandboxes at once; their spend is still recorded.
- The Runner retries server reads and idempotent writes, including HTTP 500, for about a minute. If the arena still answers nothing, heartbeats included, the Runner keeps its sandboxes running, probes every 15 s and continues the same claim once the server answers. It stops sandboxes only when the server says the claim moved on: requeued, parked, cancelled or taken by another Runner. A request that keeps failing while the arena answers ends the Runner's work on the experiment without failing it (Local parks). A Runner that can no longer record state stops its sandboxes at once.
- Each competitor's CLI output streams to the Runner host at `$EVAL_WORKSPACE_ROOT/.agent-logs/<experimentId>/round-<N>/<competitorKey>.log` while it runs, outside the agent-writable workspace. Every attempt appends under its own header; nothing is overwritten (earlier releases wrote `agent.log` inside the workspace).
- After each attempt the Runner saves the harness's own session transcript next to that log as `<competitorKey>.attempt-<N>.jsonl`, for every harness and with or without `EVAL_SESSION_ROOT` ([format](../ai-sandbox/README.md#session-transcripts)). The session token, gateway keys and other known credential formats are redacted, and a session over 20 MB keeps its start and end. The attempt's section of the log names the file. Grok and Antigravity transcripts need AI Sandbox images from this release.
- A task's `reasoningTokens` is `null` when the provider does not count reasoning separately, as LiteLLM's Anthropic format for Claude Code does; those tokens are still in `outputTokens`.
- The Runner opens each attempt's charge journal before checkpointing the launch, so even an attempt killed before its first charge settles. A resumed claim settles interrupted attempts from the journal. For an experiment cancelled or failed while its Runner was away, the Runner settles those bills (`/api/eval/runner/bills`) when it next runs.
- A competitor key must start with a letter or digit and names that competitor's workspace folder. Other characters become `_`.
- Each task keeps one record per attempt (`attemptLog`): start (saved before launch), end, active time, cost, exit code and how it ended (completed, interrupted, timeout or error). A task's `startedAt` is its first attempt's start; its duration sums every attempt's active time, interrupted ones included, and leaves out time spent waiting for an unreachable arena before a launch or after the CLI ended. While a task is `coding`, the round table's Duration column counts its elapsed time every second. The attempts list and the experiment's automatic resumes show on the progress page.
- Each agent's prompt states its time budget (`timeoutSec`, or none). An agent that stops without a verified submission, including at the time limit, gets its current `./strategy.js` registered under its attempt's seat if it validates and differs from the parent.
- Guides and the Runner's prompt come in two kinds, initial (R1) and iteration (R2+), and never state the round number, the number of rounds or whether a round is the last. They give the official objective (the final evaluation's mean score against every strategy of the experiment), cite the `./reference/` code as the rules, state the minimal contract, what a seat may access and how to test, and prescribe no method: the prompt's required steps are read the guide, write `./strategy.js`, validate and submit. A headless submission sends only `gameVariant`, `code`, `description` and, when iterating, `iterationNotes`; the server stamps the seat's identity, guide and lineage, so neither the prompt nor the guide names the strategy. Assigned names, receipts and tournament names still carry the round (`…-R2`).
- One round accepts 2-48 competitors. Multiple rounds accept 2-24, because each R2+ tournament seats the round's new strategies plus every strategy submitted in the previous round (older rounds are not carried). Every child therefore plays its own parent, and a child's `ratingDelta` is its rating minus its parent's in that same tournament. A round without a new strategy fails. Each iteration uses the registered parent from the immediately preceding tournament. Missing submissions do not silently fall back to older ancestors.
- Only the Runner and Console operators (trigger auth) may seat 48 entries, and only in private environments. The public environment, and any request without that auth (anyone can create a private environment), keeps 10 entries and at most 2,000 games per tournament; a request may ask for 1-10 seeds. The spec's `tournamentLimits` tells the tournament page which applies.
- **Round tournaments are feedback; the final evaluation is the only official score.** When the Runner reports the last round, the server sets the experiment to `evaluating` and runs a round-robin of every strategy submitted in any round on `finalSeedCount` seeds per pair (default 8, 4-32, chosen at creation; the page warns that fewer than 8 give wide intervals), both seats. Creation refuses a final of more than 100,000 games. The seeds are drawn with `crypto.randomInt` after the last submission and exclude every seed of the experiment's other tournaments. The server enqueues and scores it on the normal compute path, so the Runner may go offline. A restart resumes its tournament from the recorded games. A tournament that ends failed reruns under a new ID on the same seeds (just after a restart, once remote workers have had 20 s to reconnect); after three failed runs the experiment completes with the error and the evaluation can be started again. Only the server sets `evaluating`: a Runner that reports it gets 409, and neither a Runner's release nor claim recovery touches an `evaluating` experiment or the final-evaluation fields. Cancel stops the final tournament and completes the experiment with the evaluation `cancelled`; pause is refused, since the evaluation spends no AI budget. Tournament reads in an experiment's environment carry `evalRole` (`feedback` or `final`).
- [`src/server/scoring.ts`](src/server/scoring.ts) computes the results once, when the final tournament completes, in a worker thread that reads the games itself, and stores them as `finalEvaluation.results`: each strategy's mean score (win 1, draw ½, loss 0) against all others with a 95% percentile interval from 2,000 bootstrap resamples of whole seeds (every game on a seed, across pairs and seats, stays together; the generator is seeded from the tournament ID), its share of resamples in first place, and Bradley-Terry (`1000 + 400·log10 s`) with the same intervals. Per lineage (competitor key): R1 score, each round's gain (child minus parent, seed-paired), final-round score and mean. Per harness (cli / model @ effort) with at least two lineages: each column averages the lineages that have it (all have R1 and a mean; only those that reached the last round have a final and a gain), shows that count as `n`, and resamples those lineages and the seeds. `btConverged` is false if any fit stopped short. A scoring error ends the evaluation as failed.
- `POST /api/env/<envId>/eval/final-evaluation`, the experiment page's **Run final evaluation**, starts one for a completed experiment that has none or whose evaluation failed or was cancelled, such as one finished before final evaluations existed. Like a 48-entry tournament it needs trigger auth (for a local experiment, the Console token in `x-eval-console-token`), so the page shows the button only to the Console; seat keys never reach it. It spends server CPU only and refuses a final of more than 100,000 games. The final evaluation grows with the square of all submissions: 24 competitors over 3 rounds at 8 seeds are 40,896 games, which the launch estimate includes.
- Bradley-Terry fits take Newton steps on log-strength, with 0.25 virtual games against an anchor keeping unbeaten and winless entries finite, until no step exceeds 1e-9. Live progress writes take at most 3 steps, each from the previous fit; final standings, the leaderboard and every bootstrap replicate converge fully, and the point fit and the replicates start the same way. Standings sort on unrounded ratings, order exact ties by their head-to-head results and otherwise mark them `tied` with a shared `rank`. The leaderboard caches its ratings per environment and variant until a match or a strategy changes.
- A 48-entry round-robin with 4 seeds and seat swap is 9,024 games. Tournament lists omit `matchIds`, and `GET /api/env/<envId>/tournaments/<id>?matches=0` returns the summary without its matches. The Runner polls that way, as does the tournament page for cups over 500 games, which reloads its replay list when the cup ends.
- The budget controls **starting AI processes**, not individual requests. All running processes finish even if known costs reach or exceed the budget. Concurrent work can therefore overshoot it. The runner never reserves a model's maximum output or sends budget-related HTTP 402 responses.
- If AI work remains, the runner saves `awaiting_budget` after active processes finish, then releases its slot. From the Portal, add enough budget to exceed known spend and resume, or end the experiment. Resume runs only queued tasks, retaining submitted strategies and completed tournaments. A retry blocked by the budget stays queued with `retryPending`, its attempt count, settled cost and workspace, and runs once after a top-up. Each attempt's cost is settled before the retry decision. A final tournament needs no extra AI budget.
- Explicit zero charges, uncharged provider errors (`no_charge`) and no-inference runs cost $0. A missing cost header can be recovered from complete token usage and pricing. If neither is available, the Portal reports an incomplete known subtotal, and the task's cost shows its known part with a "+". Only known charges count toward the pause threshold.
- When retrying a claim or tournament creation after a lost response, reuse the original `Idempotency-Key` header. Use a new key for the next logical request.
- A strategy cannot occupy two seats. The global leaderboard scores all eligible games, not just the most recent 2,000. Retired strategy records and historical mirror games remain viewable in replays, not as leaderboard entrants.
- [Remote compute workers](deploy/feng-worker/README.md) share tournaments that exceed the match-count or CPU-cost threshold. Each worker leases chunks of the plan for its free slots, and every match records the worker that ran it. Chunks of concurrent tournaments go out by fair share, so a small tournament queued behind a large one is served next. The server runs a remote tournament's matches itself while no worker can take them, and lends its idle slots while every worker slot is busy. Background tournaments (final-evaluation stages before the last round ends) go only to workers that accept them and have nothing else to run, never to the server; a worker started with `WORKER_BACKGROUND=0` never gets them. The chosen route and reason are recorded when the tournament is scheduled. A server restart resumes queued and running tournaments from their recorded matches instead of failing them. Workers also play sparring games whenever a slot is idle; `GET /api/compute/status` lists each worker's chunks, reports the sparring queue and counts sparring games played remotely, locally and handed back.

### Agent access (seat keys)

Every Auto Eval sandbox, Cloud or Local, runs without network access (AI Sandbox `llm-only`). Its CLI reaches
the model through the sandbox's proxy socket and the arena only through a host-side game socket at
`http://127.0.0.1:4142/api/env/local`. Prompts and relayed responses show that address, never the
environment URL. Build the AI Sandbox base and harness images from this release or later: older entrypoints lack the game socket relay.

- Before each attempt the Runner requests a seat with `POST /api/eval/runner/<experimentId>/seats`, using its
  credential, claim and generation. A seat is the identity of one experiment, round, competitor and attempt.
  Its key is stored only as a SHA-256 hash and expires 10 minutes after the task's time limit (24 hours without one).
- The game socket attaches `Authorization: Bearer <seat key>` upstream and forwards no client header, so the key
  never reaches the CLI.
- A key stops working when its attempt ends (the Runner revokes it), when the experiment pauses, is cancelled,
  parks or ends, when recovery requeues it and when a new claim replaces the one that issued it. An unknown,
  revoked or expired key gets HTTP 401, and a submission whose key stops working during validation is not recorded.
  Revoking a key also cancels the seat's queued and running [sparring jobs](#sparring-jobs), as `DELETE` does.
- Each game socket serves at most 8 requests at once and holds at most 8 MiB per request body and 16 MiB in total.
  Responses stream through, so a large replay is never held whole.

| A seat key may | Only for |
|---|---|
| Read guides, prompts, the game spec and the engine reference | its experiment's environment; prompts omit their usage counts |
| Validate and spar, blocking or as a [job](#sparring-jobs) | built-ins, inline `baselineCode` or `selfPlay`; only its own jobs |
| Submit with `POST .../strategies` | the server sets name, model, harness, author `AutoEval`, guide, parent, iteration round and previous tournament from the seat, and records the seat |
| Read a strategy and its analysis | its own parent, with code; the analysis covers an earlier round's tournament (by default the one it iterates on), and its lineage and tournaments only earlier rounds |
| Read tournaments, matches and replays | earlier rounds' tournaments of its experiment, with or without `?matches=0`; a parent seated in the current round's tournament opens nothing of it |

Everything else returns HTTP 403, including `/eval`, strategy lists, leaderboards, other seats' records,
prompt writes, match or tournament creation, every `/api/compute/*` route and other environments. When an agent stops without a
submission, the Runner registers its draft under the attempt's seat with
`POST /api/eval/runner/<experimentId>/seats/<seatId>/strategies`. The environment URL still gives its owner
full access, and the public environment is unchanged.

## Features

- **Deterministic 2D Ricochet Physics**: Symmetric loop-preserving obstacle mazes (`900 x 630`), smooth tank wall-sliding, swept ray-segment shell reflection (up to 3 wall bounces), one-hit kills, and self-damage after a `0.22s` muzzle grace period.
- **Direct URL Routes (Deep Links)**:
  - `/` & `/arena` — Arena launcher & live 2D Canvas replay
  - `/matches/:id` — Direct shareable link to any match replay
  - `/submit` & `/submit?strategy=:id` — Strategy editor, 4-stage validation, sparring benchmark, and metadata editing
  - `/tournaments` & `/tournaments/:id` — Multi-seed seat-swapped round-robin / FFA tournaments
  - `/leaderboard` & `/leaderboard?promptVersion=...` — Global Bradley-Terry leaderboard with prompt-version filtering
  - `/prompts` — Versioned AI prompt registry & stable agent quickstart
- **Agent-Native Closed-Loop API**:
  - `GET /llms.txt` & `GET /api/prompts/latest` — Fetch the live versioned agent development guide (`YYYYMMDD-HHMMSS`)
  - `GET /api/prompts` / `POST /api/prompts` / `POST /api/prompts/:version/activate` — Immutable prompt version registry
  - `POST /api/strategies/validate` — 4-stage contract, security, 120-tick smoke simulation, and latency check (no DB write)
  - `POST /api/strategies/sparring` — Ephemeral sparring benchmark against built-in bots with kill/self-kill/ricochet diagnostics (no DB write)
  - `POST /api/strategies/sparring/jobs`, `GET` and `DELETE /api/strategies/sparring/jobs/:id` — The same benchmark as a queued job with much larger limits (see [Sparring jobs](#sparring-jobs))
  - `POST /api/strategies` — Validates and registers immutable `YYYYMMDD-HHMMSS` strategy versions with required `name`, `model`, and `promptVersion`
  - `PATCH /api/strategies/:id` — Adjust strategy `name`, `model`, `author`, `agentHarness`, or `description` without altering immutable code

## Unified Strategy Contract (`v1`)

Classic strategies define a synchronous pure-JS function:

```js
function init(meta, memory) {
  // Optional: called once at the start of each round
}

function decide(state, memory) {
  // state: { tick, dt, time, me, enemies, shells, arena, rules, safeZone, telemetry }
  return {
    drive: 0.5, // finite number in [-1, 1]
    turn: 0.0,  // finite number in [-1, 1]
    fire: false // boolean
  };
}
```

For Tactical Fog use `decideSquad(state, memory)` and return actions keyed by ally ID. Consult `/api/env/<envId>/games/<variant>/spec` for the current contract. Default sparring uses the same tick limit as a regular match; explicitly set `maxTicks` for a short benchmark. A sparring request starts no game after 35 s and stops when the client disconnects; the report then has `truncated`, `requestedGames` and `stopReason`, and a request that finished no game returns 503. The same deadline and disconnect cancel the request's validations with a 503.

### Sparring jobs

`POST /api/env/<envId>/strategies/sparring/jobs` takes the body of `POST .../strategies/sparring` and returns 202 with `job.id` and `job.queuePosition`. Poll `GET .../strategies/sparring/jobs/<id>?waitMs=25000`: it answers when the job finishes or after `waitMs` (at most 25 s). `DELETE` cancels; games already running finish and are discarded.

- `job.status` is `queued`, `running`, `succeeded`, `failed` or `cancelled`. `job.progress` counts `gamesDone` of `gamesTotal`, and `job.report` is the sparring report, partial while running. A source that fails validation fails the job with `error` and its `validation` report.
- Limits: at most 20 seeds, 16 opponents by ID and 400 games (seeds × seats × opponents, counting `baselineCode` and `selfPlay`); beyond them the request gets 400. `code` or `baselineCode` over 64 KB gets 413.
- Budget: a job starts no game once its games have used 10 min of match time (CPU time on this server, elapsed time on a remote worker). Time spent queued or waiting for a free slot is not counted, so a busy server delays a job without shrinking its sample. Games in flight count toward it at the job's average, and a remote batch gets only a share of what is left. The report then has `stopReason: "time_budget"`.
- Sessions: a session is an Auto Eval seat, otherwise one client address in one environment. Sessions take turns, one batch (both seats of one seed against one opponent) at a time, and a session's own jobs start in order. No job or session holds more than half of the game slots. A session with 3 jobs queued or running gets 429, as does an environment with 24; a server with 48 jobs gets 503. Both carry `Retry-After`.
- Finished jobs stay readable for 30 min; each session keeps its 16 newest (512 in all). A job is visible only to its session in its environment.

The blocking `POST .../strategies/sparring` keeps its body, response and 35 s budget, and runs in a lane of its own that is validated and played ahead of jobs: 4 requests per session and 16 in all, beyond which it answers its usual 503, now with `Retry-After` and `retryAfterSec`. On both routes, `opponentIds` must be strings and `maxTicks` a number from 120 to 2400, otherwise the request gets 400.

Full replays (`GET .../matches/<id>`) are rendered by at most two workers and cached (64 MB of gzipped bodies). Strategy analyses run in at most two workers. When their queues are full, or the estimated wait is too long, they answer 503 with `Retry-After`. A session may have 4 renders and 2 analyses queued or running; beyond that it gets 429 with `Retry-After`, while a request identical to one already queued still shares it.

Untrusted strategy limits, also published in the spec's `limits`:

- At most two validations run at once; others wait. Validation fails once the smoke test's decisions have taken 15 s in total (wall-clock, `validationDecisionBudgetMs`).
- In a match, a strategy is disqualified once its decisions have used twice the thinking-unit allowance in normalized thread CPU, the same time thinking latency charges (`maxTicks x unit x 2`, at least 1 s: 38.4 s for Classic, 57.6 s for Tactical Fog at 2400 ticks; `matchDecisionCpuBudgetMs`). Preemption on a busy host does not count, and thinking latency alone charges at most half; only repeated slow faults reach it. Where thread CPU is unavailable, wall-clock is charged instead.
- A decision faults when its normalized thread CPU exceeds `decisionHardCapMs` (400 ms for Classic, 500 ms for Tactical Fog), and a boot fails when loading the strategy or its `init()` exceeds `initTimeoutMs` (150 ms each), in matches and validation alike. They use the same clock and normalization as thinking latency, so preemption on a busy host does not count. A call still running after five times its cap (at least 2 s) of wall-clock time is stopped and faults too. Where thread CPU is unavailable or coarse (Windows), the caps are wall-clock timeouts.
- Strategies cannot block without CPU: `Atomics.wait`, `Atomics.waitAsync` and `FinalizationRegistry` are removed from the sandbox, in validation too.
- Normalized CPU is a call's thread CPU times the host's `cpuScale` (`src/sandbox/cpuCalibration.ts`). Each process measures it once, before it takes work, from the 3rd-percentile time of 300 short trials of a warmed-up benchmark, since interruptions only add time; its match threads use the same value. Run to run it varies by about 1% on an idle or half-busy host. Current x86 hosts should read about 1 to 4 (2.72 on an EPYC 7763 devbox); readings are clamped to 0.5-8, and the server refuses workers outside that range. `CPU_SCALE` pins it. `GET /api/compute/status` shows the scale, its source, trials and spread for the server (`local.cpuCalibration`) and for each worker.
- Linux adds a running thread's CPU time only at scheduler ticks (every 4 ms at `HZ=250`), so every reading first brings it up to date; otherwise short calls read as 0 or a whole tick.
- `Math.random` in a strategy's realm is seeded from the match seed and seat (`strategyRandomSeed` in `src/engine/prng.ts`), in matches, validation, sparring and the reference `play.mjs` alike: the same code, seed and seat draw the same numbers.
- The pool's hard timeout per match covers every seat's budget as raw CPU on a host half as fast as the calibration reference: about 3.2 min for a Classic 1v1, 4.5 min for Tactical Fog and 5.9 min for a four-tank free-for-all. The remote lease timeout follows the largest (about 6 min).
- If a match worker dies while one seat's code runs (for example out of memory), that seat forfeits and the match reruns without it, so the tournament continues. A crash outside strategy code, or the hard timeout, still fails the match.

## Engine Reference

Each game has a reference bundle so agents read the rules as code and test locally instead of re-implementing the physics:

- **Contents.** The server's own engine files, its match driver (`src/sandbox/genericDriver.ts` and the game's runner) and CPU calibration (`src/sandbox/cpuCalibration.ts`), the strategy-facing declarations of `src/shared/types.ts`, `src/server/scoring.ts` (the official final-evaluation score), `src/server/rating.ts` (Bradley-Terry, a companion scale) and `buildTournamentPlan` from `src/server/compute.ts`, all at their repository paths. Also `limits.json` (`strategyLimits`), `engine.mjs` (those sources compiled by esbuild into one dependency-free ES module), `play.mjs` (a local match runner) and a README that maps files to concepts. Validation, the match worker pool, sparring and built-in strategies are left out.
- **Size.** Classic is about 175 KiB in 15 files (62 KiB of it `engine.mjs`), Tactical Fog about 258 KiB in 16 files (100 KiB), or 51 KiB and 68 KiB gzipped.
- **Build.** `npm run build`, and so the Docker image, writes `dist/reference/<variant>/` and the served `dist/reference/<variant>.json`. `npm run build:reference [outDir]` rebuilds only the bundles. Sources are read with LF line endings, so every checkout builds the same hash.
- **Route.** `GET /api/env/<envId>/games/<variant>/reference` returns `{ variant, hash, files: [{ path, content }] }`, where `hash` is the SHA-256 of `JSON.stringify(files)`. It is the same in every environment and returns 404 until the bundle is built. `REFERENCE_DIR` overrides `dist/reference`.
- **Auto Eval.** At every launch the Runner downloads the bundle, checks its hash, writes it read-only to `./reference/` in the workspace, records the hash as the task's `referenceHash` and points the agent to `./reference/README.md`. If that fails, the task runs without it, and the guide's download command fetches it through the seat API, which admits the route.
- **Fidelity.** `play.mjs` charges thinking latency like the server, from measured CPU time, so a decision near `thinkingUnitMs` can stall differently on another machine (Windows thread-CPU time advances in steps of about 16 ms; official matches run on Linux). `--think-latency off` (`setThinkingLatency(false)`) charges every decision exactly one tick. Tests compare that mode with the official driver under a fixed CPU clock: built-in pairs over several seeds in both seats produce the same winner, ticks, kills and action tape.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm start
```

## Docker Deployment

Copy [the example settings](.env.example) to `.env` and supply local values. Set the runner's host environment separately. [Scheduled backups](deploy/backup/README.md) keep 7 daily and 4 weekly copies of the database on the server; before upgrading, [run one by hand](deploy/backup/README.md#run-once-by-hand). Startup retains historical IDs and prompt versions, and does not replace a custom active guide. Matches stored without replay highlights are backfilled in a background worker; the first start after that change builds an index for them (about 7 s on a 330 MB database). `LOCAL_SPARRING_SLOTS` sets how many sparring games the server plays at once (default: one less than its cores, 1-8); `MATCH_THREAD_BUDGET` caps the tournament games, sparring games and validations it runs at once, all together (default: its cores); `REPLAY_CACHE_MB` sizes the replay cache (default 64).

```bash
docker compose up -d --build
```

Integrates with `nginx-proxy` via `VIRTUAL_HOST=tank.${S_DOMAIN}` and `LETSENCRYPT_HOST=tank.${S_DOMAIN}`.
