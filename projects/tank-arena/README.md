# Tank Arena

2D ricochet maze tank AI strategy competition platform built with TypeScript, React, Vite, Fastify, and Node 22 built-in SQLite (`node:sqlite`).

## Features

- **Deterministic 2D Ricochet Physics**: Symmetric loop-preserving obstacle mazes (`900 x 630`), smooth tank wall-sliding, swept ray-segment shell reflection (up to 3 wall bounces), one-hit kills, and self-damage after a `0.22s` muzzle grace period.
- **Unified Strategy Interface (`v1`) & 4-Stage Validator**:
  1. Static security & JavaScript syntax audit (blocks `require`, `import`, `process`, `fetch`, `eval`, timers, prototype escapes).
  2. Unified contract verification (`decide(state, memory)` + optional `init(meta, memory)`).
  3. 120-tick real physics smoke simulation across 2 deterministic ricochet maps inside an isolated `worker_threads` + `node:vm` sandbox.
  4. Per-tick latency budget verification (`<= 8ms` avg, `<= 25ms` peak).
- **Interactive Web Platform**:
  - **Arena & Replay**: Launch 1v1 duels or 3-4 tank free-for-all matches with fixed or random seeds, and inspect Canvas playback (shell trails, wall-bounce sparks, kill blasts, timeline scrubbing, speed control).
  - **Submit & Validate**: Online code editor, one-click starter template, one-click AI prompt copy, live 4-stage validation diagnostics, immutable version history, and duplicate-code deduplication.
  - **Tournaments & Bradley-Terry Leaderboard**: Multi-seed round-robin and FFA tournaments with automatic seat swapping to eliminate spawn bias, Bradley-Terry ratings, and head-to-head win matrices.

## Unified Strategy Contract (`v1`)

Every submitted strategy must define a synchronous pure-JS function:

```js
function init(meta, memory) {
  // Optional: called once at the start of each round
}

function decide(state, memory) {
  // state: { tick, dt, time, me, enemies, shells, arena: { width, height, walls }, rules }
  return {
    drive: 0.5, // finite number in [-1, 1]
    turn: 0.0,  // finite number in [-1, 1]
    fire: false // boolean
  };
}
```

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm start
```

## Docker Deployment

```bash
docker compose up -d --build
```

Integrates with `nginx-proxy` via `VIRTUAL_HOST=tank.${S_DOMAIN}` and `LETSENCRYPT_HOST=tank.${S_DOMAIN}`.
