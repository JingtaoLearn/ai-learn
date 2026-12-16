# Tank Arena

2D ricochet maze tank AI strategy competition platform built with TypeScript, React, Vite, Fastify, and Node 22 built-in SQLite (`node:sqlite`).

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
  - `POST /api/strategies` — Validates and registers immutable `YYYYMMDD-HHMMSS` strategy versions with required `name`, `model`, and `promptVersion`
  - `PATCH /api/strategies/:id` — Adjust strategy `name`, `model`, `author`, `agentHarness`, or `description` without altering immutable code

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
