#!/usr/bin/env node
// Load test: concurrent agents sparring, downloading full replays and requesting analyses against a local server build.
//   node scripts/sparring-load.mjs --seed --dist dist --db /tmp/load.db
//   node scripts/sparring-load.mjs --dist dist --db /tmp/load.db --mode jobs --clients 8 --rounds 3
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    dist: { type: "string", default: "dist" },
    db: { type: "string" },
    seed: { type: "boolean", default: false },
    mode: { type: "string", default: "jobs" },
    clients: { type: "string", default: "8" },
    rounds: { type: "string", default: "3" },
    replays: { type: "string", default: "8" },
    slots: { type: "string", default: "" },
    // "client" gives each client its own address and spars it in its own environment, as per-seat keys will separate agents.
    sessions: { type: "string", default: "shared" }
  }
});
if (!args.db || !["jobs", "sync"].includes(args.mode)) {
  console.error("Usage: sparring-load.mjs [--seed] --dist <dir> --db <file> [--mode jobs|sync] [--clients 8] [--rounds 3]");
  process.exit(2);
}
const PROXY_TIMEOUT_MS = 60_000;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tank-load-"));

// Samples the request thread's event-loop delay and the process's memory; closing stdin exits cleanly, so
// NODE_OPTIONS=--cpu-prof can write a profile. Worker threads load --import modules too and must be left alone.
const sampler = path.join(work, "sampler.mjs");
fs.writeFileSync(sampler, `import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  setInterval(() => {
    const m = process.memoryUsage();
    process.stdout.write("LOADSTAT " + JSON.stringify({ t: Date.now(), rss: m.rss, eldMax: h.max / 1e6, eldP99: h.percentile(99) / 1e6 }) + "\\n");
    h.reset();
  }, 500).unref();
  process.stdin.on("end", () => process.exit(0)).resume();
}
`);

async function startServer(dbPath) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--import", pathToFileURL(sampler).href, path.resolve(args.dist, "server/index.js")], {
    env: { ...process.env, PORT: String(port), DB_PATH: dbPath, NODE_ENV: "test", LOCAL_SPARRING_SLOTS: args.slots },
    stdio: ["pipe", "pipe", "inherit"]
  });
  const samples = [];
  let buffered = "";
  await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`Server exited (${code}).`)));
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      let nl;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.startsWith("LOADSTAT ")) samples.push(JSON.parse(line.slice(9)));
        else if (line.includes("listening")) resolve();
      }
    });
  });
  const stop = () => new Promise((resolve) => {
    const kill = setTimeout(() => child.kill(), 15_000);
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.stdin.end();
  });
  return { base: `http://127.0.0.1:${port}`, samples, stop };
}

async function call(method, url, body, identity = false, client = null) {
  const started = performance.now();
  try {
    const res = await fetch(url, {
      method,
      headers: {
        ...(body && { "content-type": "application/json" }),
        ...(identity && { "accept-encoding": "identity" }),
        // The server trusts one proxy hop, which this script stands in for.
        ...(client !== null && { "x-forwarded-for": `10.77.0.${client + 1}` })
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, bytes: text.length, ms: performance.now() - started, retryAfter: Number(res.headers.get("retry-after")) || 0 };
  } catch (err) {
    // What nginx would have turned into a 504.
    return { status: err.name === "TimeoutError" ? "timeout" : "error", json: null, bytes: 0, ms: performance.now() - started };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function seed() {
  fs.rmSync(args.db, { force: true });
  const server = await startServer(path.resolve(args.db));
  try {
    const env = (await call("POST", `${server.base}/api/env`, { label: "load", blindMode: false })).json.environment.id;
    const api = `${server.base}/api/env/${env}`;
    const spec = (await call("GET", `${api}/games/classic/spec`)).json;
    const builtins = (await call("GET", `${api}/strategies?variant=classic`)).json.strategies.filter((s) => s.isBuiltin);
    const ids = [];
    for (let i = 0; i < 8; i++) {
      const code = `${builtins[i % builtins.length].code}\n// load variant ${i}\n`;
      const res = await call("POST", `${api}/strategies`, { name: `Load${i}`, model: "load", promptVersion: spec.activePromptVersion, code });
      ids.push(res.json.strategy.id);
    }
    const tour = (await call("POST", `${api}/tournaments`, { name: "Load Cup", strategyIds: ids, seedCount: 3, baseSeed: 1000 })).json.tournament;
    for (;;) {
      const detail = (await call("GET", `${api}/tournaments/${tour.id}`)).json;
      if (detail.tournament.status !== "queued" && detail.tournament.status !== "running") {
        fs.writeFileSync(`${args.db}.json`, JSON.stringify({ env, strategyIds: ids, matchIds: detail.matches.map((m) => m.id) }));
        console.log(`Seeded ${detail.matches.length} matches (${detail.tournament.status}) in ${env}.`);
        return;
      }
      await sleep(1000);
    }
  } finally {
    await server.stop();
  }
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0;
}

async function load() {
  const { env, strategyIds, matchIds } = JSON.parse(fs.readFileSync(`${args.db}.json`, "utf8"));
  const dbCopy = path.join(work, "arena.db");
  fs.copyFileSync(args.db, dbCopy);
  // The seeding server is killed, so committed pages may still be in the write-ahead log.
  if (fs.existsSync(`${args.db}-wal`)) fs.copyFileSync(`${args.db}-wal`, `${dbCopy}-wal`);
  const server = await startServer(dbCopy);
  const api = `${server.base}/api/env/${env}`;
  const { STARTER_TEMPLATE_CODE: code } = await import(pathToFileURL(path.resolve(args.dist, "builtins/strategies.js")).href);
  const results = [];
  const record = (kind, res, extra = {}) =>
    results.push({ kind, status: res.status, ms: res.ms, bytes: res.bytes, error: res.json?.message ?? res.json?.error, ...extra });
  const started = performance.now();

  const client = async (c) => {
    const as = args.sessions === "client" ? c : null;
    const spar = args.sessions === "client"
      ? `${server.base}/api/env/${(await call("POST", `${server.base}/api/env`, { blindMode: true })).json.environment.id}`
      : api;
    for (let round = 0; round < Number(args.rounds); round++) {
      const body = { gameVariant: "classic", code: `${code}\n// client ${c} round ${round}\n`, seeds: [c * 100 + round, c * 100 + round + 50, c * 100 + round + 75] };
      if (args.mode === "sync") {
        const res = await call("POST", `${spar}/strategies/sparring`, body, false, as);
        record("sparring", res, { games: res.json?.report?.totalGames ?? 0 });
      } else {
        const t0 = performance.now();
        let res = await call("POST", `${spar}/strategies/sparring/jobs`, body, false, as);
        while (res.status === 429 || res.status === 503) {
          record("job-refused", res);
          await sleep((res.retryAfter || 5) * 1000);
          res = await call("POST", `${spar}/strategies/sparring/jobs`, body, false, as);
        }
        let job = res.json?.job;
        while (job && (job.status === "queued" || job.status === "running")) {
          const poll = await call("GET", `${spar}/strategies/sparring/jobs/${job.id}?waitMs=25000`, null, false, as);
          record("job-poll", poll);
          job = poll.json?.job;
        }
        record("sparring", { status: job?.status ?? res.status, ms: performance.now() - t0, bytes: 0, json: job ?? res.json }, {
          games: job?.report?.totalGames ?? 0
        });
      }
      for (let k = 0; k < Number(args.replays); k++) {
        const id = matchIds[(c * 7 + round * 13 + k * 5) % matchIds.length];
        record("replay", await call("GET", `${api}/matches/${id}`, null, true, as));
      }
      record("analysis", await call("GET", `${api}/strategies/${strategyIds[c % strategyIds.length]}/analysis`, null, false, as));
    }
  };
  await Promise.all(Array.from({ length: Number(args.clients) }, (_, c) => client(c)));
  const wallSec = (performance.now() - started) / 1000;
  await sleep(600);
  await server.stop();

  const summary = {};
  for (const kind of [...new Set(results.map((r) => r.kind))]) {
    const rows = results.filter((r) => r.kind === kind);
    const ms = rows.map((r) => r.ms);
    const statuses = {};
    const errors = {};
    for (const r of rows) {
      statuses[r.status] = (statuses[r.status] || 0) + 1;
      if (r.error) errors[r.error] = (errors[r.error] || 0) + 1;
    }
    summary[kind] = {
      n: rows.length,
      statuses,
      ...(Object.keys(errors).length > 0 && { errors }),
      p50: Math.round(percentile(ms, 50)),
      p95: Math.round(percentile(ms, 95)),
      max: Math.round(Math.max(...ms)),
      ...(kind === "sparring" && { games: rows.reduce((n, r) => n + r.games, 0) }),
      ...(kind === "replay" && { mb: Number((rows.reduce((n, r) => n + r.bytes, 0) / 1e6).toFixed(1)) })
    };
  }
  const rss = server.samples.map((s) => s.rss / 1e6);
  console.log(JSON.stringify({
    mode: args.mode, sessions: args.sessions, clients: Number(args.clients), rounds: Number(args.rounds), wallSec: Number(wallSec.toFixed(1)), summary,
    server: {
      peakRssMb: Math.round(Math.max(...rss)),
      meanRssMb: Math.round(rss.reduce((a, b) => a + b, 0) / rss.length),
      maxEventLoopDelayMs: Math.round(Math.max(...server.samples.map((s) => s.eldMax))),
      p99EventLoopDelayMs: Math.round(percentile(server.samples.map((s) => s.eldP99), 99))
    }
  }, null, 2));
}

try {
  await (args.seed ? seed() : load());
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
