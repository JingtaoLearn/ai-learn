import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { test } from "node:test";
import fsReal from "node:fs";
import os from "node:os";
import http from "node:http";
import {
  agentLog, diskFloor, dispatchOrder, lockWorkspace, MAX_STRATEGY_BYTES, memoryNeededGb, mountSkills, readChangedStrategy,
  readMemInfo, diskCondition, resumeNotice, Runner, writeSafeFile
} from "../scripts/eval-runner.mjs";
import { createExperimentBudget } from "../scripts/eval-budget.mjs";

// What a sandboxed CLI does: plain HTTP to its game socket.
function seatRequest(socketPath, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, headers }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => resolve({ status: res.statusCode, data, retryAfter: res.headers["retry-after"] }));
    });
    req.once("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test("only actual spend affects launch decisions; known zero and unknown cost are distinct", () => {
  const exp = { totalCostUsd: 0, maxTotalCostUsd: 1 };
  const budget = createExperimentBudget(exp);
  assert.deepEqual(budget.startTask().finish({ cost: { source: "unavailable", totalUsd: 0 }, proxy: { requests: [] } }), { usd: 0, incomplete: false, unmeteredRequests: 0, totalRequests: 0 });
  assert.deepEqual(budget.startTask().finish({ cost: { source: "header", totalUsd: 0 } }), { usd: 0, incomplete: false, unmeteredRequests: 0, totalRequests: 0 });
  assert.ok(!exp.costIncomplete);
  const task = budget.startTask();
  task.onInferenceCost(0.4);
  task.onInferenceCost(null);
  assert.deepEqual(task.finish({ cost: { source: "unavailable", totalUsd: 0.4 } }), { usd: 0.4, incomplete: true, unmeteredRequests: 1, totalRequests: 2 });
  assert.equal(exp.costIncomplete, true);
  assert.equal(exp.totalCostUsd, 0.4);
  assert.equal(budget.exhausted(), false);
});

test("rounding individual calls never leaves room for an extra process at the threshold", () => {
  const exp = { totalCostUsd: 0, maxTotalCostUsd: 1 };
  const budget = createExperimentBudget(exp);
  const task = budget.startTask();
  for (const usd of [0.333333333, 0.333333333, 0.333333334]) task.onInferenceCost(usd);
  task.finish({ cost: { source: "header", totalUsd: 1 } });
  assert.equal(budget.exhausted(), true);
  assert.equal(exp.totalCostUsd, 1);
});

function runnerHost({ sandbox = {}, fs, respond = () => ({ ok: true }), sleep } = {}) {
  const requests = [];
  const errors = [];
  const waits = [];
  // Simulated time: only the Runner's own waits move it.
  const clock = { now: Date.UTC(2026, 0, 1) };
  const runner = new Runner({
    serverUrl: "https://arena.invalid",
    runnerId: "local-runner",
    workspaceRoot: "memory",
    fs,
    now: () => clock.now,
    dispatchSeed: () => 0,
    sandbox: {
      SUPPORTED_CLIS: ["codex", "pi", "antigravity"],
      listModels: async () => [],
      runDoctor: async () => ({ images: {} }),
      ...sandbox
    },
    async fetch(url, { method = "GET", body, headers, signal }) {
      const { pathname, search } = new URL(url);
      const request = { path: pathname, search, method, body: body && JSON.parse(body), headers, signal };
      requests.push(request);
      const reply = await respond(request);
      return reply instanceof Response ? reply : Response.json(reply);
    },
    sleep: async (ms) => {
      waits.push(ms);
      clock.now += ms;
      await sleep?.(ms);
    },
    logger: { log() {}, error: (...args) => errors.push(args.join(" ")) }
  });
  return { runner, requests, errors, waits, clock };
}

test("startup advertises coding compatibility separately from verified local images and scopes recovery", async () => {
  const { runner, requests, errors } = runnerHost({
    sandbox: {
      listModels: async () => [
        { id: "text-chat", clis: ["pi"] },
        { id: "gemini", clis: ["pi", "antigravity"] },
        { id: "voice", clis: [] }
      ],
      runDoctor: async () => { throw new Error("Doctor offline"); }
    }
  });

  await runner.start();

  const heartbeat = requests.find((r) => r.path === "/api/eval/runner/heartbeat").body;
  assert.deepEqual(heartbeat.models, ["text-chat", "gemini"]);
  assert.deepEqual(heartbeat.modelClis, { "text-chat": ["pi"], gemini: ["pi", "antigravity"] });
  assert.deepEqual(heartbeat.clis, []);
  assert.match(errors.join("\n"), /Doctor offline/);
  assert.deepEqual(requests.find((r) => r.path === "/api/eval/runner/recover").body, { runnerId: "local-runner" });
});

test("Local catalog mode reads a host key, advertises eligible models and observes revocations without claiming", async t => {
  const { createLiteLLMSandbox } = await import("../scripts/eval-litellm.mjs");
  const root = fsReal.mkdtempSync(path.join(os.tmpdir(), "eval-catalog-"));
  t.after(() => fsReal.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "model.key");
  fsReal.writeFileSync(file, "fixture-inference\r\n", { mode: 0o600 });
  const config = {
    EVAL_LOCAL_RUNNER_TOKEN: "fixture-runner".padEnd(32, "-"), LITELLM_BASE_URL: "https://model-catalog.invalid",
    LITELLM_API_KEY_FILE: file, AI_SANDBOX_IMAGE_TAG: "offline"
  };
  let ids = ["alpha", "beta-chat", "gemini-test", "voice-tts", "embed", "*", "a,b", "x".repeat(65)];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://model-catalog.invalid/v1/models");
    assert.equal(init.headers.Authorization, "Bearer fixture-inference");
    assert.equal(init.redirect, "error");
    return Response.json({ data: ids.map(id => ({ id })) });
  });
  const client = createLiteLLMSandbox(config, { catalog: true });
  const beats = [];
  const runner = new Runner({
    target: "local", token: config.EVAL_LOCAL_RUNNER_TOKEN, runnerId: "desk",
    serverUrl: "https://arena.invalid", workspaceRoot: root,
    sandbox: {
      ...client,
      runDoctor: async () => ({ images: Object.fromEntries(client.SUPPORTED_CLIS.map(cli => [cli, { present: true }])) })
    },
    async fetch(url, { body, headers }) {
      assert.equal(url, "https://arena.invalid/api/eval/runner/heartbeat");
      assert.equal(headers.Authorization, `Bearer ${config.EVAL_LOCAL_RUNNER_TOKEN}`);
      assert.ok(!body.includes("fixture-inference"));
      beats.push(JSON.parse(body));
      return Response.json({ ok: true });
    }
  });
  await runner.start();
  assert.deepEqual(beats[0].models, ["alpha", "beta-chat", "gemini-test"]);
  assert.ok(beats[0].modelClis["gemini-test"].includes("antigravity"));
  assert.ok(!beats[0].modelClis["beta-chat"].includes("codex"));
  ids = ["new-model"];
  await runner.refreshModels();
  await runner.sendHeartbeat();
  assert.deepEqual(beats[1].models, ["new-model"]);
  assert.equal(await runner.pollOnce(), null);
});

test("mixed Local catalog pins Claude seats to native Messages even when a source disappears", async t => {
  const { createLiteLLMSandbox } = await import("../scripts/eval-litellm.mjs");
  let live = true;
  let primary = true;
  const messages = {
    async listModels() {
      if (!live) throw new Error("offline");
      return ["claude-demo", "not-a-claude", "claude-demo"];
    },
    async send() { throw new Error("No inference in a catalog check"); }
  };
  t.mock.method(globalThis, "fetch", async () => {
    if (!primary) throw new Error("offline");
    return Response.json({ data: [{ id: "base" }, { id: "local/claude-demo" }] });
  });
  const client = createLiteLLMSandbox({
    LITELLM_BASE_URL: "https://model-catalog.invalid", LITELLM_API_KEY: "fixture-model",
    EVAL_LOCAL_MODELS: "base,local/claude-demo"
  }, { messages });
  const all = await client.listModels();
  assert.deepEqual(all.map(m => m.id), ["base", "local/claude-demo"]);
  assert.deepEqual(all[1].clis.sort(), ["claude", "copilot", "pi"]);
  await assert.rejects(client.runSandbox({ model: "local/claude-demo", cli: "codex" }), /unavailable/i);
  primary = false;
  assert.deepEqual((await client.listModels()).map(m => m.id), ["local/claude-demo"]);
  primary = true;
  live = false;
  assert.deepEqual((await client.listModels()).map(m => m.id), ["base"]);
  await assert.rejects(client.runSandbox({ model: "local/claude-demo", cli: "claude" }), /unavailable/i);
});

test("a native catalog keeps Claude IDs and the limits their Messages client advertises", async () => {
  const { nativeCatalog } = await import("../scripts/eval-litellm.mjs");
  const catalog = nativeCatalog([
    "claude-plain",
    { id: "claude-big", max_input_tokens: 1_000_000, max_tokens: 128_000 },
    { id: "claude-half", max_input_tokens: 200_000, max_tokens: -1 },
    { id: "not-a-claude", max_input_tokens: 1 },
    null,
    { max_input_tokens: 5 }
  ]);
  assert.deepEqual([...catalog], [
    ["claude-plain", undefined],
    ["claude-big", { maxInputTokens: 1_000_000, maxOutputTokens: 128_000 }],
    ["claude-half", { maxInputTokens: 200_000 }]
  ]);
});

test("the game socket attaches the seat key, strips client credentials and hides the environment", async () => {
  const { withSeatApi } = await import("../scripts/eval-seat-api.mjs");
  const envId = "b".repeat(64);
  const origin = "https://arena.invalid";
  const key = `seat_${"k".repeat(43)}`;
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, init });
    return Response.json({ envId, guide: `${origin}/api/env/${envId}/strategies`, echoed: init.headers.authorization });
  };
  await assert.rejects(withSeatApi({ envId, origin, key: "untrusted", fetch }, () => {}), /Invalid private arena/);
  await assert.rejects(withSeatApi({ envId, origin: "http://arena.invalid", key, fetch }, () => {}), /Invalid private arena/);
  await withSeatApi({ envId, origin, key, fetch }, async ({ socketPath, localize }) => {
    const headers = { authorization: "Bearer untrusted", "x-eval-console-token": "c".repeat(64), cookie: "session=untrusted" };
    const send = (method, path) => seatRequest(socketPath, method, path, { headers, body: method === "POST" ? {} : undefined });
    const root = "/api/env/local";
    assert.equal(localize(`${origin}/api/env/${envId}`), `http://127.0.0.1:4142${root}`);
    const guide = await send("GET", `${root}/prompts/initial?format=text`);
    assert.equal(guide.status, 200);
    const relayed = JSON.parse(guide.data);
    assert.equal(relayed.guide, `http://127.0.0.1:4142${root}/strategies`);
    assert.equal(relayed.echoed, "Bearer [seat key]");
    assert.ok(!guide.data.includes(envId) && !guide.data.includes(key));
    for (const path of [`${root}/strategies`, `${root}/strategies/sparring`]) assert.equal((await send("POST", path)).status, 200);
    for (const path of [`${root}/strategies/strat-parent`, `${root}/games/classic/llms-iterate.txt`]) {
      assert.equal((await send("GET", path)).status, 200);
    }
    for (const path of ["/api/eval/runner/claim", `${root}/eval/cancel`, `${root}/tournaments`, "/api/env/public/strategies"]) {
      assert.equal((await send("POST", path)).status, 403);
    }
    for (const path of [`${root}/eval`, `${root}/games/classic/strategies`, `${root}`, "/api/env/public/strategies/x"]) {
      assert.equal((await send("GET", path)).status, 403);
    }
    assert.equal(seen.length, 5);
    for (const { url, init } of seen) {
      assert.ok(url.startsWith(`${origin}/api/env/${envId}/`));
      assert.deepEqual(Object.keys(init.headers).filter(h => h !== "content-type"), ["authorization"]);
      assert.equal(init.headers.authorization, `Bearer ${key}`);
    }
    assert.ok(!JSON.stringify(seen).includes("untrusted"));
  });
});

test("the game socket admits sparring jobs and forwards Retry-After", async () => {
  const { withSeatApi } = await import("../scripts/eval-seat-api.mjs");
  const envId = "b".repeat(64);
  const origin = "https://arena.invalid";
  const key = `seat_${"k".repeat(43)}`;
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([init.method, url]);
    if (url.endsWith("/strategies/sparring/jobs")) return Response.json({ error: "busy" }, { status: 429, headers: { "retry-after": "10" } });
    return Response.json({ job: { id: "spar-1" } });
  };
  await withSeatApi({ envId, origin, key, fetch }, async ({ socketPath }) => {
    const root = "/api/env/local";
    const limited = await seatRequest(socketPath, "POST", `${root}/strategies/sparring/jobs`, { body: {} });
    assert.deepEqual([limited.status, limited.retryAfter], [429, "10"]);
    assert.equal((await seatRequest(socketPath, "GET", `${root}/strategies/sparring/jobs/spar-1?waitMs=25000`)).status, 200);
    assert.equal((await seatRequest(socketPath, "DELETE", `${root}/strategies/sparring/jobs/spar-1`)).status, 200);
    for (const path of [`${root}/strategies/s1`, `${root}/strategies/sparring/jobs`]) {
      assert.equal((await seatRequest(socketPath, "DELETE", path)).status, 403);
    }
  });
  const jobs = `${origin}/api/env/${envId}/strategies/sparring/jobs`;
  assert.deepEqual(seen, [["POST", jobs], ["GET", `${jobs}/spar-1?waitMs=25000`], ["DELETE", `${jobs}/spar-1`]]);
});

test("heartbeats never overlap and the idle notification follows a slow busy heartbeat", async () => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const events = [];
  let active = 0;
  let peak = 0;
  const { runner } = runnerHost({
    async respond({ body }) {
      peak = Math.max(peak, ++active);
      if (body.busy) {
        started.resolve();
        await pending.promise;
      }
      events.push(body.busy);
      active--;
      return { ok: true };
    }
  });
  runner.activeEvalId = "active";
  const first = runner.sendHeartbeat();
  await started.promise;
  const periodic = runner.sendHeartbeat();
  runner.activeEvalId = null;
  const last = runner.sendHeartbeat();
  pending.resolve();
  await Promise.all([first, periodic, last]);
  assert.equal(peak, 1);
  assert.deepEqual(events, [true, false]);
});

test("a lost claim retries transient failures with a deadline and the same key; a new claim is distinct", async () => {
  let attempts = 0;
  const { runner, requests, waits } = runnerHost({
    respond() {
      attempts++;
      if (attempts === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      if (attempts === 2) return new Response("Bad gateway", { status: 502 });
      if (attempts === 3) throw new DOMException("Timed out", "TimeoutError");
      if (attempts === 4) return { experiment: null };
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
  });
  assert.equal(await runner.pollOnce(), null);
  const key = requests[0].headers["Idempotency-Key"];
  assert.ok(key);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((r) => r.headers["Idempotency-Key"] === key && r.signal instanceof AbortSignal));
  assert.equal(new Set(requests.map((r) => r.signal)).size, 4);
  assert.ok(waits.length === 3 && waits[0] > 0 && waits[1] > waits[0] && waits[2] > waits[1]);

  await assert.rejects(runner.pollOnce(), /Unauthorized/);
  assert.equal(requests.length, 5);
  assert.ok(requests.at(-1).headers["Idempotency-Key"]);
  assert.notEqual(requests.at(-1).headers["Idempotency-Key"], key);
});

test("a replayed claim that is already terminal cannot be restarted or overwritten", async () => {
  const experiment = { id: "eval-1", envId: "env", status: "completed" };
  const { runner, requests } = runnerHost({ respond: () => ({ experiment }) });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.equal(requests.some((r) => r.path.endsWith("/state")), false);
});

const jobEnv = "ab".repeat(32);
const jobApi = `/api/env/${jobEnv}`;
// What runSandbox tells shouldLaunch about an llm-only container.
const OFFLINE = { network: "llm-only", dockerNetwork: "none" };
// What a sandbox sees instead of the arena origin and environment.
const seatApi = "http://127.0.0.1:4142/api/env/local";

const GUIDES = {
  classic: { initial: "20261201-090000", iterate: "20261201-090001" },
  "tactical-fog": { initial: "20261201-100000", iterate: "20261201-100001" }
};

// What the arena serves at games/:variant/reference: the hash covers the serialized files array.
function referenceManifest(files = [{ path: "README.md", content: "# Reference" }, { path: "src/engine/prng.ts", content: "export {};" }]) {
  return { variant: "classic", hash: crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex"), files };
}

function jobHost({
  rounds = 1, concurrency = 1, gameVariant = "classic", budget = 5, pinned = true, intercept, run, sleep, setup
} = {}) {
  const experiment = {
    id: "eval-1", envId: jobEnv, name: "Eval", gameVariant, status: "running",
    concurrency, totalRounds: rounds, maxTotalCostUsd: budget, totalCostUsd: 0, timeoutSec: 300,
    seedCount: 2, swapSeats: true, runnerId: "local-runner",
    ...(pinned ? { promptVersions: GUIDES[gameVariant] } : {}),
    rounds: Array.from({ length: rounds }, (_, i) => ({
      round: i + 1, status: "pending", tournamentId: null,
      tasks: ["a", "b"].map((model) => ({
        model, competitorKey: model, cli: "pi", round: i + 1, reasoningEffort: "high",
        strategyName: `${model}-R${i + 1}`, status: "queued", strategyId: null, costUsd: null
      }))
    }))
  };
  const active = { ...GUIDES[gameVariant] };
  const runs = [];
  const strategies = [];
  const seats = new Map();
  const seatByName = new Map();
  let keys = 0;
  let clock = 0;
  const submittedAt = () => new Date(Date.UTC(2026, 0, 1) + ++clock).toISOString();
  setup?.({ experiment, strategies });
  const files = new Map();
  // Change times a test sets; any other file was written long before every deadline.
  const mtimes = new Map();
  const fs = {
    mkdirSync() {},
    chmodSync() {},
    realpathSync: (file) => file,
    existsSync: (file) => files.has(file),
    readFileSync: (file) => files.get(file),
    writeFileSync(file, value, options) {
      if (options?.flag === "wx" && files.has(file)) throw Object.assign(new Error(`EEXIST: ${file}`), { code: "EEXIST" });
      files.set(file, value);
    },
    rmSync: (file) => { files.delete(file); },
    appendFileSync: (file, value) => files.set(file, (files.get(file) ?? "") + value),
    lstatSync: (file) => ({
      isFile: () => files.has(file), isDirectory: () => !files.has(file), isSymbolicLink: () => false,
      mtimeMs: mtimes.get(file) ?? 1
    }),
    readdirSync(dir) {
      const entries = new Map();
      for (const file of files.keys()) {
        if (!file.startsWith(dir + path.sep)) continue;
        const [name, child] = path.relative(dir, file).split(path.sep);
        entries.set(name, { name, isDirectory: () => !!child, isFile: () => !child, isSymbolicLink: () => false });
      }
      return [...entries.values()];
    },
    opendirSync(dir) {
      const entries = fs.readdirSync(dir);
      return { readSync: () => entries.shift() ?? null, closeSync() {} };
    },
    // A file descriptor is the file's path.
    openSync(file) {
      if (!files.has(file)) throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
      return file;
    },
    fstatSync: (fd) => ({
      isFile: () => true, size: Buffer.byteLength(files.get(fd)), mtimeMs: mtimes.get(fd) ?? 1, ctimeMs: mtimes.get(fd) ?? 1
    }),
    readSync: (fd, buf, offset, length, position) => Buffer.from(files.get(fd)).copy(buf, offset, position, position + length),
    closeSync() {}
  };
  // Mirrors the server: a seat's submission carries the seat's stamp whatever the body says; same name,
  // code, provenance and seat is a duplicate; lineage comes from the parent record.
  function register(body, seat = null) {
    const fields = seat ? { ...body, ...seat.stamp } : body;
    const name = fields.name.trim();
    const parent = strategies.find((s) => s.id === fields.parentStrategyId) ?? null;
    const dup = strategies.find((s) =>
      s.name.toLowerCase() === name.toLowerCase() && s.code === fields.code && s.model === fields.model &&
      s.agentHarness === fields.agentHarness && s.promptVersion === fields.promptVersion &&
      s.parentStrategyId === (parent?.id ?? null) && s.basedOnTournamentId === (fields.basedOnTournamentId || null) &&
      s.seatId === (seat?.id ?? null));
    if (dup) {
      dup.submittedAt = submittedAt();
      return dup;
    }
    let id = `s-${name}`;
    for (let n = 2; strategies.some((s) => s.id === id); n++) id = `s-${name}-${n}`;
    const strategy = {
      id, envId: jobEnv, gameVariant: fields.gameVariant || gameVariant, name, code: fields.code, isBuiltin: false,
      model: fields.model, agentHarness: fields.agentHarness, promptVersion: fields.promptVersion,
      parentStrategyId: parent?.id ?? null, iterationRound: seat?.stamp.iterationRound ?? (parent ? parent.iterationRound + 1 : 1),
      basedOnTournamentId: fields.basedOnTournamentId || null, seatId: seat?.id ?? null, submittedAt: submittedAt()
    };
    strategies.unshift(strategy);
    return strategy;
  }
  function issueSeat({ round, competitorKey, attempt, promptVersion }) {
    const task = current.rounds[round - 1].tasks.find((t) => t.competitorKey === competitorKey);
    const previous = current.rounds[round - 2];
    const id = `seat-${round}-${competitorKey}-${attempt}`;
    const seat = {
      id, key: `seat_${String(++keys).padStart(43, "0")}`, revoked: false,
      stamp: {
        gameVariant: current.gameVariant, name: task.strategyName, model: task.model, agentHarness: task.cli,
        promptVersion: current.promptVersions?.[round === 1 ? "initial" : "iterate"] ?? promptVersion,
        parentStrategyId: previous?.tasks.find((t) => t.competitorKey === competitorKey && t.status === "submitted")?.strategyId ?? null,
        basedOnTournamentId: previous?.tournamentId ?? null, iterationRound: round
      }
    };
    seats.set(id, seat);
    seatByName.set(task.strategyName, seat);
    return { seat: { id, expiresAt: "2026-01-01T01:00:00.000Z" }, key: seat.key };
  }

  let current = experiment;
  let tournament;
  const host = runnerHost({
    fs,
    sleep,
    sandbox: {
      listModels: async () => experiment.rounds[0].tasks.map(({ model, cli }) => ({ id: model, clis: [cli] })),
      runDoctor: async () => ({ images: { pi: { present: true } } }),
      async runSandbox(options) {
        // The prompt carries no name; the Runner's workspace is round-<N>/<competitorKey>.
        const round = Number(path.basename(path.dirname(options.workspace)).slice("round-".length));
        const name = current.rounds[round - 1].tasks.find((t) => t.competitorKey === path.basename(options.workspace)).strategyName;
        const root = path.join(options.workspace, "strategy.js");
        runs.push({ name, parent: files.get(root) });
        // A faithful agent submits through its own seat; a foreign record copies the seat's metadata but carries no seat.
        const submit = (submitted, code) => register({ code }, seatByName.get(submitted));
        const foreign = (fields) => register({ ...seatByName.get(name).stamp, ...fields });
        if (run) return run({ options, name, files, mtimes, root, submit, foreign });
        submit(name, `registered ${name}`);
        return { cost: { totalUsd: 0.25, source: "header" } };
      }
    },
    async respond(request) {
      const { path: url, body, method } = request;
      const response = await intercept?.(request, current);
      if (response !== undefined) return response;
      if (url === "/api/eval/runner/claim" || url === `${jobApi}/eval`) return { experiment: current };
      if (url === "/api/eval/runner/heartbeat" || url.endsWith("/telemetry")) return { ok: true };
      if (url === "/api/eval/runner/bills") return { bills: [] };
      if (url === `/api/eval/runner/${experiment.id}/release`) {
        // Mirrors the server: a clean Cloud stop requeues without counting an automatic resume.
        current = { ...body.experiment, status: "queued", runnerId: null };
        return { experiment: current };
      }
      if (url === `/api/eval/runner/${experiment.id}/seats` && method === "POST") {
        return current.status === "running" ? issueSeat(body) : { experiment: current };
      }
      const seatRoute = url.match(/^\/api\/eval\/runner\/[^/]+\/seats\/([^/]+)\/(revoke|strategies)$/);
      if (seatRoute && method === "POST") {
        const seat = seats.get(seatRoute[1]);
        if (seatRoute[2] === "revoke") {
          seat.revoked = true;
          return { ok: true };
        }
        return { strategy: { ...register(body, seat), code: "" } };
      }
      if (url === `/api/eval/runner/${experiment.id}/state`) {
        current = body.experiment;
        return { experiment: current };
      }
      if (url === `${jobApi}/games/${gameVariant}/reference`) return referenceManifest();
      if (url === `${jobApi}/games/${gameVariant}/spec`) {
        return { activePromptVersion: active.initial, activeIteratePromptVersion: active.iterate };
      }
      if (url.endsWith("/strategies") && method === "GET") {
        return { strategies: strategies.map((s) => ({ ...s, code: "" })) };
      }
      if (url.endsWith("/code")) return strategies.find((s) => url.endsWith(`/${s.id}/code`));
      if (url === `${jobApi}/strategies` && method === "POST") {
        const seat = [...seats.values()].find((s) => !s.revoked && request.headers.authorization === `Bearer ${s.key}`);
        if (request.headers.authorization && !seat) return Response.json({ error: "Invalid seat key." }, { status: 401 });
        return { strategy: { ...register(body, seat), code: "" } };
      }
      if (url === `/api/eval/runner/${experiment.id}/tournaments` && method === "POST") {
        tournament = {
          ...body, id: `tour-${current.currentRound}`, status: "queued",
          standings: body.strategyIds.map((strategyId) => ({ strategyId }))
        };
        return { tournament };
      }
      if (tournament && url === `${jobApi}/tournaments/${tournament.id}`) {
        return { tournament: { ...tournament, status: "completed" } };
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }
  });
  const states = () => host.requests.filter((r) => /\/(state|release)$/.test(r.path)).map((r) => r.body.experiment);
  // Emulates an operator top-up: only the paused round returns to pending.
  const topUp = (maxTotalCostUsd) => {
    current = {
      ...current, status: "running", maxTotalCostUsd,
      rounds: current.rounds.map((r) => (r.status === "awaiting_budget" ? { ...r, status: "pending" } : r))
    };
  };
  return { ...host, runs, states, strategies, seats, active, topUp };
}

test("native history is opt-in, isolated by seat and round, and resumed only on retry", async () => {
  const launches = [];
  const host = jobHost({
    rounds: 2,
    run({ options, name, submit }) {
      launches.push([name, options.historyDir, options.resumeHistory]);
      if (launches.length === 1) return { exitCode: 1, proxy: { lastStatus: 502 }, cliVersion: "1.10.0" };
      submit(name, name);
      return { exitCode: 0, cost: { totalUsd: 0, source: "header" } };
    }
  });
  host.runner.historyRoot = path.resolve("private-history");
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "completed");
  const retried = result.rounds[0].tasks[0];
  assert.deepEqual(retried.attemptLog.map(a => a.cliVersion), ["1.10.0", undefined]);
  assert.equal(retried.cliVersion, undefined, "an unlabeled retry is not the previous binary");
  assert.ok(launches[0][1]?.startsWith(host.runner.historyRoot + path.sep));
  assert.equal(launches[0][1], launches[1][1]);
  assert.equal(new Set(launches.map(l => l[1])).size, 4);
  assert.deepEqual(launches.map(l => l[2]), [false, true, false, false, false]);
  const otherDirs = [];
  const other = jobHost({
    setup({ experiment }) { experiment.id = "eval-2"; },
    run({ options, name, submit }) {
      otherDirs.push(options.historyDir);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  other.runner.historyRoot = host.runner.historyRoot;
  assert.equal((await other.runner.pollOnce()).status, "completed");
  assert.ok(otherDirs.every(dir => dir && !launches.some(l => l[1] === dir)));
  const plain = jobHost({
    run({ options, name, submit }) {
      assert.ok(!options.historyDir && !options.resumeHistory);
      submit(name, name);
      return { exitCode: 0, cost: { totalUsd: 0, source: "header" } };
    }
  });
  assert.equal((await plain.runner.pollOnce()).status, "completed");
});

test("a pair missing at dispatch is retried for two minutes, then parks alone while the other pairs run", async () => {
  const host = jobHost();
  let probes = 0;
  host.runner.sandbox.listModels = async () => {
    probes++;
    return [{ id: "a", clis: ["pi"] }];
  };
  const paused = await host.runner.pollOnce();
  assert.equal(paused.status, "awaiting_provider");
  assert.deepEqual(paused.unavailableModels, ["b"]);
  assert.equal(paused.rounds[0].status, "awaiting_provider");
  assert.deepEqual(host.runs.map((r) => r.name), ["a-R1"]);
  assert.equal(paused.totalCostUsd, 0.25);
  const [, b] = paused.rounds[0].tasks;
  assert.deepEqual([b.status, b.attempts, b.attemptLog, b.retryPending], ["queued", undefined, undefined, undefined]);
  assert.match(b.summary, /pi \/ b unavailable/);
  // While it retried, the reason was visible and the task stayed queued.
  assert.ok(host.states().some((s) => s.rounds[0].tasks[1].status === "queued" && /Waiting for pi \/ b/.test(s.rounds[0].tasks[1].summary)));
  const retries = host.waits.filter((ms) => ms === 30_000);
  assert.ok(retries.length >= 4 && retries.length * 30_000 >= 120_000, String(retries.length));
  assert.ok(probes > retries.length);
  assert.equal((await host.runner.pollOnce()).status, "awaiting_provider");
});

test("an inconclusive mixed catalog probe preserves active seats, and removing the image only stops new launches", async t => {
  const { createLiteLLMSandbox } = await import("../scripts/eval-litellm.mjs");
  let offline = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (offline) throw new Error("unreachable");
    return Response.json({ data: [{ id: "a" }, { id: "b" }] });
  });
  const client = createLiteLLMSandbox({
    LITELLM_BASE_URL: "https://model-catalog.invalid", LITELLM_API_KEY: "fixture-model", EVAL_LOCAL_MODELS: "a,b"
  }, { messages: { listModels: async () => ["claude-demo"] } });
  const observed = [];
  const host = jobHost({
    async run({ options, name, submit }) {
      if (name === "a-R1") {
        offline = true;
        await host.runner.refreshCapabilities();
        observed.push(options.signal.aborted, Object.keys(host.runner.modelClis).sort().join());
        offline = false;
        host.runner.sandbox.runDoctor = async () => ({ images: {} });
        await host.runner.refreshCapabilities();
        observed.push(options.signal.aborted);
      }
      if (!options.signal.aborted) submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  host.runner.sandbox = { ...client, runSandbox: host.runner.sandbox.runSandbox, runDoctor: host.runner.sandbox.runDoctor };
  const parked = await host.runner.pollOnce();
  // One failed probe keeps the LiteLLM models advertised; a missing image never interrupts a running agent.
  assert.deepEqual(observed, [false, "a,b,local/claude-demo", false]);
  assert.equal(parked.status, "awaiting_provider");
  assert.deepEqual(parked.rounds[0].tasks.map((t) => t.status), ["submitted", "queued"]);
  assert.deepEqual(host.runs.map((r) => r.name), ["a-R1"]);
});

test("admission needs an installed harness but a discovery timeout does not kill healthy live work", async () => {
  const missing = jobHost();
  missing.runner.sandbox.runDoctor = async () => ({ images: {} });
  await missing.runner.start();
  const unavailable = await missing.runner.pollOnce();
  assert.equal(unavailable.status, "awaiting_provider");
  assert.equal(missing.runs.length, 0);

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const active = jobHost({
    concurrency: 2,
    async run({ options, name, submit }) {
      if (active.runs.length === 2) started.resolve();
      await release.promise;
      if (!options.signal.aborted) submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const run = active.runner.pollOnce();
  await started.promise;
  active.runner.sandbox.listModels = async () => { throw new Error("catalog timeout"); };
  await active.runner.refreshModels();
  release.resolve();
  assert.equal((await run).status, "completed");
});

test("a model that leaves the catalog keeps its live sandbox, then parks only its own pair and never submits its draft", async () => {
  const started = Promise.withResolvers();
  const crashed = Promise.withResolvers();
  const aborted = [];
  let bRuns = 0;
  const host = jobHost({
    concurrency: 2,
    setup({ experiment }) {
      const tasks = experiment.rounds[0].tasks;
      tasks.push({ ...tasks[0], model: "c", competitorKey: "c", strategyName: "c-R1" });
    },
    async run({ name, options, submit, root, files }) {
      if (name === "a-R1") {
        started.resolve();
        await crashed.promise;
        aborted.push(options.signal.aborted);
        submit(name, "completed");
        return { cost: { totalUsd: 0.5, source: "header" } };
      }
      if (name === "c-R1") {
        submit(name, "completed");
        return { cost: { totalUsd: 0.25, source: "header" } };
      }
      bRuns++;
      await started.promise;
      files.set(root, "draft");
      host.runner.sandbox.listModels = async () => ["a", "c"].map(id => ({ id, clis: ["pi"] }));
      await host.runner.refreshModels();
      aborted.push(options.signal.aborted);
      crashed.resolve();
      return { exitCode: 1, proxy: { lastStatus: 503 }, cost: { source: "unavailable" } };
    }
  });
  const paused = await host.runner.pollOnce();
  assert.deepEqual(aborted, [false, false]);
  assert.equal(bRuns, 1);
  assert.equal(paused.status, "awaiting_provider");
  assert.deepEqual(paused.unavailableModels, ["b"]);
  assert.deepEqual(paused.rounds[0].tasks.map(t => t.status), ["submitted", "queued", "submitted"]);
  const b = paused.rounds[0].tasks[1];
  assert.deepEqual([b.retryPending, b.attempts, b.summary], [true, 1, "Provider unavailable. Workspace kept for manual resume."]);
  assert.equal(paused.costIncomplete, true);
  assert.equal(paused.totalCostUsd, 0.75);
  assert.equal(host.strategies.length, 2);
  assert.ok(!host.strategies.some((s) => s.code === "draft"));
  assert.ok(!host.requests.some(r => r.path.endsWith("/tournaments")));
});

test("each sandbox receives its assigned guide revision and its game's entry function", async () => {
  for (const [gameVariant, initial, iterate, entry] of [
    ["classic", "20261201-090000", "20261201-090001", "decide"],
    ["tactical-fog", "20261201-100000", "20261201-100001", "decideSquad"]
  ]) {
    const prompts = new Map();
    const { runner } = jobHost({
      rounds: 2, gameVariant,
      run({ options, name, submit }) {
        prompts.set(name, options.prompt);
        submit(name, `registered ${name}`);
        return { cost: { totalUsd: 0.1, source: "header" } };
      }
    });
    assert.equal((await runner.pollOnce()).status, "completed");
    assert.ok(prompts.get("a-R1").includes(`${seatApi}/prompts/${initial}?format=text`));
    assert.ok(prompts.get("a-R1").includes(`Write your ${entry} strategy in ./strategy.js.`));
    const child = prompts.get("a-R2");
    assert.ok(child.includes(`${seatApi}/prompts/${iterate}?format=text`));
    assert.ok(child.includes(`${seatApi}/strategies/s-a-R1/analysis?tournamentId=tour-1`));
    assert.ok([...prompts.values()].every(prompt => !prompt.includes(jobEnv) && !prompt.includes("arena.invalid")));
    // Each prompt points to ./reference/, and every link in it is the local game socket.
    for (const prompt of prompts.values()) {
      assert.ok(prompt.includes("start with ./reference/README.md"));
      assert.deepEqual(prompt.match(/https?:\/\/[^\s'"`]+/g).filter(url => !url.startsWith(`${seatApi}/`)), []);
    }
  }
});

test("cancellation acknowledged while competitors start serializes state and prevents any sandbox launch", async () => {
  let inFlight = 0;
  let peak = 0;
  const { runner, runs, states } = jobHost({
    concurrency: 2,
    async intercept({ path, body }) {
      if (!path.endsWith("/state")) return;
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight--;
      const exp = body.experiment;
      if (exp.rounds[0].tasks.some((t) => t.status === "coding")) {
        return { experiment: { ...exp, status: "cancelled", errorMessage: "Cancelled by user." } };
      }
    }
  });
  const result = await runner.pollOnce();
  assert.deepEqual(runs, []);
  assert.equal(peak, 1);
  assert.equal(result.status, "cancelled");
  assert.equal(states().at(-1).errorMessage, "Cancelled by user.");
  assert.deepEqual(states().at(-1).rounds[0].tasks.map((t) => t.status), ["cancelled", "cancelled"]);
});

test("a terminal response to the tournament transition prevents creation and cannot be overwritten", async () => {
  for (const status of ["cancelled", "completed", "failed"]) {
    const { runner, requests, states } = jobHost({
      rounds: 2,
      intercept({ path, body }) {
        if (path.endsWith("/state") && body.experiment.rounds[0].status === "tournament") {
          return { experiment: { ...body.experiment, status, errorMessage: "Stopped on server." } };
        }
      }
    });
    const result = await runner.pollOnce();
    assert.equal(requests.some((r) => r.path.endsWith("/tournaments")), false);
    assert.equal(result.status, status);
    assert.equal(result.totalCostUsd, 0.5);
    const sent = states();
    const transition = sent.findIndex((s) => s.rounds[0].status === "tournament");
    assert.ok(transition >= 0);
    assert.deepEqual(sent.slice(transition + 1).map((s) => s.status), status === "cancelled" ? ["cancelled"] : []);
  }
});

test("pausing at a tournament boundary never duplicates the tournament or runs its competitors again", async () => {
  for (const stage of ["before", "waiting"]) {
    let requested = false;
    const host = jobHost({
      rounds: 2,
      intercept({ path, body }, current) {
        if (path.endsWith("/claim") && current.status === "paused") {
          return { experiment: { ...current, status: "running", claimGeneration: 1 } };
        }
        if (requested) return;
        const before = path.endsWith("/state") && body.experiment.rounds[0].status === "tournament";
        if (stage === "before" ? before : path === `${jobApi}/eval`) {
          requested = true;
          return { experiment: { ...current, status: "pausing" } };
        }
      }
    });
    const paused = await host.runner.pollOnce();
    assert.equal(paused.status, "paused", stage);
    assert.equal(paused.rounds[0].tournamentId, stage === "before" ? null : "tour-1");
    assert.equal(host.requests.filter(r => r.path.endsWith("/tournaments")).length, stage === "before" ? 0 : 1);
    const finished = await host.runner.pollOnce();
    assert.equal(finished.status, "completed");
    assert.equal(finished.totalCostUsd, 1);
    assert.equal(host.runs.length, 4);
    // Round 1's tournament, created once; the last round has none.
    assert.equal(host.requests.filter(r => r.path.endsWith("/tournaments")).length, 1);
  }
});

test("a lost tournament receipt reuses the same key across a runner restart", async () => {
  const keys = [];
  const accepted = new Map();
  const host = jobHost({
    rounds: 2,
    intercept({ path, body, headers }, current) {
      if (path.endsWith("/claim") && keys.length) {
        return { experiment: { ...current, runnerId: "restarted", claimGeneration: 1 } };
      }
      if (path.endsWith("/tournaments")) {
        const key = headers["Idempotency-Key"];
        keys.push(key);
        const { strategyIds } = body;
        if (!accepted.has(key)) {
          accepted.set(key, {
            id: `accepted-${accepted.size}`, status: "completed", strategyIds, standings: strategyIds.map((strategyId) => ({ strategyId }))
          });
        }
        return { tournament: accepted.get(key) };
      }
      if (path.includes("/tournaments/accepted-")) {
        return { tournament: [...accepted.values()].find(t => path.endsWith(t.id)) };
      }
      if (path.endsWith("/state") && keys.length === 1 && body.experiment.rounds[0].tournamentId) {
        return new Response("unavailable", { status: 503 });
      }
    }
  });
  await assert.rejects(host.runner.pollOnce(), /State update failed/);
  const restarted = new Runner({ ...host.runner, runnerId: "restarted" });
  restarted.apiJson = host.runner.apiJson;
  const result = await restarted.pollOnce();
  assert.equal(result.status, "completed");
  assert.equal(result.rounds[0].tournamentId, "accepted-0");
  assert.equal(accepted.size, 1);
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(host.runs.length, 4);
});

test("pausing during a replacement tournament does not grant a third attempt", async () => {
  let creates = 0;
  let suspended = false;
  const host = jobHost({
    rounds: 2,
    intercept({ path }, current) {
      if (path.endsWith("/claim") && current.status === "paused") {
        return { experiment: { ...current, status: "running", claimGeneration: 1 } };
      }
      if (path.endsWith("/tournaments")) return { tournament: { id: `cup-${++creates}` } };
      if (path.includes("/tournaments/cup-")) {
        return { tournament: { status: "failed", errorMessage: "compute stopped" } };
      }
      if (path === `${jobApi}/eval` && creates === 2 && !suspended) {
        suspended = true;
        return { experiment: { ...current, status: "pausing" } };
      }
    }
  });
  assert.equal((await host.runner.pollOnce()).status, "paused");
  assert.equal((await host.runner.pollOnce()).status, "failed");
  assert.equal(creates, 2);
});

test("a tournament result racing user cancellation never turns the experiment into a failure or success", async () => {
  for (const status of ["running", "completed", "failed"]) {
    const { runner, states, errors } = jobHost({
      rounds: 2,
      intercept({ path }, current) {
        if (path.endsWith("/tour-1")) return { tournament: { id: "tour-1", status } };
        if (path === `${jobApi}/eval`) {
          return { experiment: { ...current, status: "cancelled", errorMessage: "Cancelled by user." } };
        }
      }
    });
    const result = await runner.pollOnce();
    assert.equal(result.status, "cancelled");
    assert.equal(result.rounds[0].status, "cancelled");
    assert.deepEqual(states().filter((s) => s.status !== "running").map((s) => s.status), ["cancelled"]);
    assert.deepEqual(errors, []);
  }
});

test("each round but the last creates one keyed tournament across retries and seats every previous-round strategy", async () => {
  let tries = 0;
  const { runner, requests } = jobHost({
    rounds: 3,
    intercept({ path }) {
      if (path.endsWith("/tournaments") && ++tries <= 3) {
        return new Response(null, { status: [429, 503, 504][tries - 1] });
      }
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  const creates = requests.filter((r) => r.path.endsWith("/tournaments"));
  assert.equal(creates.length, 5);
  const keys = creates.map((r) => r.headers["Idempotency-Key"]);
  assert.ok(keys[0] && keys[4] && keys[0] !== keys[4]);
  assert.ok(keys.slice(0, 4).every((k) => k === keys[0]));
  assert.deepEqual(creates.at(-1).body.strategyIds, ["s-a-R2", "s-b-R2", "s-a-R1", "s-b-R1"]);
});

test("R2+ tournaments seat this round's and the previous round's submissions only and poll without match lists", async () => {
  const { runner, requests } = jobHost({ rounds: 3 });
  assert.equal((await runner.pollOnce()).status, "completed");
  const seated = requests.filter((r) => r.method === "POST" && r.path.endsWith("/tournaments")).map((r) => r.body.strategyIds);
  assert.deepEqual(seated, [
    ["s-a-R1", "s-b-R1"],
    ["s-a-R2", "s-b-R2", "s-a-R1", "s-b-R1"]
  ]);
  const polls = requests.filter((r) => r.path.startsWith(`${jobApi}/tournaments/`));
  assert.ok(polls.length >= 2 && polls.every((r) => r.search === "?matches=0"));
});

test("the last round holds no feedback tournament and hands the experiment to the server at once", async () => {
  for (const rounds of [1, 2]) {
    const { runner, requests, states } = jobHost({ rounds });
    const result = await runner.pollOnce();
    assert.equal(result.status, "completed");
    const last = result.rounds.at(-1);
    assert.deepEqual([last.status, last.tournamentId], ["completed", null]);
    assert.equal(requests.filter((r) => r.method === "POST" && r.path.endsWith("/tournaments")).length, rounds - 1);
    // The last round goes from coding straight to completed.
    assert.ok(!states().some((s) => s.rounds.at(-1).status === "tournament"));
    const finished = states().findIndex((s) => s.rounds.at(-1).status === "completed");
    assert.deepEqual(states().slice(finished).map((s) => s.status), ["running", "completed"]);
  }
});

test("a later round without a new strategy fails instead of replaying only carried ones", async () => {
  const { runner, requests } = jobHost({
    rounds: 2,
    run({ name, submit }) {
      if (name.endsWith("R1")) submit(name, `final ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await runner.pollOnce();
  assert.deepEqual([result.status, result.rounds[1].status, result.errorMessage], ["failed", "failed", "Round 2 produced no valid strategies."]);
  assert.equal(requests.filter((r) => r.method === "POST" && r.path.endsWith("/tournaments")).length, 1);
});

test("already-running work reports late metering on cancellation without submitting more strategies", async () => {
  const { runner, requests, states } = jobHost({
    concurrency: 2,
    async run({ name, submit, files, root }) {
      if (name === "a-R1") {
        submit(name, "submitted directly");
        return { cost: { source: "header", totalUsd: 0.15 } };
      }
      await new Promise(setImmediate);
      files.set(root, "not submitted");
      return { cost: { source: "litellm_model_info", totalUsd: 0.45 }, usage: { outputTokens: 120 } };
    },
    intercept({ path, body }) {
      if (path.endsWith("/state") && body.experiment.totalCostUsd > 0) {
        return { experiment: { ...body.experiment, status: "cancelled" } };
      }
    }
  });
  await runner.pollOnce();
  const last = states().at(-1);
  assert.equal(last.status, "cancelled");
  assert.equal(last.totalCostUsd, 0.6);
  assert.equal(last.rounds[0].tasks[1].outputTokens, 120);
  assert.equal(last.rounds[0].tasks[1].status, "cancelled");
  assert.equal(requests.some((r) => r.method === "POST" && r.path.endsWith("/strategies")), false);
});

test("iteration uses registered direct submissions, not stale files or a carried entry after a failed round", async () => {
  const { runner, runs, requests } = jobHost({
    rounds: 3,
    run({ name, submit, files, root }) {
      if (name === "a-R1") files.set(root, "local draft");
      if (name !== "a-R2") submit(name, `final ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.deepEqual(runs.slice(2), [
    { name: "a-R2", parent: "final a-R1" },
    { name: "b-R2", parent: "final b-R1" },
    { name: "b-R3", parent: "final b-R2" }
  ]);
  assert.match(result.rounds[1].tasks[0].error, /without modifying/);
  assert.match(result.rounds[2].tasks[0].error, /previous round/);
  assert.equal(result.rounds[2].tasks[1].parentStrategyId, "s-b-R2");
  // R1 strategies are carried into R2 only, never two rounds ahead.
  const seated = requests.filter((r) => r.method === "POST" && r.path.endsWith("/tournaments")).map((r) => r.body.strategyIds);
  assert.deepEqual(seated, [["s-a-R1", "s-b-R1"], ["s-b-R2", "s-a-R1", "s-b-R1"]]);
});

test("fallback skips non-regular files and unreadable entries while preserving a usable submission", async () => {
  const { runner, requests } = jobHost({
    run({ name, files, root, options }) {
      files.set(root, "ignore");
      files.set(path.join(options.workspace, "unreadable", "strategy.js"), "ignore");
      files.set(path.join(options.workspace, "src", "strategy.js"), `valid ${name}`);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const stat = runner.fs.lstatSync;
  runner.fs.lstatSync = (file) => {
    const folder = path.basename(path.dirname(file));
    if (folder === "unreadable") throw new Error("Cannot read file");
    if (folder === "a" || folder === "b") {
      if (path.basename(file) === "strategy.js") return { isSymbolicLink: () => true };
    }
    return stat(file);
  };
  await runner.pollOnce();
  const submitted = requests.filter(r => r.method === "POST" && r.path.endsWith("/strategies"));
  assert.deepEqual(submitted.map(r => r.body.code), ["valid a-R1", "valid b-R1"]);
});

test("an unchanged root allows a changed subfolder fallback with parent linkage, never an unsafe replay", async () => {
  const seatRoute = (seat) => `/api/eval/runner/eval-1/seats/${seat}/strategies`;
  const { runner, requests, strategies } = jobHost({
    rounds: 2,
    run({ name, submit, files, options }) {
      if (name.endsWith("R1")) submit(name, `original ${name}`);
      else files.set(path.join(options.workspace, "src", "strategy.js"), `child ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    },
    intercept({ path }) {
      if (path === seatRoute("seat-2-b-1")) return Response.json({ error: "Unknown outcome" }, { status: 503 });
    }
  });
  const result = await runner.pollOnce();
  const fallbacks = requests.filter((r) => /\/seats\/[^/]+\/strategies$/.test(r.path));
  assert.deepEqual(fallbacks.map((r) => [r.path, r.body.code]), [
    [seatRoute("seat-2-a-1"), "child a-R2"], [seatRoute("seat-2-b-1"), "child b-R2"]
  ]);
  assert.ok(fallbacks.every((r) => !("name" in r.body) && !("parentStrategyId" in r.body)));
  const child = strategies.find((s) => s.code === "child a-R2");
  assert.deepEqual([child.parentStrategyId, child.basedOnTournamentId, child.seatId], ["s-a-R1", "tour-1", "seat-2-a-1"]);
  assert.match(result.rounds[1].tasks[1].error, /Unknown outcome/);
  assert.equal(result.status, "completed");
});

test("missing charges leave a known subtotal and do not stop sibling processes or later rounds", async () => {
  for (const cost of [{ source: "unavailable", totalUsd: 0 }, { source: "header", totalUsd: NaN }, undefined]) {
    const { runner, runs, requests, states } = jobHost({
      rounds: 2,
      run({ name, submit }) {
        submit(name, name);
        return { cost: name === "a-R1" ? { source: "header", totalUsd: 0.3 } : cost };
      }
    });
    await runner.pollOnce();
    const last = states().at(-1);
    // The known part stays visible; the flag marks it as a lower bound.
    assert.equal(last.rounds[0].tasks[1].costUsd, 0);
    assert.equal(last.rounds[0].tasks[1].costIncomplete, true);
    assert.equal(last.rounds[0].tasks[0].costIncomplete, undefined);
    assert.equal(last.costIncomplete, true);
    assert.equal(last.totalCostUsd, 0.3);
    assert.equal(runs.length, 4);
    assert.equal(last.status, "completed");
    const telemetry = requests.find((r) => r.path.endsWith("/s-b-R1/telemetry"));
    assert.equal(telemetry.body.telemetry.costUsd, 0);
    assert.equal(telemetry.body.telemetry.costIncomplete, true);
  }
});

test("running processes finish beyond the budget and the round's feedback tournament still runs", async () => {
  const calls = [];
  const { runner } = jobHost({
    rounds: 2,
    concurrency: 2,
    async run({ name, options, submit }) {
      await new Promise(setImmediate);
      calls.push(name);
      options.onInferenceCost(3);
      await new Promise(setImmediate);
      options.onInferenceCost(0.5);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 3.5 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(calls.length, 2);
  assert.equal(result.totalCostUsd, 7);
  // The tournament costs no AI budget; only round 2's launches wait for a top-up.
  assert.equal(result.status, "awaiting_budget");
  assert.deepEqual([result.rounds[0].status, result.rounds[0].tournamentId], ["completed", "tour-1"]);
  assert.deepEqual(result.rounds[0].tasks.map((t) => t.costUsd), [3.5, 3.5]);
  assert.ok(!result.costIncomplete);
});

test("a failed state acknowledgement still reconciles a slower peer's charge before releasing the runner", async () => {
  const { runner, states } = jobHost({
    concurrency: 2,
    async run({ name }) {
      await new Promise(setImmediate);
      if (name === "b-R1") await new Promise(setImmediate);
      return { cost: { source: "header", totalUsd: 0.35 } };
    },
    intercept({ path, body }) {
      if (path.endsWith("/state") && body.experiment.totalCostUsd > 0) {
        return { experiment: { ...body.experiment, status: "failed", errorMessage: "Lease expired." } };
      }
    }
  });
  await runner.pollOnce();
  assert.equal(states().at(-1).totalCostUsd, 0.7);
  assert.equal(states().at(-1).status, "failed");
});

test("a failed server read drains concurrent sandboxes and publishes the late bill before going idle", async () => {
  const { runner, states, requests } = jobHost({
    concurrency: 2,
    async run({ name }) {
      if (name === "b-R1") await new Promise(setImmediate);
      return { cost: { source: "header", totalUsd: 0.75 } };
    },
    intercept({ path }, current) {
      if (path.endsWith("/strategies") && current.totalCostUsd > 0) {
        return Response.json({ error: "No strategy list" }, { status: 400 });
      }
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "failed");
  assert.match(result.errorMessage, /No strategy list/);
  assert.equal(states().at(-1).totalCostUsd, 1.5);
  assert.equal(states().filter((s) => s.status === "failed").length, 1);
  assert.equal(requests.at(-1).body.busy, false);
});

test("a failed telemetry upload is visible without losing the registration or retrying a 404", async () => {
  const { runner, requests, errors } = jobHost({
    intercept({ path }) {
      if (path.endsWith("/s-a-R1/telemetry")) {
        return Response.json({ error: "Telemetry rejected" }, { status: 404 });
      }
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.equal(requests.filter((r) => r.path.endsWith("/s-a-R1/telemetry")).length, 1);
  assert.match(errors.join("\n"), /s-a-R1.*Telemetry rejected/);
});

test("the unstarted competitor remains queued and the runner yields when the known subtotal reaches the cap", async () => {
  const { runner, runs, requests } = jobHost({
    run({ name, submit }) {
      submit(name, name);
      return { cost: { source: "header", totalUsd: 5 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "awaiting_budget");
  assert.equal(runs.length, 1);
  assert.deepEqual(result.rounds[0].tasks.map(t => t.status), ["submitted", "queued"]);
  assert.ok(!result.rounds[0].tasks[1].startedAt);
  assert.equal(requests.at(-1).body.busy, false);
});

test("reports a budget rollback to queued while the already-started peer is still running", async () => {
  const started = Promise.withResolvers();
  let issued = 0;
  let charged = false;
  const { runner, states, runs } = jobHost({
    concurrency: 2,
    async intercept({ path, body }) {
      if (path.endsWith("/seats") && ++issued === 2) await started.promise;
      // The peer's pre-launch checkpoint is the first one that carries its seat.
      if (path.endsWith("/state") && body.experiment.rounds[0].tasks[1].seatIds && !charged) {
        charged = true;
        const bill = await started.promise;
        bill(5);
      }
    },
    async run({ options, submit, name }) {
      started.resolve(options.onInferenceCost);
      await new Promise(setImmediate);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 5 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(runs.length, 1);
  assert.equal(result.status, "awaiting_budget");
  assert.ok(states().some(exp => {
    const [active, deferred] = exp.rounds[0].tasks;
    return exp.totalCostUsd === 5 && active.status === "coding" && active.costUsd === null &&
      deferred.status === "queued" && !deferred.startedAt;
  }));
});

test("a rejected claim owner stops without trying to replace server state with failed", async () => {
  const { runner, states, runs } = jobHost({
    intercept({ path }) {
      if (path.endsWith("/state")) return Response.json({ error: "Claim mismatch" }, { status: 409 });
    }
  });
  await assert.rejects(runner.pollOnce(), /Claim mismatch/);
  assert.deepEqual(states().map((s) => s.status), ["running"]);
  assert.deepEqual(runs, []);
});

test("a superseded Runner stops the live sandbox and does not submit or overwrite the new claim", async () => {
  let live = false;
  let stopped = false;
  const host = jobHost({
    intercept({ path, body }) {
      if (live && path.endsWith("/heartbeat") && body.activeEvalId) {
        return { activeExperiment: { id: body.activeEvalId, status: "failed", claimLost: true, errorMessage: "Inactive claim." } };
      }
    },
    async run({ options }) {
      live = true;
      await host.runner.sendHeartbeat();
      stopped = options.signal.aborted;
      return { exitCode: 143, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "failed");
  assert.ok(stopped);
  assert.equal(host.runs.length, 1);
  const lost = host.requests.findLastIndex(r => r.path.endsWith("/heartbeat") && r.body.activeEvalId);
  assert.ok(!host.requests.slice(lost + 1).some(r => r.method === "POST" && !r.path.endsWith("/heartbeat")));
});

test("a cancellation received by heartbeat stops new processes but records the active process's final bill", async () => {
  let coding = false;
  const { runner, runs } = jobHost({
    intercept({ path, body }) {
      if (coding && path.endsWith("/heartbeat") && body.activeEvalId) {
        return { ok: true, activeExperiment: { id: body.activeEvalId, status: "cancelled" } };
      }
    },
    async run({ options }) {
      coding = true;
      await runner.sendHeartbeat();
      options.onInferenceCost(0.13);
      return { cost: { source: "header", totalUsd: 0.13 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "cancelled");
  assert.equal(result.totalCostUsd, 0.13);
  assert.equal(runs.length, 1);
});

test("retries once preserving workspace on transient upstream streaming crash and merges telemetry cost", async () => {
  let attempts = 0;
  const { runner, runs } = jobHost({
    run({ name, submit, options }) {
      attempts++;
      if (name === "a-R1" && attempts === 1) {
        options.onInferenceCost(0.25);
        return {
          exitCode: 1,
          timedOut: false,
          stderr: "terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)",
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, reasoningTokens: 0 },
          cost: { source: "litellm_model_info", totalUsd: 0.25 }
        };
      }
      options.onInferenceCost(0.15);
      submit(name, `recovered ${name}`);
      return {
        exitCode: 0,
        timedOut: false,
        usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, reasoningTokens: 0 },
        cost: { source: "litellm_model_info", totalUsd: 0.15 }
      };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.equal(runs.filter((r) => r.name === "a-R1").length, 2);
  assert.equal(result.rounds[0].tasks[0].status, "submitted");
  assert.equal(result.rounds[0].tasks[0].costUsd, 0.4);
  assert.equal(result.rounds[0].tasks[0].inputTokens, 1500);
});

test("S-01: a retry is admitted only after the failed attempt's bill settles and resumes alone in its kept workspace", async () => {
  const prompts = [];
  let aRuns = 0;
  const host = jobHost({
    rounds: 2,
    budget: 1,
    run({ name, options, submit, files, root }) {
      prompts.push(options.prompt);
      if (name === "a-R2" && ++aRuns === 1) {
        files.set(root, "draft a-R2");
        // Only the final summary carries the bill; no live callback arrived.
        return { exitCode: 1, stderr: "upstream_stream_read_error", cost: { source: "header", totalUsd: 0.8 } };
      }
      options.onInferenceCost(0.1);
      submit(name, `final ${name}`);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const paused = await host.runner.pollOnce();
  assert.equal(paused.status, "awaiting_budget");
  assert.equal(paused.totalCostUsd, 1);
  assert.deepEqual(host.runs.map((r) => r.name), ["a-R1", "b-R1", "a-R2"]);
  const [parked, unstarted] = paused.rounds[1].tasks;
  assert.deepEqual(
    [parked.status, parked.retryPending, parked.attempts, parked.costUsd, parked.promptVersion],
    ["queued", true, 1, 0.8, "20261201-090001"]
  );
  assert.equal(unstarted.status, "queued");

  host.topUp(2);
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  assert.deepEqual(host.runs.slice(3), [{ name: "a-R2", parent: "draft a-R2" }, { name: "b-R2", parent: "final b-R1" }]);
  assert.ok(prompts[3].startsWith(`${resumeNotice(false)}\n\n`));
  // The resumed attempt gets the neutral notice before the same prompt, with its own start and deadline.
  const timeLine = /^Time limit: .*$/m;
  assert.equal(prompts[3].replace(timeLine, ""), `${resumeNotice(false)}\n\n${prompts[2]}`.replace(timeLine, ""));
  assert.match(prompts[3], /time lost to the interruption was not counted/);
  assert.match(prompts[2], /^NON-INTERACTIVE HEADLESS BENCHMARK RUN \(Iteration\)\./);
  assert.deepEqual(
    [done.rounds[1].tasks[0].status, done.rounds[1].tasks[0].attempts, done.rounds[1].tasks[0].costUsd],
    ["submitted", 2, 0.9]
  );
  assert.equal(done.totalCostUsd, 1.2);
});

test("S-01: a peer charge during sandbox setup declines the launch and leaves the task queued for a top-up", async () => {
  const charged = Promise.withResolvers();
  const bInSetup = Promise.withResolvers();
  const launched = [];
  const { runner, topUp } = jobHost({
    concurrency: 2,
    async run({ options, name, submit }) {
      // B passes the runner's pre-launch check, then A settles the bill while B is still in setup.
      if (name === "a-R1" && !launched.length) await bInSetup.promise;
      if (name === "b-R1" && !launched.length) {
        bInSetup.resolve();
        await charged.promise;
      }
      // Mirrors runSandbox: shouldLaunch is checked after async proxy setup, before the container.
      if (options.shouldLaunch && !options.shouldLaunch(OFFLINE)) {
        throw Object.assign(new Error("declined"), { code: "SANDBOX_LAUNCH_DECLINED" });
      }
      launched.push(name);
      options.onInferenceCost(5);
      charged.resolve();
      submit(name, name);
      return { cost: { source: "header", totalUsd: 5 } };
    }
  });
  const paused = await runner.pollOnce();
  assert.deepEqual(launched, ["a-R1"]);
  assert.equal(paused.status, "awaiting_budget");
  const deferred = paused.rounds[0].tasks[1];
  assert.equal(deferred.status, "queued");
  assert.ok(!deferred.attempts && !deferred.startedAt && !deferred.retryPending && !deferred.error);
  topUp(20);
  const done = await runner.pollOnce();
  assert.deepEqual(launched, ["a-R1", "b-R1"]);
  assert.deepEqual(done.rounds[0].tasks.map((t) => t.status), ["submitted", "submitted"]);
});

test("S-01: a cancellation during sandbox setup declines the launch and records a known $0", async () => {
  let coding = false;
  const { runner } = jobHost({
    intercept({ path, body }) {
      if (coding && path.endsWith("/heartbeat") && body.activeEvalId) {
        return { ok: true, activeExperiment: { id: body.activeEvalId, status: "cancelled" } };
      }
    },
    async run({ options }) {
      coding = true;
      await runner.sendHeartbeat();
      if (!options.shouldLaunch(OFFLINE)) throw Object.assign(new Error("declined"), { code: "SANDBOX_LAUNCH_DECLINED" });
      throw new Error("launched after cancellation");
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "cancelled");
  assert.equal(result.rounds[0].tasks[0].costUsd, 0);
  assert.ok(!result.costIncomplete);
});

test("S-02: a peer exhausting the budget during the retry backoff keeps the retry pending, not failed", async () => {
  let billB;
  const bStarted = Promise.withResolvers();
  const backoff = Promise.withResolvers();
  let aRuns = 0;
  const host = jobHost({
    budget: 1,
    concurrency: 2,
    async sleep(ms) {
      if (ms !== 5000) return;
      await bStarted.promise;
      billB(1);
      backoff.resolve();
    },
    async run({ name, options, submit }) {
      if (name === "b-R1") {
        billB = options.onInferenceCost;
        bStarted.resolve();
        await backoff.promise;
        submit(name, "final b");
        return { exitCode: 0, cost: { source: "header", totalUsd: 1 } };
      }
      if (++aRuns === 1) {
        options.onInferenceCost(0.25);
        return { exitCode: 1, stderr: "HTTP 503 Service Unavailable", cost: { source: "header", totalUsd: 0.25 } };
      }
      options.onInferenceCost(0.1);
      submit(name, "final a");
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const paused = await host.runner.pollOnce();
  assert.equal(paused.status, "awaiting_budget");
  assert.deepEqual(paused.rounds[0].tasks.map((t) => [t.status, t.retryPending ?? false, t.error ?? null]), [
    ["queued", true, null], ["submitted", false, null]
  ]);
  assert.equal(host.runs.length, 2);

  host.topUp(3);
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  assert.deepEqual(host.runs.map((r) => r.name), ["a-R1", "b-R1", "a-R1"]);
  assert.deepEqual(done.rounds[0].tasks.map((t) => t.strategyId), ["s-a-R1", "s-b-R1"]);
  assert.equal(done.totalCostUsd, 1.35);
});

test("S-04: an uncharged provider error followed by a priced retry is a complete known cost", async () => {
  let aRuns = 0;
  const { runner } = jobHost({
    run({ name, options, submit }) {
      if (name === "a-R1" && ++aRuns === 1) {
        return {
          exitCode: 1,
          stderr: "upstream_stream_read_error (server_error)",
          cost: { source: "no_charge", totalUsd: 0 },
          proxy: { lastStatus: 503, requests: [{ status: 503, costSource: "no_charge", costUsd: 0 }] }
        };
      }
      options.onInferenceCost(0.1);
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.rounds[0].tasks[0].costUsd, 0.1);
  assert.equal(result.totalCostUsd, 0.2);
  assert.ok(!result.costIncomplete);
});

test("E-01: a namesake without this task's seat is never attached, even with the exact metadata and code", async () => {
  const { runner, requests, strategies } = jobHost({
    rounds: 3,
    run({ name, submit, foreign, files, root }) {
      files.set(root, `final ${name}`);
      if (name === "a-R2") foreign({ name, code: `final ${name}` });
      else submit(name, `final ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await runner.pollOnce();
  const task = result.rounds[1].tasks[0];
  assert.deepEqual([task.status, task.strategyId, task.error], ["submitted", "s-a-R2-2", null]);
  assert.deepEqual(strategies.filter((s) => s.name === "a-R2").map((s) => [s.id, s.seatId]), [
    ["s-a-R2-2", "seat-2-a-1"], ["s-a-R2", null]
  ]);
  assert.equal(requests.some((r) => r.path.endsWith("/s-a-R2/telemetry")), false);
  assert.deepEqual(requests.filter((r) => r.path.endsWith("/tournaments")).at(-1).body.strategyIds, ["s-a-R2-2", "s-b-R2", "s-a-R1", "s-b-R1"]);
});

test("E-01: a newer foreign namesake never supersedes the seat's own submission", async () => {
  const { runner, requests } = jobHost({
    rounds: 2,
    run({ name, submit, foreign }) {
      submit(name, `own ${name}`);
      // Before seats, the newest record with the assigned metadata won.
      if (name === "a-R1") foreign({ name, code: `foreign ${name}` });
      return { cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.deepEqual(result.rounds[0].tasks.map((t) => t.strategyId), ["s-a-R1", "s-b-R1"]);
  assert.ok(!requests.some((r) => /\/seats\/[^/]+\/strategies$/.test(r.path)));
  assert.deepEqual(requests.find((r) => r.path.endsWith("/tournaments")).body.strategyIds, ["s-a-R1", "s-b-R1"]);
});

test("E-01: a verified resubmission after a fix supersedes the earlier one without a fallback", async () => {
  const { runner, requests } = jobHost({
    run({ name, submit }) {
      submit(name, `v1 ${name}`);
      if (name === "a-R1") submit(name, `v2 ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await runner.pollOnce();
  assert.deepEqual([result.rounds[0].tasks[0].status, result.rounds[0].tasks[0].strategyId], ["submitted", "s-a-R1-2"]);
  assert.equal(requests.some((r) => r.method === "POST" && r.path === `${jobApi}/strategies`), false);
  assert.equal(requests.some((r) => r.path.endsWith("/s-a-R1/telemetry")), false);
  assert.ok(requests.some((r) => r.path.endsWith("/s-a-R1-2/telemetry")));
});

test("E-02: a verified submission survives a disconnect and is never run again", async () => {
  const { runner, runs } = jobHost({
    run({ name, submit, options }) {
      submit(name, `final ${name}`);
      options.onInferenceCost(0.2);
      return name === "a-R1"
        ? { exitCode: 1, stderr: "stream was interrupted: ECONNRESET", cost: { source: "header", totalUsd: 0.2 } }
        : { exitCode: 0, cost: { source: "header", totalUsd: 0.2 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.deepEqual(runs.map((r) => r.name), ["a-R1", "b-R1"]);
  assert.deepEqual([result.rounds[0].tasks[0].strategyId, result.rounds[0].tasks[0].attempts], ["s-a-R1", 1]);
  assert.equal(result.totalCostUsd, 0.4);
});

test("E-03: pinned guides survive an activation during a budget pause; unpinned experiments say so", async () => {
  const prompts = new Map();
  const host = jobHost({
    budget: 1,
    run({ name, options, submit }) {
      prompts.set(name, options.prompt);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 1 } };
    }
  });
  assert.equal((await host.runner.pollOnce()).status, "awaiting_budget");
  host.active.initial = "20261231-000000";
  host.topUp(3);
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  for (const name of ["a-R1", "b-R1"]) {
    assert.ok(prompts.get(name).includes("/prompts/20261201-090000?format=text"), name);
  }
  assert.deepEqual(done.rounds[0].tasks.map((t) => t.promptVersion), ["20261201-090000", "20261201-090000"]);
  assert.equal(host.requests.some((r) => r.path.endsWith("/spec")), false);

  const legacy = jobHost({ pinned: false });
  legacy.active.initial = "20261231-000000";
  await legacy.runner.pollOnce();
  assert.match(legacy.errors.join("\n"), /no pinned guide revisions/);
  assert.equal(legacy.states().at(-1).promptVersions, undefined);
});

test("E-05: a thrown sandbox never publishes its draft, but a verified submission is kept", async () => {
  const { runner, requests } = jobHost({
    run({ name, submit, files, root }) {
      files.set(root, `draft ${name}`);
      if (name === "b-R1") submit(name, `final ${name}`);
      throw new Error(`docker died for ${name}`);
    }
  });
  const result = await runner.pollOnce();
  const [a, b] = result.rounds[0].tasks;
  assert.deepEqual([a.status, a.error], ["failed", "Sandbox error: docker died for a-R1"]);
  assert.deepEqual([b.status, b.strategyId], ["submitted", "s-b-R1"]);
  assert.equal(requests.some((r) => r.method === "POST" && r.path === `${jobApi}/strategies`), false);
});

test("E-05: an exception on the retry is reported instead of the first attempt's crash", async () => {
  let aRuns = 0;
  const { runner, runs } = jobHost({
    run({ name, submit }) {
      if (name === "a-R1") {
        if (++aRuns === 1) return { exitCode: 1, stderr: "terminated: Body Timeout Error", cost: { source: "header", totalUsd: 0 } };
        throw new Error("container OOM");
      }
      submit(name, name);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(runs.filter((r) => r.name === "a-R1").length, 2);
  assert.equal(result.rounds[0].tasks[0].error, "Sandbox error: container OOM");
});

test("E-06: only explicit transport failures qualify, and only for one retry", async () => {
  for (const [crash, launches] of [
    [{ stderr: "SyntaxError: Unexpected token on line 500" }, 1],
    [{ stdout: "sparring took 503 ms", stderr: "exit" }, 1],
    [{ stderr: "Error: 429 strategies validated" }, 1],
    [{ stderr: "API error: status 503 Service Unavailable" }, 2],
    [{ stderr: "HTTP 502 Bad Gateway" }, 2],
    [{ stderr: "TypeError: terminated", proxy: { lastStatus: 502, requests: [{ status: 200 }] } }, 2],
    // The trace is capped, so a stale 503 at its end must not count.
    [{ stderr: "TypeError: terminated", proxy: { lastStatus: 400, requests: [{ status: 503 }] } }, 1],
    // Tool output echoed on stdout is not the agent's own transport.
    [{ stdout: "HTTP/1.1 503 Service Unavailable\nsparring returned HTTP 500", stderr: "exit" }, 1],
    [{ stderr: "terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)", always: true }, 2]
  ]) {
    let aRuns = 0;
    const { runner, runs } = jobHost({
      run({ name, submit }) {
        if (name === "a-R1" && (++aRuns === 1 || crash.always)) {
          return { exitCode: 1, ...crash, cost: { source: "header", totalUsd: 0 } };
        }
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
    });
    await runner.pollOnce();
    assert.equal(runs.filter((r) => r.name === "a-R1").length, launches, JSON.stringify(crash));
  }
});

test("prompts state the time budget, the deadline fallback and the network scope, but no round, no identity and no method", async () => {
  const prompts = new Map();
  const { runner } = jobHost({
    rounds: 2,
    run({ name, options, submit }) {
      prompts.set(name, options.prompt);
      submit(name, `final ${name}`);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  await runner.pollOnce();
  assert.deepEqual([...prompts.keys()], ["a-R1", "b-R1", "a-R2", "b-R2"]);
  for (const [name, prompt] of prompts) {
    const iterate = name.endsWith("R2");
    const [, start, deadline] = prompt.match(
      /^Time limit: 5 minutes of wall-clock time for this task\. This session started at (\S+Z)\. Deadline: (\S+Z) \(UTC\)\. Check the time with `date -u`\.$/m
    );
    assert.equal(Date.parse(deadline) - Date.parse(start), 300_000, name);
    assert.match(prompt, /At the deadline the session is stopped and your seat key stops working\. Submit a valid strategy early, then resubmit improvements: only your latest submission before the deadline counts, and edits you have not submitted do not count\./);
    assert.match(prompt, /If you stop without a verified submission, including at the deadline, the Runner registers \.\/strategy\.js under your seat as it was at the deadline, provided it passes validation/);
    assert.match(prompt, /A file changed after the deadline is not registered, so keep it valid at every step\./);
    assert.ok(prompt.includes(diskCondition()), name);
    assert.match(diskCondition(), /under 2 GiB and 50,000 files, with no file over 1 GiB\. Past that the sandbox stops and no draft is registered/);
    assert.equal(prompt.includes("and differs from the parent"), iterate, name);
    assert.match(prompt, /The sandbox has no internet\./);
    assert.match(prompt, iterate ? /RUN \(Iteration\)/ : /RUN \(Initial Development\)/);
    // The server stamps the seat's identity, guide and lineage, so the body lists only what the agent writes.
    assert.ok(prompt.includes(`The server records this seat's assigned identity${iterate ? " and lineage" : ""}.`), name);
    assert.deepEqual([...prompt.matchAll(/^ {3}- (\w+): /gm)].map((m) => m[1]),
      ["gameVariant", "code", "description", ...(iterate ? ["iterationNotes"] : [])], name);
    assert.ok(!prompt.includes(name), name);
    assert.doesNotMatch(prompt, /\b(?:model|agentHarness|author|promptVersion|name|basedOnTournamentId|parentStrategyId)\b\s*:/, name);
    // This harness's strategy IDs (s-a-R1) repeat the names; nothing else may carry a round number.
    assert.doesNotMatch(prompt.replace(/s-[ab]-R\d/g, ""), /\bR(?:ound\s*)?\d|Cold-Start|Black-Box|last round|final round/i, name);
    assert.doesNotMatch(prompt, /spar|one .*request at a time|rival|keep time for submission/i, name);
    assert.deepEqual(prompt.match(/^\d\. /gm), ["1. ", "2. ", "3. ", "4. "], name);
  }
});

test("a recovered submission settles a durable host bill before admitting more tasks", async () => {
  let lost = false;
  let outside = false;
  const host = jobHost({
    budget: 1,
    run({ options, name, submit, files }) {
      const receipt = submit(name, name);
      receipt.createdAt = "2026-01-01T00:00:01.000Z";
      outside = path.relative(options.workspace, options.summaryOut).startsWith("..");
      const summary = { cost: { source: "header", totalUsd: 1 }, usage: { inputTokens: 15, outputTokens: 3 } };
      files.set(options.summaryOut, JSON.stringify(summary));
      lost = true;
      return summary;
    },
    intercept({ path: url }, current) {
      if (lost && url.endsWith("/state")) return new Response("", { status: 503 });
      if (lost && url.endsWith("/claim")) {
        lost = false;
        const task = current.rounds[0].tasks[0];
        Object.assign(task, { status: "queued", costPending: true, costIncomplete: true, retryPending: true });
        current.claimGeneration = 1;
        current.costIncomplete = true;
        return { experiment: current };
      }
    }
  });
  await assert.rejects(host.runner.pollOnce(), /State update failed/);
  assert.ok(outside, "billing evidence must not live in the agent's writable workspace");
  const paused = await host.runner.pollOnce();
  assert.equal(paused.status, "awaiting_budget");
  assert.equal(paused.totalCostUsd, 1);
  assert.equal(paused.rounds[0].tasks[0].costUsd, 1);
  assert.equal(paused.rounds[0].tasks[0].inputTokens, 15);
  assert.equal(paused.rounds[0].tasks[0].status, "submitted");
  assert.deepEqual(host.runs.map(r => r.name), ["a-R1"]);
});

for (const finished of [false, true]) {
  test(`reclaim preserves a live charge before the final state write (finished=${finished})`, async () => {
    let lost = false;
    const host = jobHost({
      budget: 1,
      run({ name, options, root, files }) {
        options.onInferenceCost(1);
        const summary = { exitCode: 0, cost: { source: "header", totalUsd: 1 } };
        files.set(root, `valid strategy ${name}`);
        if (finished) files.set(options.summaryOut, JSON.stringify(summary));
        lost = true;
        return summary;
      },
      intercept({ path: url }, current) {
        if (lost && url.endsWith("/state")) return new Response("", { status: 503 });
        if (lost && url.endsWith("/claim")) {
          lost = false;
          Object.assign(current.rounds[0].tasks[0], { status: "queued", costPending: true, costIncomplete: true, retryPending: true });
          return { experiment: current };
        }
      }
    });
    await assert.rejects(host.runner.pollOnce(), /State update failed/);
    const parked = await host.runner.pollOnce();
    assert.equal(parked.totalCostUsd, 1);
    assert.equal(parked.status, "awaiting_budget");
    assert.equal(parked.rounds[0].tasks[0].status, finished ? "submitted" : "queued");
    assert.equal(host.runs.length, 1);
  });
}

test("a task resumed after a restart reuses a submission made before the restart instead of rerunning the agent", async () => {
  const { runner, runs, states } = jobHost({
    setup({ experiment, strategies }) {
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, attempts: 1, costUsd: 0.4, costIncomplete: true, costPending: true,
        startedAt: "2025-12-31T23:00:00.000Z", promptVersion: GUIDES.classic.initial, seatIds: ["seat-1-a-1"]
      });
      strategies.push({
        id: "s-a-R1", envId: jobEnv, gameVariant: "classic", name: "a-R1", code: "", isBuiltin: false,
        model: "a", agentHarness: "pi", promptVersion: GUIDES.classic.initial, parentStrategyId: null,
        iterationRound: 1, basedOnTournamentId: null, seatId: "seat-1-a-1", createdAt: "2025-12-31T23:30:00.000Z"
      });
    }
  });
  assert.equal((await runner.pollOnce()).status, "completed");
  assert.deepEqual(runs.map((r) => r.name), ["b-R1"]);
  const task = states().at(-1).rounds[0].tasks[0];
  assert.equal(task.status, "submitted");
  assert.equal(task.strategyId, "s-a-R1");
  assert.equal(task.retryPending, undefined);
  assert.equal(task.costUsd, 0.4);
});

test("manual resume recognizes a submission under the checkpointed seat even if the launch was never reported", async () => {
  const { runner, runs } = jobHost({
    setup({ experiment, strategies }) {
      experiment.claimGeneration = 1;
      const round = experiment.rounds[0];
      round.startedAt = "2025-12-31T23:00:00.000Z";
      Object.assign(round.tasks[0], { retryPending: true, costPending: true, startedAt: null, seatIds: ["seat-1-a-1"] });
      strategies.push({
        id: "accepted", envId: jobEnv, gameVariant: "classic", name: "a-R1", isBuiltin: false,
        model: "a", agentHarness: "pi", promptVersion: GUIDES.classic.initial, parentStrategyId: null,
        iterationRound: 1, basedOnTournamentId: null, seatId: "seat-1-a-1", createdAt: "2025-12-31T23:30:00.000Z"
      });
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.rounds[0].tasks[0].strategyId, "accepted");
  assert.deepEqual(runs.map(r => r.name), ["b-R1"]);
});

test("a resumed task reconciles its earlier submission even when the budget is used up", async () => {
  const { runner, runs, states } = jobHost({
    budget: 1,
    setup({ experiment, strategies }) {
      experiment.totalCostUsd = 1;
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, attempts: 1, costUsd: 1, startedAt: "2025-12-31T23:00:00.000Z",
        promptVersion: GUIDES.classic.initial, seatIds: ["seat-1-a-1"]
      });
      strategies.push({
        id: "s-a-R1", envId: jobEnv, gameVariant: "classic", name: "a-R1", code: "", isBuiltin: false,
        model: "a", agentHarness: "pi", promptVersion: GUIDES.classic.initial, parentStrategyId: null,
        iterationRound: 1, basedOnTournamentId: null, seatId: "seat-1-a-1", createdAt: "2025-12-31T23:30:00.000Z"
      });
    }
  });
  const result = await runner.pollOnce();
  assert.deepEqual(runs, []);
  assert.equal(result.status, "awaiting_budget");
  const [a, b] = states().at(-1).rounds[0].tasks;
  assert.equal(a.status, "submitted");
  assert.equal(a.strategyId, "s-a-R1");
  assert.equal(b.status, "queued");
});

test("a resumed round waits for its existing tournament and a failed tournament reruns once", async () => {
  const created = [];
  const { runner } = jobHost({
    rounds: 2,
    setup({ experiment, strategies }) {
      Object.assign(experiment.rounds[0], { status: "tournament", tournamentId: "tour-old" });
      for (const task of experiment.rounds[0].tasks) {
        Object.assign(task, { status: "submitted", strategyId: `s-${task.strategyName}`, costUsd: 0 });
        strategies.push({ id: task.strategyId, name: task.strategyName, code: `registered ${task.strategyName}` });
      }
    },
    intercept({ path: url, method, body }) {
      if (url === `${jobApi}/tournaments/tour-old`) {
        return { tournament: { id: "tour-old", status: "failed", errorMessage: "Interrupted by server restart before completion." } };
      }
      if (url === "/api/eval/runner/eval-1/tournaments" && method === "POST") {
        created.push(body.strategyIds);
        return { tournament: { ...body, id: "tour-new", status: "queued" } };
      }
      if (url === `${jobApi}/tournaments/tour-new`) {
        const strategyIds = ["s-a-R1", "s-b-R1"];
        return { tournament: { id: "tour-new", status: "completed", strategyIds, standings: strategyIds.map((strategyId) => ({ strategyId })) } };
      }
      return undefined;
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.deepEqual(created, [["s-a-R1", "s-b-R1"]]);
  assert.equal(result.rounds[0].tournamentId, "tour-new");
});

test("a resumed R2 round keeps its existing tournament, even one seated under the old champion rule", async () => {
  const seated = { "tour-old1": ["s-a-R1", "s-b-R1"], "tour-old2": ["s-a-R2", "s-b-R2", "s-a-R1"] };
  const { runner, requests } = jobHost({
    rounds: 2,
    setup({ experiment }) {
      for (const [i, round] of experiment.rounds.entries()) {
        Object.assign(round, { status: i ? "tournament" : "completed", tournamentId: `tour-old${i + 1}` });
        for (const task of round.tasks) Object.assign(task, { status: "submitted", strategyId: `s-${task.strategyName}`, costUsd: 0 });
      }
    },
    intercept({ path: url }) {
      const id = url.match(/\/tournaments\/(tour-old\d)$/)?.[1];
      if (id) return { tournament: { id, status: "completed", strategyIds: seated[id], standings: [] } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.equal(result.rounds[1].tournamentId, "tour-old2");
  assert.equal(requests.some((r) => r.method === "POST" && r.path.endsWith("/tournaments")), false);
  const reads = requests.filter((r) => r.path.includes("/tournaments/tour-old"));
  assert.ok(reads.some((r) => r.path.endsWith("/tour-old1")) && reads.every((r) => r.search === "?matches=0"));
});

test("P-02/P-03: the parent copy is read-only and the iteration prompt lists what the agent has", async () => {
  const modes = new Map();
  const checked = [];
  const host = jobHost({
    rounds: 2,
    run({ name, options, submit, files }) {
      if (name.endsWith("R2")) {
        const prev = path.join(options.workspace, "prev-strategy.js");
        checked.push([files.get(prev), modes.get(prev)]);
        assert.ok(options.prompt.includes(`(${Buffer.byteLength(files.get(prev))} bytes; the guide states the size limit)`));
        assert.match(options.prompt, /\.\/strategy\.js starts as its code and \.\/prev-strategy\.js is a read-only copy\./);
        assert.ok(options.prompt.includes(`which seated your parent: GET ${seatApi}/tournaments/tour-1 for standings`));
        assert.match(options.prompt, /Tournament and replay JSON is large: summarize it with a script/);
        assert.match(options.prompt, /Your submission is scored like any other strategy, against the whole field/);
        assert.match(options.prompt, /^ {3}- iterationNotes: what you changed and why$/m);
      }
      submit(name, `final ${name}`);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  host.runner.fs.chmodSync = (file, mode) => modes.set(file, mode);
  assert.equal((await host.runner.pollOnce()).status, "completed");
  assert.deepEqual(checked, [["final a-R1", 0o444], ["final b-R1", 0o444]]);
});

test("every launch gets the engine reference read-only in ./reference/ and its task records the hash", async () => {
  const modes = new Map();
  const launches = [];
  const host = jobHost({
    rounds: 2,
    run({ name, options, submit, files }) {
      const ref = path.join(options.workspace, "reference");
      launches.push([files.get(path.join(ref, "README.md")), files.get(path.join(ref, "src", "engine", "prng.ts")),
        modes.get(path.join(ref, "README.md")), options.prompt.includes("start with ./reference/README.md")]);
      submit(name, `final ${name}`);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  host.runner.fs.chmodSync = (file, mode) => modes.set(file, mode);
  assert.equal((await host.runner.pollOnce()).status, "completed");
  assert.equal(launches.length, 4);
  assert.ok(launches.every((l) => JSON.stringify(l) === JSON.stringify(["# Reference", "export {};", 0o444, true])));
  const { hash } = referenceManifest();
  assert.deepEqual(host.states().at(-1).rounds.flatMap((r) => r.tasks.map((t) => t.referenceHash)), [hash, hash, hash, hash]);
});

test("a reference that fails its hash or names an unsafe path is not written, and the agent is not pointed to it", async () => {
  const tampered = { ...referenceManifest(), hash: "0".repeat(64) };
  const escaping = referenceManifest([{ path: "../strategy.js", content: "planted" }]);
  for (const manifest of [tampered, escaping]) {
    const launches = [];
    const host = jobHost({
      intercept: ({ path: url }) => (url.endsWith("/reference") ? manifest : undefined),
      run({ name, options, submit, files }) {
        launches.push([[...files.keys()].some((f) => f.includes("reference")), options.prompt.includes("./reference/")]);
        submit(name, `final ${name}`);
        return { cost: { source: "header", totalUsd: 0 } };
      }
    });
    assert.equal((await host.runner.pollOnce()).status, "completed");
    assert.deepEqual(launches, [[false, false], [false, false]]);
    assert.ok(host.states().at(-1).rounds[0].tasks.every((t) => t.referenceHash === undefined));
    assert.match(host.errors.join("\n"), /No engine reference for a-R1/);
  }
});

test("the local game socket serves the engine reference of either game", async () => {
  const { withSeatApi } = await import("../scripts/eval-seat-api.mjs");
  const envId = "c".repeat(64);
  const origin = "https://arena.invalid";
  const key = `seat_${"r".repeat(43)}`;
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([url, init.headers.authorization]);
    return Response.json(referenceManifest());
  };
  await withSeatApi({ envId, origin, key, fetch }, async ({ socketPath }) => {
    const get = (urlPath) => new Promise((resolve, reject) => {
      http.get({ socketPath, path: urlPath }, (res) => {
        let data = "";
        res.on("data", (chunk) => data += chunk);
        res.on("end", () => resolve({ status: res.statusCode, data }));
      }).once("error", reject);
    });
    const ok = await get("/api/env/local/games/tactical-fog/reference");
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.data), referenceManifest());
    assert.equal((await get("/api/env/local/games/chess/reference")).status, 403);
  });
  assert.deepEqual(seen, [[`${origin}/api/env/${envId}/games/tactical-fog/reference`, `Bearer ${key}`]]);
});

test("workspace seeding replaces a planted symlink instead of writing through it", (t) => {
  const dir = fsReal.mkdtempSync(path.join(os.tmpdir(), "eval-runner-"));
  t.after(() => fsReal.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, "outside.txt");
  const planted = path.join(dir, "prev-strategy.js");
  fsReal.writeFileSync(outside, "host file");
  try {
    fsReal.symlinkSync(outside, planted);
  } catch (err) {
    t.skip(`symlinks unavailable: ${err.code}`);
    return;
  }
  writeSafeFile(fsReal, planted, "parent code", 0o444);
  assert.equal(fsReal.readFileSync(outside, "utf8"), "host file");
  assert.equal(fsReal.lstatSync(planted).isSymbolicLink(), false);
  assert.equal(fsReal.readFileSync(planted, "utf8"), "parent code");
  fsReal.chmodSync(planted, 0o644);
});

test("a graceful shutdown requeues interrupted sandboxes, launches nothing new and releases the claim at once", async () => {
  // Mirrors ai-sandbox: every live sandbox also stops its container on the process signal.
  const processSignals = new EventEmitter();
  const started = Promise.withResolvers();
  let interrupted = false;
  let requeue = false;
  const host = jobHost({
    async run({ name, options, submit, files, root }) {
      if (name === "a-R1" && !interrupted) {
        interrupted = true;
        files.set(root, "draft a-R1");
        options.onInferenceCost(0.2);
        const stopped = new Promise((resolve) => {
          processSignals.once("SIGTERM", resolve);
          options.signal.addEventListener("abort", resolve, { once: true });
        });
        started.resolve();
        await stopped;
        return { exitCode: 143, timedOut: false, stdout: "stopped", cost: { source: "header", totalUsd: 0.2 } };
      }
      submit(name, `final ${name}`);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    },
    intercept({ path: url }, current) {
      if (requeue && url.endsWith("/claim")) {
        requeue = false;
        return { experiment: { ...current, status: "running", runnerId: "local-runner", claimGeneration: 1 } };
      }
    }
  });
  const run = host.runner.pollOnce();
  await started.promise;
  host.runner.stop?.();
  processSignals.emit("SIGTERM");
  assert.equal((await run).status, "queued");
  assert.deepEqual(host.runs.map((r) => r.name), ["a-R1"]);
  assert.ok(!host.states().some((s) => s.status === "failed"));
  // The settled checkpoint goes back through the release route, not a lease that expires into a resume.
  const released = host.requests.filter((r) => r.path.endsWith("/release"));
  assert.equal(released.length, 1);
  assert.equal(host.requests.at(-2), released[0]);
  const [a, b] = released[0].body.experiment.rounds[0].tasks;
  assert.deepEqual([a.status, a.retryPending, a.attempts, a.costUsd, a.error ?? null], ["queued", true, 1, 0.2, null]);
  assert.match(a.summary, /shutdown/i);
  assert.deepEqual(a.attemptLog.map((r) => [r.attempt, r.reason, r.exitCode, r.costUsd]), [[1, "interrupted", 143, 0.2]]);
  assert.deepEqual([b.status, b.attempts], ["queued", undefined]);
  assert.equal(host.requests.some((r) => r.method === "POST" && r.path === `${jobApi}/strategies`), false);
  const claims = host.requests.filter((r) => r.path.endsWith("/claim")).length;
  assert.equal(await host.runner.pollOnce(), null);
  assert.equal(host.requests.filter((r) => r.path.endsWith("/claim")).length, claims);

  requeue = true;
  const restarted = new Runner({ ...host.runner });
  restarted.apiJson = host.runner.apiJson;
  const done = await restarted.pollOnce();
  assert.equal(done.status, "completed");
  assert.deepEqual(host.runs.slice(1), [{ name: "a-R1", parent: "draft a-R1" }, { name: "b-R1", parent: undefined }]);
  assert.equal(done.rounds[0].tasks[0].costUsd, 0.3);
});

test("a container that exits 143 without a shutdown is still recorded as a crash", async () => {
  const { runner } = jobHost({
    run({ name, submit }) {
      if (name === "a-R1") return { exitCode: 143, timedOut: false, cost: { source: "header", totalUsd: 0 } };
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await runner.pollOnce();
  assert.match(result.rounds[0].tasks[0].error, /Agent crashed .*143/);
});

test("an operator cancel or a server-side failure interrupts live sandboxes and still settles their bills", async () => {
  for (const status of ["cancelled", "failed"]) {
    let coding = false;
    let aborted;
    const host = jobHost({
      intercept({ path: url, body }) {
        if (coding && url.endsWith("/heartbeat") && body.activeEvalId) {
          return { ok: true, activeExperiment: { id: body.activeEvalId, status } };
        }
      },
      async run({ options }) {
        coding = true;
        options.onInferenceCost(0.2);
        await host.runner.sendHeartbeat();
        await Promise.race([
          new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true })),
          new Promise((resolve) => setTimeout(resolve, 100))
        ]);
        aborted = options.signal.aborted;
        return { exitCode: 143, cost: { source: "header", totalUsd: 0.2 } };
      }
    });
    await host.runner.pollOnce();
    assert.equal(aborted, true, status);
    assert.equal(host.runs.length, 1, status);
    const last = host.states().at(-1);
    assert.deepEqual([last.status, last.totalCostUsd, last.rounds[0].tasks[0].costUsd], [status, 0.2, 0.2], status);
  }
});

test("a short server outage on reads after a paid run, a tournament poll or a parent fetch is retried", async () => {
  const outages = new Map();
  const host = jobHost({
    rounds: 2,
    intercept({ path: url, method }, current) {
      const kind = url.endsWith("/code") ? "parent"
        : url.includes("/tournaments/") ? "tournament"
          : method === "GET" && url.endsWith("/strategies") && current.totalCostUsd > 0 ? "list" : null;
      if (!kind) return;
      const left = outages.get(kind) ?? 5;
      if (!left) return;
      outages.set(kind, left - 1);
      if (left % 2) return new Response("Internal Server Error", { status: 500 });
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }
  });
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.equal(host.runs.length, 4);
  assert.deepEqual([...outages.values()], [0, 0, 0]);
});

for (const failing of ["list", "parent"]) {
  test(`a long server outage (${failing}) leaves the lease to expire and keeps submitted work for the requeued claim`, async () => {
    let down = false;
    let healed = false;
    const host = jobHost({
      rounds: failing === "parent" ? 2 : 1,
      run({ name, submit }) {
        submit(name, `final ${name}`).createdAt = "2026-01-01T00:00:01.000Z";
        if (name === "b-R1" && failing === "list") down = true;
        return { cost: { source: "header", totalUsd: 0.25 } };
      },
      intercept({ path: url, method }, current) {
        if (!healed && (failing === "list" ? down && method === "GET" : url.endsWith("/code"))) {
          return new Response("unavailable", { status: 503 });
        }
        if (down && !healed && url.endsWith("/claim")) {
          healed = true;
          // Emulates the server requeueing an expired lease.
          for (const task of current.rounds.flatMap((r) => r.tasks)) {
            if (task.status === "coding") Object.assign(task, { status: "queued", retryPending: true });
          }
          return { experiment: { ...current, claimGeneration: 1 } };
        }
      }
    });
    await assert.rejects(host.runner.pollOnce(), /HTTP 503/);
    assert.ok(!host.states().some((s) => s.status === "failed" || s.rounds.some((r) => r.tasks.some((t) => t.status === "failed"))));
    down = true;
    const done = await host.runner.pollOnce();
    assert.equal(done.status, "completed");
    assert.equal(host.runs.length, failing === "parent" ? 4 : 2);
    assert.ok(done.rounds.every((r) => r.tasks.every((t) => t.status === "submitted")));
  });
}

test("a competitor key that is not a plain folder name never gets a workspace", async () => {
  const workspaces = [];
  const host = jobHost({
    setup({ experiment }) {
      const tasks = experiment.rounds[0].tasks;
      tasks.push({ ...tasks[0], competitorKey: "..", strategyName: "dots-R1" });
    },
    run({ name, options, submit }) {
      workspaces.push(options.workspace);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await host.runner.pollOnce();
  assert.deepEqual(host.runs.map((r) => r.name), ["a-R1", "b-R1"]);
  assert.ok(workspaces.every((w) => w.startsWith(path.join("memory", "eval-1", "round-1") + path.sep)));
  assert.match(result.rounds[0].tasks[2].error, /competitor key/i);
  assert.equal(result.rounds[0].tasks[2].status, "failed");
});

test("the agent log is written outside the agent-writable workspace tree", async () => {
  let files;
  const host = jobHost({
    run({ name, submit, files: store }) {
      files = store;
      submit(name, name);
      return { exitCode: 0, stdout: `agent output ${name}`, cost: { source: "header", totalUsd: 0 } };
    }
  });
  await host.runner.pollOnce();
  const logs = [...files.keys()].filter((f) => String(files.get(f)).includes("agent output"));
  assert.equal(logs.length, 2);
  for (const log of logs) {
    assert.ok(path.relative(path.join("memory", "eval-1"), log).startsWith(".."), log);
  }
});

test("each attempt's session transcript goes next to its log, outside the workspace, and the log names it", async () => {
  const outs = [];
  let files;
  let aRuns = 0;
  const host = jobHost({
    run({ name, options, submit, files: store }) {
      files = store;
      outs.push(options.transcriptOut);
      // The sandbox writes and redacts the file; the Runner only chooses where it goes.
      if (name === "a-R1" && ++aRuns === 1) {
        return { exitCode: 1, stderr: "HTTP 502", transcript: { path: options.transcriptOut, files: 1, bytes: 512, truncated: true } };
      }
      submit(name, name);
      return {
        exitCode: 0, cost: { source: "header", totalUsd: 0 },
        transcript: name === "a-R1"
          ? { path: options.transcriptOut, files: 2, bytes: 2048, truncated: false }
          : { path: null, files: 0, bytes: 0, truncated: false }
      };
    }
  });
  await host.runner.pollOnce();
  const logDir = path.join("memory", ".agent-logs", "eval-1", "round-1");
  assert.deepEqual(outs.sort(), ["a.attempt-1.jsonl", "a.attempt-2.jsonl", "b.attempt-1.jsonl"]
    .map((file) => path.join(logDir, file)));
  for (const out of outs) assert.ok(path.relative(path.join("memory", "eval-1"), out).startsWith(".."), out);
  assert.match(files.get(path.join(logDir, "a.log")),
    /--- transcript: a\.attempt-1\.jsonl \(512 bytes, truncated\) ---\n=== attempt 1 ended[\s\S]*--- transcript: a\.attempt-2\.jsonl \(2048 bytes\) ---\n=== attempt 2 ended/);
  assert.match(files.get(path.join(logDir, "b.log")), /--- transcript: none, the CLI wrote no session file ---\n=== attempt 1 ended/);
});

test("a provider that gives no reasoning count leaves it unknown unless another attempt counted some", async () => {
  const runsOf = {};
  const host = jobHost({
    run({ name, submit }) {
      const n = runsOf[name] = (runsOf[name] ?? 0) + 1;
      const usage = (reasoningTokens) => ({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 0, reasoningTokens });
      // The first attempt of each task hits a transient gateway error after some work.
      if (n === 1) return { exitCode: 1, stderr: "HTTP 502", usage: usage(null), cost: { source: "header", totalUsd: 0 } };
      submit(name, name);
      return { exitCode: 0, usage: usage(name === "a-R1" ? null : 30), cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await host.runner.pollOnce();
  const [a, b] = result.rounds[0].tasks;
  assert.deepEqual([a.reasoningTokens, a.inputTokens, b.reasoningTokens, b.inputTokens], [null, 200, 30, 200]);
  const telemetry = (id) => host.requests.find((r) => r.path.endsWith(`/${id}/telemetry`)).body.telemetry.reasoningTokens;
  assert.deepEqual([telemetry("s-a-R1"), telemetry("s-b-R1")], [null, 30]);
});

test("a running task publishes when its live duration started, counting earlier attempts", async () => {
  const seen = [];
  const host = jobHost({
    setup({ experiment }) {
      Object.assign(experiment.rounds[0].tasks[1], {
        retryPending: true, attempts: 1, durationSec: 30, costUsd: 0, startedAt: "2025-12-31T22:00:00.000Z",
        promptVersion: GUIDES.classic.initial
      });
    },
    run({ name, submit }) {
      const task = host.states().at(-1).rounds[0].tasks.find((t) => t.strategyName === name);
      seen.push([task.status, task.runningSince]);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await host.runner.pollOnce();
  // The resumed task launches first.
  assert.deepEqual(seen, [["coding", "2025-12-31T23:59:30.000Z"], ["coding", "2026-01-01T00:00:00.000Z"]]);
  assert.deepEqual(result.rounds[0].tasks.map((t) => [t.durationSec, t.runningSince]), [[0, undefined], [30, undefined]]);
});

test("a Cloud sandbox runs offline with only its seat socket; the server stamps whatever the agent sends", async () => {
  const launches = [];
  const replies = [];
  const host = jobHost({
    async run({ options, name }) {
      launches.push(options);
      const forged = {
        gameVariant: "classic", name: "b-R1", model: "other", agentHarness: "codex", author: "Rival",
        promptVersion: "manual", parentStrategyId: "s-x", code: `function decide(){return {drive:1,turn:0,fire:${name === "a-R1"}}}`
      };
      const headers = { authorization: "Bearer forged", "x-eval-console-token": "f".repeat(64) };
      replies.push(await seatRequest(options.seatSocketPath, "POST", "/api/env/local/strategies", { body: forged, headers }));
      replies.push(await seatRequest(options.seatSocketPath, "GET", "/api/env/local/eval"));
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "completed");
  const keys = [...host.seats.values()].map((seat) => seat.key);
  assert.equal(launches.length, 2);
  for (const options of launches) {
    assert.equal(options.network, "llm-only");
    assert.ok(options.seatSocketPath);
    assert.ok(!options.prompt.includes(jobEnv) && !options.prompt.includes("arena.invalid"));
    assert.ok(keys.every((key) => !JSON.stringify(options).includes(key)));
  }
  assert.deepEqual(replies.map((r) => r.status), [200, 403, 200, 403]);
  assert.ok(replies.every((r) => !r.data.includes(jobEnv)));
  const upstream = host.requests.filter((r) => r.path === `${jobApi}/strategies` && r.method === "POST");
  assert.deepEqual(upstream.map((r) => r.headers.authorization), keys.map((key) => `Bearer ${key}`));
  assert.ok(upstream.every((r) => !("x-eval-console-token" in r.headers)));
  assert.deepEqual(host.strategies.map((s) => [s.name, s.model, s.agentHarness, s.promptVersion, s.parentStrategyId, s.seatId]).sort(), [
    ["a-R1", "a", "pi", GUIDES.classic.initial, null, "seat-1-a-1"],
    ["b-R1", "b", "pi", GUIDES.classic.initial, null, "seat-1-b-1"]
  ]);
  assert.deepEqual(result.rounds[0].tasks.map((t) => [t.strategyId, t.seatIds]), [
    ["s-a-R1", ["seat-1-a-1"]], ["s-b-R1", ["seat-1-b-1"]]
  ]);
  assert.ok([...host.seats.values()].every((seat) => seat.revoked));
});

test("each attempt gets its own seat, revoked when the attempt ends, and the retry's submission counts", async () => {
  let aRuns = 0;
  const revokedAtLaunch = [];
  const host = jobHost({
    run({ name, submit }) {
      revokedAtLaunch.push([...host.seats.values()].filter((seat) => seat.revoked).map((seat) => seat.id));
      if (name === "a-R1" && ++aRuns === 1) return { exitCode: 1, stderr: "HTTP 502 Bad Gateway", cost: { source: "header", totalUsd: 0 } };
      submit(name, `final ${name}`);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "completed");
  assert.deepEqual(revokedAtLaunch, [[], ["seat-1-a-1"], ["seat-1-a-1", "seat-1-a-2"]]);
  assert.deepEqual(result.rounds[0].tasks[0].seatIds, ["seat-1-a-1", "seat-1-a-2"]);
  assert.equal(host.strategies.find((s) => s.id === result.rounds[0].tasks[0].strategyId).seatId, "seat-1-a-2");
  assert.ok([...host.seats.values()].every((seat) => seat.revoked));
});

test("a pause answered at seat issue launches nothing and requeues the task", async () => {
  let paused = false;
  const host = jobHost({
    intercept({ path }, current) {
      if (!paused && path.endsWith("/seats")) {
        paused = true;
        return { experiment: { ...current, status: "pausing" } };
      }
      if (paused && path.endsWith("/claim") && current.status === "paused") {
        return { experiment: { ...current, status: "running", claimGeneration: 1 } };
      }
    }
  });
  assert.equal((await host.runner.pollOnce()).status, "paused");
  assert.deepEqual(host.runs, []);
  assert.equal(host.seats.size, 0);
  assert.equal((await host.runner.pollOnce()).status, "completed");
  assert.equal(host.runs.length, 2);
});

test("a task interrupted before seats existed relaunches instead of trusting a seatless namesake", async () => {
  const { runner, runs, states } = jobHost({
    setup({ experiment, strategies }) {
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, fallbackPending: true, attempts: 1, costUsd: 0.1, startedAt: "2025-12-31T23:00:00.000Z",
        promptVersion: GUIDES.classic.initial
      });
      strategies.push({
        id: "legacy", envId: jobEnv, gameVariant: "classic", name: "a-R1", code: "", isBuiltin: false,
        model: "a", agentHarness: "pi", promptVersion: GUIDES.classic.initial, parentStrategyId: null,
        iterationRound: 1, basedOnTournamentId: null, createdAt: "2025-12-31T23:30:00.000Z"
      });
    }
  });
  assert.equal((await runner.pollOnce()).status, "completed");
  assert.deepEqual(runs.map((r) => r.name), ["a-R1", "b-R1"]);
  const task = states().at(-1).rounds[0].tasks[0];
  assert.deepEqual([task.strategyId, task.seatIds, task.attempts], ["s-a-R1", ["seat-1-a-2"], 2]);
});

test("a Runner refuses an arena origin that would expose seat keys in transit, and a short credential", () => {
  const make = (serverUrl, token = "") => new Runner({ serverUrl, token, runnerId: "r", workspaceRoot: "memory", sandbox: {} });
  assert.throws(() => make("https://tank.example.org", "short-token"), /at least 32/);
  for (const url of ["http://tank.example.org", "https://tank.example.org/", "https://tank.example.org/arena"]) {
    assert.throws(() => make(url), /TANK_ARENA_URL/, url);
  }
  for (const url of ["https://tank.example.org", "http://localhost:3000", "http://127.0.0.1:3000"]) assert.ok(make(url), url);
});

test("the game socket bounds what one sandbox can hold and rewrites streamed responses across chunk boundaries", async () => {
  const { withSeatApi } = await import("../scripts/eval-seat-api.mjs");
  const envId = "c".repeat(64);
  const origin = "https://arena.invalid";
  const key = `seat_${"q".repeat(43)}`;
  const text = `{"url":"${origin}/api/env/${envId}/x","key":"${key}","envId":"${envId}"}`.repeat(50);
  const gate = Promise.withResolvers();
  let calls = 0;
  const fetch = async (url, init) => {
    calls++;
    if (init.method === "POST") await gate.promise;
    if (url.endsWith("/hang")) await gate.promise;
    // Seven-byte chunks split every literal somewhere.
    const bytes = Buffer.from(text);
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
        controller.close();
      }
    }), { headers: { "content-type": "application/json" } });
  };
  await withSeatApi({ envId, origin, key, fetch }, async ({ socketPath }) => {
    const raw = (method, path, { length, body } = {}) => new Promise((resolve, reject) => {
      const req = http.request({ socketPath, method, path, headers: length === undefined ? {} : { "content-length": length } }, res => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => resolve({ status: res.statusCode, data }));
      });
      req.once("error", reject);
      req.end(body);
    });
    const relayed = await raw("GET", "/api/env/local/prompts/x");
    assert.equal(relayed.status, 200);
    assert.equal(relayed.data, text.replaceAll(origin, "http://127.0.0.1:4142").replaceAll(envId, "local").replaceAll(key, "[seat key]"));

    const before = calls;
    assert.equal((await raw("POST", "/api/env/local/strategies", { length: 8 * 1024 * 1024 + 1, body: "" })).status, 413);
    assert.equal(calls, before);
    // Two held bodies fit the socket's budget; a third would not.
    const big = Buffer.alloc(6 * 1024 * 1024, 32);
    const held = [raw("POST", "/api/env/local/strategies", { body: big }), raw("POST", "/api/env/local/strategies", { body: big })];
    while (calls < before + 2) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await raw("POST", "/api/env/local/strategies", { length: big.length, body: big })).status, 429);
    const waiting = Array.from({ length: 6 }, () => raw("GET", "/api/env/local/prompts/hang"));
    while (calls < before + 8) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await raw("GET", "/api/env/local/prompts/x")).status, 429);
    gate.resolve();
    assert.deepEqual((await Promise.all([...held, ...waiting])).map(r => r.status), Array(8).fill(200));
    assert.equal((await raw("GET", "/api/env/local/prompts/x")).status, 200);
  });
});

test("the latest submission counts even when it repeats an earlier record", async () => {
  const { runner, strategies } = jobHost({
    run({ name, submit }) {
      for (const version of ["A", "B", "A"]) submit(name, `${version} ${name}`);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(result.status, "completed");
  // A, B and A again: B is the newer record, but A is the latest submission.
  assert.deepEqual(strategies.filter((s) => s.name === "a-R1").map((s) => [s.id, s.code]), [["s-a-R1-2", "B a-R1"], ["s-a-R1", "A a-R1"]]);
  assert.deepEqual(result.rounds[0].tasks.map((t) => t.strategyId), ["s-a-R1", "s-b-R1"]);
});

const unreachable = () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); };

test("a five-minute arena outage keeps every live sandbox running and continues the same claim", async () => {
  let outageFrom = null;
  const healed = Promise.withResolvers();
  const seen = [];
  const host = jobHost({
    concurrency: 2,
    intercept() {
      if (outageFrom === null) return;
      if (host.clock.now - outageFrom < 5 * 60_000) unreachable();
      outageFrom = null;
      healed.resolve();
    },
    async run({ name, options, submit }) {
      if (name === "a-R1") {
        // A long agent session that spans the whole outage.
        await healed.promise;
        seen.push(options.signal.aborted);
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0.3 } };
      }
      submit(name, name);
      outageFrom = host.clock.now;
      seen.push(await host.runner.sendHeartbeat());
      // This peer ends mid-outage: its checkpoint waits for the arena instead of failing the claim.
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.2 } };
    }
  });
  const done = await host.runner.pollOnce();
  assert.deepEqual(seen, [false, false]);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.rounds[0].tasks.map((t) => [t.status, t.attempts]), [["submitted", 1], ["submitted", 1]]);
  // b's seat revoke waited out the outage after its CLI had ended; a ran through it.
  const [a, b] = done.rounds[0].tasks.map((t) => t.attemptLog[0].activeSec);
  assert.equal(b, 0);
  assert.ok(a >= 300, `a ran ${a}s`);
  assert.equal(done.totalCostUsd, 0.5);
  assert.ok(host.waits.reduce((a, b) => a + b, 0) >= 5 * 60_000);
  assert.ok(host.waits.includes(15_000));
  assert.match(host.errors.join("\n"), /Arena unreachable; live sandboxes keep running/);
  assert.ok(host.states().every((s) => s.status === "running" || s.status === "completed"));
  assert.equal(host.requests.filter((r) => r.path.endsWith("/claim")).length, 1);
});

test("a CPU change whose checkpoint meets an outage still lets the Runner hear the arena come back", { timeout: 10_000 }, async () => {
  let outageFrom = null;
  let changed = false;
  const applied = [];
  const host = jobHost({
    intercept({ path: url, body }, current) {
      if (outageFrom !== null) {
        if (host.clock.now - outageFrom < 3 * 60_000) unreachable();
        outageFrom = null;
      }
      // The operator's CPU change arrives with a heartbeat just before the arena goes away.
      if (!changed && url.endsWith("/heartbeat") && body.activeEvalId && host.runs.length) {
        changed = true;
        outageFrom = host.clock.now;
        return { activeExperiment: { ...current, cpuRevision: 1, sandboxCpus: 1 } };
      }
    },
    async run({ name, options, submit }) {
      if (name === "a-R1") {
        options.onCpuControl(async (cpus) => { applied.push(cpus); });
        // This heartbeat waits for the CPU checkpoint, whose retries wait for the arena to answer a probe.
        assert.equal(await host.runner.sendHeartbeat(), true);
      }
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const done = await host.runner.pollOnce();
  assert.deepEqual(applied, [1]);
  assert.equal(done.status, "completed");
  assert.ok(host.states().some((s) => s.cpuRevision === 1 && s.cpuStatus === "applied"));
});

test("a heartbeat answered with a parked claim stops live sandboxes and leaves the server state alone", async () => {
  let parkedAt = -1;
  let aborted;
  const host = jobHost({
    intercept({ path: url, body }) {
      if (parkedAt < 0 && url.endsWith("/heartbeat") && body.activeEvalId && host.runs.length) {
        parkedAt = host.requests.length;
        return { activeExperiment: { id: body.activeEvalId, status: "paused", errorMessage: null } };
      }
    },
    async run({ options }) {
      await host.runner.sendHeartbeat();
      aborted = options.signal.aborted;
      return { exitCode: 143, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  const result = await host.runner.pollOnce();
  assert.equal(aborted, true);
  assert.equal(result.status, "paused");
  assert.equal(host.runs.length, 1);
  assert.ok(!host.requests.slice(parkedAt).some((r) => r.method === "POST" && !r.path.endsWith("/heartbeat")));
});

test("a state the Runner cannot record stops its other sandboxes at once", async () => {
  const stopped = Promise.withResolvers();
  let refused = false;
  const host = jobHost({
    concurrency: 2,
    intercept({ path: url }) {
      if (refused && url.endsWith("/state")) return Response.json({ error: "Claim mismatch" }, { status: 409 });
    },
    async run({ name, options }) {
      if (name === "b-R1") {
        refused = true;
        return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
      }
      // Without the abort this agent would never stop on its own.
      options.signal.addEventListener("abort", stopped.resolve, { once: true });
      await stopped.promise;
      return { exitCode: 143, cost: { source: "header", totalUsd: 0.2 } };
    }
  });
  await assert.rejects(host.runner.pollOnce(), /State update failed: Claim mismatch/);
  assert.equal(host.runs.length, 2);
});

test("an interrupted attempt keeps its own record, and resumed work adds a second one", async () => {
  const pendingId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  let files;
  const host = jobHost({
    setup({ experiment }) {
      experiment.totalCostUsd = 0.25;
      experiment.timeoutSec = 3600;
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, costPending: true, costIncomplete: true, attempts: 1,
        startedAt: "2025-12-31T23:00:00.000Z", durationSec: 600, promptVersion: GUIDES.classic.initial,
        seatIds: ["seat-1-a-1"],
        pendingBill: { id: pendingId, attempt: 1, observedUsd: 0.25, priorIncomplete: false },
        // Closed by server recovery at the last heartbeat it saw.
        attemptLog: [{
          attempt: 1, startedAt: "2025-12-31T23:00:00.000Z", endedAt: "2025-12-31T23:10:00.000Z", activeSec: 600,
          costUsd: null, exitCode: null, reason: "interrupted"
        }]
      });
    },
    run({ name, submit, files: store, options }) {
      files = store;
      options.onOutput("stdout", "resumed output\n");
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
    }
  });
  // The first attempt's charge journal survived on the host.
  host.runner.fs.appendFileSync(path.join("memory", ".metering", `${pendingId}.json.charges`), "0.25\n0.15\n");
  const done = await host.runner.pollOnce();
  const a = done.rounds[0].tasks[0];
  assert.deepEqual([a.status, a.attempts, a.startedAt], ["submitted", 2, "2025-12-31T23:00:00.000Z"]);
  assert.deepEqual(a.attemptLog.map((r) => [r.attempt, r.reason, r.activeSec, r.costUsd, r.costIncomplete ?? false]), [
    [1, "interrupted", 600, 0.4, true],
    [2, "completed", 0, 0.1, false]
  ]);
  assert.deepEqual([a.durationSec, a.costUsd, a.costPending], [600, 0.5, undefined]);
  // 0.25 was already in the subtotal; the journal adds the unreported 0.15, then both new launches add 0.1 each.
  assert.equal(done.totalCostUsd, 0.6);
  const log = files.get(path.join("memory", ".agent-logs", "eval-1", "round-1", "a.log"));
  assert.match(log, /=== attempt 2 started 2026-01-01T00:00:00\.000Z \(pi \/ a\) ===\n--- stdout ---\nresumed output\n/);
});

test("a receipt from a sandbox stopped after a lost claim keeps its attempt interrupted, with the CLI's own duration", async () => {
  const pendingId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const host = jobHost({
    setup({ experiment }) {
      experiment.timeoutSec = 3600;
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, costPending: true, attempts: 1, startedAt: "2025-12-31T23:00:00.000Z", durationSec: 600,
        promptVersion: GUIDES.classic.initial, seatIds: ["seat-1-a-1"],
        pendingBill: { id: pendingId, attempt: 1, observedUsd: 0, priorIncomplete: false },
        attemptLog: [{
          attempt: 1, startedAt: "2025-12-31T23:00:00.000Z", endedAt: "2025-12-31T23:10:00.000Z", activeSec: 600,
          costUsd: null, exitCode: null, reason: "interrupted"
        }]
      });
    },
    run({ name, submit }) {
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  // The old Runner stopped this CLI seven minutes in, once it learned its claim was gone.
  host.runner.fs.writeFileSync(path.join("memory", ".metering", `${pendingId}.json`), JSON.stringify({
    exitCode: 143, timedOut: false, interrupted: true, durationMs: 420_000, cost: { source: "header", totalUsd: 0.2 }
  }));
  const done = await host.runner.pollOnce();
  const a = done.rounds[0].tasks[0];
  assert.deepEqual(a.attemptLog.map((r) => [r.attempt, r.reason, r.exitCode, r.activeSec, r.costUsd]), [
    [1, "interrupted", 143, 420, 0.2],
    [2, "completed", 0, 0, 0]
  ]);
  assert.equal(a.durationSec, 420);
});

test("a resumed task whose launch is declined for a missing image stays a resume while it retries", async () => {
  let declines = 1;
  const host = jobHost({
    setup({ experiment }) {
      experiment.totalCostUsd = 0.1;
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, attempts: 1, startedAt: "2025-12-31T23:00:00.000Z", durationSec: 60, costUsd: 0.1,
        promptVersion: GUIDES.classic.initial, seatIds: ["seat-1-a-1"],
        attemptLog: [{
          attempt: 1, startedAt: "2025-12-31T23:00:00.000Z", endedAt: "2025-12-31T23:01:00.000Z", activeSec: 60,
          costUsd: 0.1, exitCode: 143, reason: "interrupted"
        }]
      });
    },
    run({ name, submit }) {
      if (name === "a-R1" && declines-- > 0) throw Object.assign(new Error("no image"), { code: "SANDBOX_IMAGE_MISSING" });
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  // A restart during the retry wait must still reconcile and keep the kept draft.
  const held = host.states().find((s) => /could not launch/.test(s.rounds[0].tasks[0].summary)).rounds[0].tasks[0];
  assert.deepEqual([held.status, held.retryPending, held.attempts, held.attemptLog.length], ["queued", true, 1, 1]);
  assert.equal(done.rounds[0].tasks[0].status, "submitted");
  assert.deepEqual(done.rounds[0].tasks[0].attemptLog.map((r) => [r.attempt, r.reason]), [[1, "interrupted"], [2, "completed"]]);
});

test("the bill journal exists before the launch checkpoint, so a kill before any charge still settles", async () => {
  let lost = false;
  const host = jobHost({
    run({ name, options, files }) {
      const journal = `${options.summaryOut}.charges`;
      const checkpoint = host.states().at(-1).rounds[0].tasks.find((t) => t.strategyName === name);
      assert.equal(files.get(journal), "");
      assert.ok(journal.startsWith(path.join("memory", ".metering", checkpoint.pendingBill.id)));
      assert.deepEqual([checkpoint.attempts, checkpoint.attemptLog.length, checkpoint.attemptLog[0].endedAt], [1, 1, null]);
      lost = true;
      // The Runner dies with its sandbox before any priced request.
      throw new Error("host lost power");
    },
    intercept({ path: url }, current) {
      if (lost && url.endsWith("/state")) return new Response("", { status: 503 });
      if (lost && url.endsWith("/claim")) {
        lost = false;
        Object.assign(current.rounds[0].tasks[0], { status: "queued", costPending: true, costIncomplete: true, retryPending: true });
        return { experiment: { ...current, claimGeneration: 1 } };
      }
    }
  });
  await assert.rejects(host.runner.pollOnce(), /State update failed/);
  host.runner.sandbox.runSandbox = async () => ({ exitCode: 0, cost: { source: "header", totalUsd: 0 } });
  const resumed = await host.runner.pollOnce();
  const a = resumed.rounds[0].tasks[0];
  assert.deepEqual([a.costPending, a.costUsd, a.attemptLog[0].costUsd, a.attemptLog[0].reason], [undefined, 0, 0, "interrupted"]);
});

test("each attempt appends to the agent log as it streams, never overwriting an earlier attempt", async () => {
  let aRuns = 0;
  let files;
  const midRun = [];
  const logFile = path.join("memory", ".agent-logs", "eval-1", "round-1", "a.log");
  const host = jobHost({
    run({ name, options, submit, files: store }) {
      files = store;
      if (name !== "a-R1") {
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
      options.onOutput("stdout", `step ${++aRuns}\n`);
      options.onOutput("stderr", "warning\n");
      midRun.push(files.get(logFile));
      if (aRuns === 1) return { exitCode: 1, stderr: "HTTP 502 Bad Gateway", cost: { source: "header", totalUsd: 0 } };
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  host.runner.fs.appendFileSync(logFile, "an earlier claim\n");
  await host.runner.pollOnce();
  assert.match(midRun[0], /^an earlier claim\n\n=== attempt 1 started \S+ \(pi \/ a\) ===\n--- stdout ---\nstep 1\n--- stderr ---\nwarning\n$/);
  const log = files.get(logFile);
  assert.ok(log.startsWith(midRun[0]));
  assert.match(log, /=== attempt 1 ended \S+: error, exit 1 ===[\s\S]*=== attempt 2 started[\s\S]*step 2\n[\s\S]*=== attempt 2 ended \S+: completed, exit 0 ===\n$/);
});

test("catalog and doctor probes must fail three times over two minutes before the Runner withdraws anything", async () => {
  const { runner, clock } = runnerHost({
    sandbox: {
      SUPPORTED_CLIS: ["pi"],
      listModels: async () => [{ id: "m", clis: ["pi"] }],
      runDoctor: async () => ({ images: { pi: { present: true } } })
    }
  });
  await runner.refreshCapabilities();
  const catalogAt = runner.catalogAt;
  runner.sandbox.listModels = async () => { throw new Error("catalog timeout"); };
  runner.sandbox.runDoctor = async () => ({ docker: { ok: false }, images: {} });
  for (const step of [0, 60_000, 30_000]) {
    clock.now += step;
    await runner.refreshCapabilities();
    assert.deepEqual([runner.modelClis, runner.clis, runner.catalogAt], [{ m: ["pi"] }, ["pi"], catalogAt]);
  }
  clock.now += 30_000;
  await runner.refreshCapabilities();
  assert.deepEqual([runner.modelClis, runner.clis, runner.catalogAt], [{}, [], undefined]);
  // One good probe restores everything at once.
  runner.sandbox.listModels = async () => [{ id: "m", clis: ["pi"] }];
  runner.sandbox.runDoctor = async () => ({ images: { pi: { present: true } } });
  await runner.refreshCapabilities();
  assert.deepEqual([runner.modelClis, runner.clis], [{ m: ["pi"] }, ["pi"]]);
  // A failure from long before, e.g. before a pause, starts no outage with two new ones.
  runner.sandbox.listModels = async () => { throw new Error("catalog timeout"); };
  await runner.refreshModels();
  clock.now += 15 * 60_000;
  for (let i = 0; i < 2; i++) {
    clock.now += 60_000;
    await runner.refreshModels();
  }
  assert.deepEqual(runner.modelClis, { m: ["pi"] });
});

test("a launch waits with a visible reason until host memory fits the sandbox at its limit plus the reserve", async () => {
  const memory = [];
  let availableGb = 5;
  const host = jobHost({
    concurrency: 2,
    setup({ experiment }) { experiment.sandboxMemoryGb = 4; },
    sleep() { availableGb = 30; },
    run({ name, options, submit }) {
      memory.push(options.memory);
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  host.runner.memInfo = () => ({ totalGb: 31, availableGb });
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  assert.deepEqual(memory, ["4g", "4g"]);
  const held = host.states().find((s) => /Waiting for host memory/.test(s.rounds[0].tasks[0].summary)).rounds[0].tasks[0];
  assert.deepEqual([held.status, held.summary],
    ["queued", "Waiting for host memory: needs 6 GB (4 GB + 2 GB reserve), 5.0 GB available."]);
  assert.ok(done.rounds[0].tasks.every((t) => !/Waiting/.test(t.summary)));

  const legacy = [];
  const old = jobHost({
    run({ name, options, submit }) {
      legacy.push(options.memory);
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  await old.runner.pollOnce();
  assert.deepEqual(legacy, ["2g", "2g"]);
  assert.deepEqual(readMemInfo({ readFileSync: () => "MemTotal:       32505856 kB\nMemFree: 1 kB\nMemAvailable:    4194304 kB\n" }),
    { totalGb: 31, availableGb: 4 });
  assert.deepEqual(readMemInfo({ readFileSync: () => { throw new Error("ENOENT"); } }), { totalGb: null, availableGb: null });
});

test("a launch needs its own limit and the reserve, plus only the headroom live sandboxes may still take", () => {
  assert.equal(memoryNeededGb(4, 2, []), 6);
  // 4 GB sandboxes using 3 GB and 1 GB can still grow by 1 GB and 3 GB.
  assert.equal(memoryNeededGb(4, 2, [{ limitGb: 4, usedGb: 3 }, { limitGb: 4, usedGb: 1 }]), 10);
  // Five running sandboxes using 2 GB each: the sixth needs 16 GB, not 6 x 4 + 2 = 26 GB.
  assert.equal(memoryNeededGb(4, 2, Array.from({ length: 5 }, () => ({ limitGb: 4, usedGb: 2 }))), 16);
  // A sandbox at its limit adds nothing; one whose use is unknown counts in full.
  assert.equal(memoryNeededGb(4, 2, [{ limitGb: 4, usedGb: 4.2 }, { limitGb: 4, usedGb: null }]), 10);
  // Unknown everywhere is the conservative rule: every sandbox at its limit.
  assert.equal(memoryNeededGb(4, 2, Array.from({ length: 5 }, () => ({ limitGb: 4, usedGb: null }))), 6 * 4 + 2);
});

test("a sandbox launches beside a running one that leaves room for it, but not beside one it cannot measure", async () => {
  const launchBeside = async (usedBytes) => {
    let naps = 0;
    let probes = 0;
    let bStarted = false;
    let overlapped;
    const host = jobHost({
      concurrency: 2,
      setup({ experiment }) { experiment.sandboxMemoryGb = 4; },
      // A real tick, so the first launch progresses while the second one waits.
      sleep: () => {
        naps++;
        return new Promise((resolve) => setImmediate(resolve));
      },
      async run({ name, options, submit }) {
        if (name === "a-R1") {
          options.onMemoryProbe(async () => {
            probes++;
            return usedBytes;
          });
          // Ends either way, once the second launch has had time to pass the gate.
          while (!bStarted && naps <= 20) await new Promise((resolve) => setImmediate(resolve));
          overlapped = bStarted;
        } else {
          bStarted = true;
        }
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
    });
    // 7 GB free holds one 4 GB sandbox and the 2 GB reserve, but not two sandboxes at their limits.
    host.runner.memInfo = () => ({ totalGb: 16, availableGb: 7 });
    const done = await host.runner.pollOnce();
    assert.equal(done.status, "completed");
    return { overlapped, probes, host };
  };
  // 3.5 GB in use leaves 0.5 GB of headroom: 4 + 2 + 0.5 fits in 7.
  const measured = await launchBeside(3.5 * 2 ** 30);
  assert.equal(measured.overlapped, true);
  assert.ok(measured.probes >= 1);
  // Its state shows the effective parallelism next to the experiment's concurrency.
  assert.ok(measured.host.states().some((s) => s.liveSandboxes === 2 && s.concurrency === 2));
  assert.equal(measured.host.states().at(-1).liveSandboxes, 0);
  const unknown = await launchBeside(null);
  assert.equal(unknown.overlapped, false);
  assert.ok(unknown.host.states().some((s) => s.rounds[0].tasks[1].summary ===
    "Waiting for host memory: needs 10 GB (4 GB + 2 GB reserve + 4 GB headroom of 1 running), 7.0 GB available."));
});

test("a sandbox that can never fit on its host says so", async () => {
  let totalGb = 5;
  const host = jobHost({
    setup({ experiment }) { experiment.sandboxMemoryGb = 4; },
    // Someone gives the host more memory, as the reason asks.
    sleep() { totalGb = 32; },
    run({ name, submit }) {
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  host.runner.memInfo = () => ({ totalGb, availableGb: totalGb - 1 });
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  assert.ok(host.states().some((s) => s.rounds[0].tasks[0].summary ===
    "Never fits on this host: 4 GB per sandbox + 2 GB reserve is more than its 5 GB of memory. " +
    "Cancel, or give the host more memory and restart the Runner."));
});

test("heartbeats report the host's memory and reserve, and nothing where the host cannot tell", async () => {
  const { runner, requests } = runnerHost();
  runner.memInfo = () => ({ totalGb: 31.2, availableGb: 20.5 });
  await runner.sendHeartbeat();
  assert.deepEqual(requests.at(-1).body.memory, { totalGb: 31.2, availableGb: 20.5, reserveGb: 2 });
  runner.memInfo = () => ({ totalGb: null, availableGb: null });
  await runner.sendHeartbeat();
  assert.equal("memory" in requests.at(-1).body, false);
});

test("a round with fewer slots than competitors starts in a recorded, seeded shuffle; a full pool keeps competitor order", async () => {
  const names = ["a", "b", "c", "d", "e"].map((model) => `${model}-R1`);
  const setup = ({ experiment }) => {
    experiment.rounds[0].tasks = names.map((name) => ({
      ...experiment.rounds[0].tasks[0], model: name[0], competitorKey: name[0], strategyName: name
    }));
  };
  const run = ({ name, submit }) => {
    submit(name, name);
    return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
  };
  const shuffled = jobHost({ setup, run });
  shuffled.runner.dispatchSeed = () => 12345;
  const done = await shuffled.runner.pollOnce();
  const expected = dispatchOrder(done.rounds[0].tasks, 12345).map((t) => t.strategyName);
  assert.equal(done.rounds[0].dispatchSeed, 12345);
  assert.deepEqual(shuffled.runs.map((r) => r.name), expected);
  assert.notDeepEqual(expected, names);
  assert.deepEqual(expected.toSorted(), names);

  const full = jobHost({ concurrency: 5, setup, run });
  full.runner.dispatchSeed = () => 12345;
  const ordered = await full.runner.pollOnce();
  assert.equal(ordered.rounds[0].dispatchSeed, undefined);
  assert.deepEqual(full.runs.map((r) => r.name), names);
});

test("a resumed round relaunches its interrupted attempts before unstarted tasks, each group in the seeded order", async () => {
  const names = ["a", "b", "c", "d", "e"].map((model) => `${model}-R1`);
  const interrupted = ["b-R1", "e-R1"];
  const host = jobHost({
    setup({ experiment }) {
      const round = experiment.rounds[0];
      // Recorded before the restart.
      round.dispatchSeed = 12345;
      round.tasks = names.map((name) => ({
        ...round.tasks[0], model: name[0], competitorKey: name[0], strategyName: name,
        ...(interrupted.includes(name) && { retryPending: true, attempts: 1, startedAt: "2025-12-31T23:00:00.000Z" })
      }));
    },
    run({ name, submit }) {
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  assert.deepEqual(dispatchOrder(done.rounds[0].tasks, 12345).map((t) => t.strategyName), ["a-R1", "c-R1", "d-R1", "b-R1", "e-R1"]);
  assert.deepEqual(host.runs.map((r) => r.name), ["b-R1", "e-R1", "a-R1", "c-R1", "d-R1"]);
});

test("without a time limit the prompt keeps the open budget, and neither the seat nor the sandbox gets a deadline", async () => {
  const seen = [];
  const host = jobHost({
    setup({ experiment }) { experiment.timeoutSec = 0; },
    run({ name, options, submit }) {
      seen.push(options);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  for (const { prompt, timeoutSec } of seen) {
    assert.equal(timeoutSec, 0);
    assert.match(prompt, /^Time budget: none set\. Stop once further changes no longer improve your results\.$/m);
    assert.match(prompt, /Once you have submitted, only your latest submission counts: later edits count only if you submit again\./);
    assert.match(prompt, /the Runner registers \.\/strategy\.js under your seat as you leave it, provided it passes validation/);
    assert.ok(prompt.includes(diskCondition()));
    assert.doesNotMatch(prompt, /deadline|date -u/i);
  }
  const seats = host.requests.filter((r) => r.path === "/api/eval/runner/eval-1/seats");
  assert.ok(seats.length && seats.every((r) => !("expiresAt" in r.body)));
  assert.ok(done.rounds[0].tasks.every((t) => t.deadlineAt === undefined && t.submissionCount === 1));
});

test("attempts share one time limit: a crash does not reset the clock, and the seat expires at the attempt's deadline", async () => {
  const seen = [];
  const host = jobHost({
    run({ name, options, submit }) {
      seen.push([name, options.timeoutSec, options.prompt]);
      if (name === "a-R1" && seen.length === 1) {
        host.clock.now += 100_000;
        return { exitCode: 1, stderr: "upstream_stream_read_error", cost: { source: "header", totalUsd: 0 } };
      }
      host.clock.now += 10_000;
      submit(name, name);
      submit(name, `${name} v2`);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  assert.equal(done.status, "completed");
  // The 5 s retry backoff between the attempts is not agent time.
  assert.deepEqual(seen.map(([name, sec]) => [name, sec]), [["a-R1", 300], ["a-R1", 200], ["b-R1", 300]]);
  const resumed = seen[1][2];
  assert.ok(resumed.startsWith(`${resumeNotice(false)}\n\n`));
  assert.match(resumed, /^Time limit: 5 minutes of wall-clock time for this task\. This session started at 2026-01-01T00:01:45Z; time lost to the interruption was not counted\. New deadline: 2026-01-01T00:05:05Z \(UTC\), 3 minutes from the start of this session\. Check the time with `date -u`\.$/m);
  const a = done.rounds[0].tasks[0];
  assert.deepEqual(a.attemptLog.map((r) => [r.attempt, r.deadlineAt, r.activeSec]), [
    [1, "2026-01-01T00:05:00.000Z", 100],
    [2, "2026-01-01T00:05:05.000Z", 10]
  ]);
  assert.deepEqual([a.deadlineAt, a.durationSec, a.submissionCount], ["2026-01-01T00:05:05.000Z", 110, 2]);
  assert.ok(a.firstSubmittedAt < a.lastSubmittedAt);
  const seats = host.requests.filter((r) => r.path === "/api/eval/runner/eval-1/seats").map((r) => r.body.expiresAt);
  assert.deepEqual(seats.slice(0, 2), ["2026-01-01T00:05:00.000Z", "2026-01-01T00:05:05.000Z"]);
});

test("a resumed task with no time left launches nothing and registers its draft as at the deadline", async () => {
  const host = jobHost({
    setup({ experiment }) {
      Object.assign(experiment.rounds[0].tasks[0], {
        retryPending: true, attempts: 1, durationSec: 250, costUsd: 0, startedAt: "2025-12-31T23:00:00.000Z",
        promptVersion: GUIDES.classic.initial, seatIds: ["seat-1-a-1"],
        attemptLog: [{
          attempt: 1, startedAt: "2025-12-31T23:00:00.000Z", endedAt: "2025-12-31T23:04:10.000Z", activeSec: 250,
          costUsd: 0, exitCode: null, reason: "interrupted"
        }]
      });
    }
  });
  host.runner.fs.writeFileSync(path.join("memory", "eval-1", "round-1", "a", "strategy.js"), "draft a");
  const done = await host.runner.pollOnce();
  assert.deepEqual(host.runs.map((r) => r.name), ["b-R1"]);
  const a = done.rounds[0].tasks[0];
  assert.deepEqual([a.status, a.attempts, a.submissionCount], ["submitted", 1, 0]);
  assert.match(a.summary, /\[after timeout fallback\]$/);
  assert.equal(host.strategies.find((s) => s.id === a.strategyId).code, "draft a");
});

test("a launch checkpoint that waits out an outage relaunches with a fresh deadline", async () => {
  let slow = true;
  const seen = [];
  const host = jobHost({
    intercept({ path: url }) {
      if (url === "/api/eval/runner/eval-1/state" && slow && host.requests.some((r) => r.path.endsWith("/seats"))) {
        slow = false;
        host.clock.now += 120_000;
      }
    },
    run({ name, options, submit }) {
      seen.push([name, options.timeoutSec]);
      submit(name, name);
      return { cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  assert.deepEqual(seen, [["a-R1", 300], ["b-R1", 300]]);
  assert.deepEqual(done.rounds[0].tasks[0].attemptLog.map((r) => [r.attempt, r.deadlineAt]), [[1, "2026-01-01T00:07:00.000Z"]]);
});

test("a resumed agent gets a neutral notice and the unchanged task, with or without its session history", () => {
  // Sent for any resumed attempt, so it names no cause.
  assert.equal(resumeNotice(true),
    "Your previous session was interrupted. Your workspace and session history are preserved. " +
    "Continue the same task under the same rules.");
  assert.match(resumeNotice(false), /Your workspace is preserved\./);
  for (const notice of [resumeNotice(true), resumeNotice(false)]) {
    assert.doesNotMatch(notice, /submit|finish|hurry|quick|remaining|time|sparring|validat/i);
  }
});

test("a second Runner process on the same workspace root is refused until the first one is gone", (t) => {
  const root = fsReal.mkdtempSync(path.join(os.tmpdir(), "eval-lock-"));
  t.after(() => fsReal.rmSync(root, { recursive: true, force: true }));
  const lockFile = path.join(root, ".runner.lock");
  const boot = "boot-1";
  const release = lockWorkspace(fsReal, root, { pid: 101, alive: () => true, boot });
  assert.equal(fsReal.readFileSync(lockFile, "utf8"), "101 boot-1\n");
  assert.throws(() => lockWorkspace(fsReal, root, { pid: 202, alive: () => true, boot }), /Another Runner \(pid 101\) is using/);
  // A lock left by a process that died is taken over.
  const second = lockWorkspace(fsReal, root, { pid: 202, alive: (pid) => pid !== 101, boot });
  assert.equal(fsReal.readFileSync(lockFile, "utf8"), "202 boot-1\n");
  release();
  assert.ok(fsReal.existsSync(lockFile), "a stale holder never removes its successor's lock");
  // After a reboot, the recorded PID may belong to an unrelated live process.
  const rebooted = lockWorkspace(fsReal, root, { pid: 303, alive: () => true, boot: "boot-2" });
  assert.equal(fsReal.readFileSync(lockFile, "utf8"), "303 boot-2\n");
  second();
  rebooted();
  assert.ok(!fsReal.existsSync(lockFile));
  fsReal.writeFileSync(lockFile, "");
  assert.throws(() => lockWorkspace(fsReal, root, { pid: 404, alive: () => false, boot }), /Another Runner is using/);
});

test("bills of experiments that ended while the Runner was away are settled from its journal once", async () => {
  const id = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const posted = [];
  const files = new Map([[path.join("memory", ".metering", `${id}.json.charges`), "0.2\n0.3\n0.1"]]);
  const { runner } = runnerHost({
    fs: { existsSync: (f) => files.has(f), readFileSync: (f) => files.get(f) },
    respond({ path: url, body }) {
      if (url === "/api/eval/runner/bills") {
        return { bills: [{ experimentId: "eval-9", round: 1, competitorKey: "a", id, attempt: 2, observedUsd: 0.2 },
          { experimentId: "eval-9", round: 1, competitorKey: "b", id: "elsewhere", attempt: 1, observedUsd: 0 }] };
      }
      posted.push([url, body]);
      return { ok: true, settled: true };
    }
  });
  await runner.settleBills();
  await runner.settleBills();
  // A torn last line is dropped: the known charges stay a subtotal.
  assert.deepEqual(posted, [[`/api/eval/runner/eval-9/bills/${id}`, {
    round: 1, competitorKey: "a", usd: 0.5, incomplete: true, unmeteredRequests: 1, totalRequests: 2
  }]]);
});

test("an attempt's log keeps a bounded amount of output with one notice, and a failing disk never throws out of the stream handler", () => {
  const files = new Map();
  let failing = false;
  const fs = {
    mkdirSync() {},
    appendFileSync(file, text) {
      if (failing) throw new Error("ENOSPC: no space left on device");
      files.set(file, (files.get(file) ?? "") + text);
    }
  };
  const errors = [];
  const logger = { error: (...args) => errors.push(args.join(" ")) };
  const task = { cli: "pi", model: "m" };
  const log = agentLog(fs, "a.log", logger, 100);
  log.start({ attempt: 1, startedAt: "2026-01-01T00:00:00.000Z" }, task);
  log.write("stdout", "A".repeat(60));
  log.write("stdout", "B".repeat(30));
  log.write("stderr", "C".repeat(5));
  log.end({ stdout: "D".repeat(500) }, "1 ended: completed, exit 0");
  const text = files.get("a.log");
  assert.ok(text.includes(`--- stdout ---\n${"A".repeat(60)}\n--- output truncated: this log keeps 100 bytes of output per attempt ---\n`));
  assert.ok(!/[BCD]/.test(text) && !text.includes("--- stderr ---"));
  assert.equal(text.match(/output truncated/g).length, 1);
  assert.match(text, /\n=== attempt 1 ended: completed, exit 0 ===\n$/);
  // The next attempt has its own allowance.
  const next = agentLog(fs, "a.log", logger, 100);
  next.start({ attempt: 2, startedAt: "2026-01-01T00:10:00.000Z" }, task);
  next.write("stdout", "E".repeat(50));
  assert.ok(files.get("a.log").endsWith(`--- stdout ---\n${"E".repeat(50)}`));
  failing = true;
  for (let i = 0; i < 5; i++) assert.doesNotThrow(() => next.write("stdout", "F"));
  assert.doesNotThrow(() => next.end(null, "2 ended: completed, exit 0"));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Cannot write agent log a\.log: ENOSPC/);
});

test("the fallback reads a draft only whole and within the size limit, never through a link, and only if changed by the deadline", (t) => {
  const root = fsReal.mkdtempSync(path.join(os.tmpdir(), "eval-draft-"));
  t.after(() => fsReal.rmSync(root, { recursive: true, force: true }));
  const logger = { error() {} };
  const draft = (rel, text) => {
    const file = path.join(root, rel);
    fsReal.mkdirSync(path.dirname(file), { recursive: true });
    fsReal.rmSync(file, { force: true });
    fsReal.writeFileSync(file, text);
    return file;
  };
  const later = Date.now() + 60_000;
  // An oversized root draft is skipped, never cut short and registered; a changed subfolder draft counts instead.
  draft("strategy.js", "x".repeat(MAX_STRATEGY_BYTES + 2048));
  draft(path.join("src", "strategy.js"), "function decide(){}");
  assert.deepEqual(readChangedStrategy(fsReal, root, null, logger, later), { code: "function decide(){}", late: false });
  // A file that grew after its size was taken is still read no further than the limit and a small margin.
  const reads = [];
  const lying = {
    ...fsReal,
    openSync(...args) {
      reads.push(0);
      return fsReal.openSync(...args);
    },
    fstatSync: (fd) => Object.assign(fsReal.fstatSync(fd), { size: 10 }),
    readSync(...args) {
      const got = fsReal.readSync(...args);
      reads[reads.length - 1] += got;
      return got;
    }
  };
  draft("strategy.js", "x".repeat(10 * MAX_STRATEGY_BYTES));
  assert.equal(readChangedStrategy(lying, root, null, logger, later).code, "function decide(){}");
  assert.deepEqual(reads, [MAX_STRATEGY_BYTES + 1024 + 1, "function decide(){}".length]);
  // A draft at the limit is read whole.
  draft("strategy.js", "y".repeat(MAX_STRATEGY_BYTES));
  assert.equal(readChangedStrategy(fsReal, root, null, logger, later).code.length, MAX_STRATEGY_BYTES);
  // An mtime set back before the deadline does not hide a change made after it.
  fsReal.rmSync(path.join(root, "src"), { recursive: true });
  const file = draft("strategy.js", "function late(){}");
  const past = new Date(Date.now() - 3_600_000);
  fsReal.utimesSync(file, past, past);
  const deadline = Date.now() - 60_000;
  assert.deepEqual(readChangedStrategy(fsReal, root, null, logger, deadline), { code: null, late: true });
  assert.deepEqual(readChangedStrategy(fsReal, root, "function late(){}", logger, deadline), { code: null, late: false });
  assert.deepEqual(readChangedStrategy(fsReal, root, null, logger, null), { code: "function late(){}", late: false });
  const outside = path.join(fsReal.mkdtempSync(path.join(os.tmpdir(), "eval-host-")), "host.js");
  t.after(() => fsReal.rmSync(path.dirname(outside), { recursive: true, force: true }));
  fsReal.writeFileSync(outside, "function host(){}");
  fsReal.rmSync(file);
  try {
    fsReal.symlinkSync(outside, file);
  } catch (err) {
    t.diagnostic(`symlinks unavailable: ${err.code}`);
    return;
  }
  assert.deepEqual(readChangedStrategy(fsReal, root, null, logger, null), { code: null, late: false });
});

test("the fallback examines a bounded number of entries and a folder's own files before its subfolders", async () => {
  let handedOut = 0;
  const { runner, requests, errors } = jobHost({
    run({ name, files, root, options }) {
      // Listed before the draft: a walk that entered it first would never reach ./strategy.js.
      for (let i = 0; i < 12_000; i++) files.set(path.join(options.workspace, "junk", `f${i}`), "");
      files.set(root, `draft ${name}`);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const opendir = runner.fs.opendirSync;
  runner.fs.opendirSync = (dir) => {
    const handle = opendir(dir);
    return {
      closeSync: handle.closeSync,
      readSync() {
        const entry = handle.readSync();
        if (entry) handedOut++;
        return entry;
      }
    };
  };
  await runner.pollOnce();
  const fallbacks = requests.filter((r) => /\/seats\/[^/]+\/strategies$/.test(r.path)).map((r) => r.body.code);
  assert.deepEqual(fallbacks, ["draft a-R1", "draft b-R1"]);
  assert.equal(handedOut, 2 * 10_000);
  assert.match(errors.join("\n"), /Looked for strategy\.js in only 10000 entries/);
});

test("only a draft last changed by the attempt's deadline is registered when the agent times out", async () => {
  const host = jobHost({
    run({ name, root, files, mtimes }) {
      const { deadlineAt } = host.states().at(-1).rounds[0].tasks.find((t) => t.strategyName === name);
      files.set(root, `draft ${name}`);
      // a saved its draft before the deadline; b kept writing while its sandbox was being stopped.
      mtimes.set(root, Date.parse(deadlineAt) + (name === "a-R1" ? -1000 : 1000));
      return { exitCode: 124, timedOut: true, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  const [a, b] = done.rounds[0].tasks;
  assert.deepEqual([a.status, b.status], ["submitted", "failed"]);
  assert.match(a.summary, /\[after timeout fallback\]$/);
  assert.equal(host.strategies.find((s) => s.id === a.strategyId).code, "draft a-R1");
  assert.equal(b.error, "./strategy.js changed after the deadline, so the Runner registered nothing.");
  assert.ok(!host.strategies.some((s) => s.code === "draft b-R1"));
});

test("a sandbox stopped at its disk limit is not retried, registers no draft and records why", async () => {
  const stop = { reason: "/workspace and /session-history hold 2.10 GiB, over the 2.00 GiB limit.", bytes: 2.1 * 2 ** 30, entries: 12 };
  const limits = [];
  let files;
  const host = jobHost({
    run({ name, options, root, submit, files: store }) {
      files = store;
      limits.push([name, options.maxFileSize, options.diskLimit]);
      files.set(root, `draft ${name}`);
      if (name === "b-R1") submit(name, `final ${name}`);
      // Agent-written stderr that looks transient must not buy a retry.
      return { exitCode: 137, stderr: "ECONNRESET", diskLimitExceeded: stop, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const done = await host.runner.pollOnce();
  // 1 GiB per file, 2 GiB or 50,000 entries per sandbox, and 5 GiB left free on its disks.
  assert.deepEqual(limits, ["a-R1", "b-R1"].map((name) => [name, 2 ** 30, {
    bytes: 2 ** 31, entries: 50_000, minFreeBytes: 5 * 2 ** 30, freeSpacePaths: []
  }]));
  const [a, b] = done.rounds[0].tasks;
  assert.deepEqual([a.status, a.error, a.attempts, a.attemptLog[0].reason], ["failed", `Sandbox stopped: ${stop.reason}`, 1, "error"]);
  assert.equal(b.status, "submitted");
  assert.ok(b.summary.endsWith(` [sandbox stopped: ${stop.reason}]`), b.summary);
  assert.ok(!host.requests.some((r) => /\/seats\/[^/]+\/strategies$/.test(r.path)));
  const log = files.get(path.join("memory", ".agent-logs", "eval-1", "round-1", "a.log"));
  assert.ok(log.endsWith(`: error, exit 137, stopped: ${stop.reason} ===\n`), log);
});

test("a Pi retag during a claim returns the accepted lease without spending on other seats", async () => {
  const original = {
    imageId: `sha256:${"a".repeat(64)}`, piVersion: "1.10.0", magicVersion: "0.49.153", profiles: ["bare-v1"]
  };
  const changed = { ...original, imageId: `sha256:${"b".repeat(64)}` };
  let catalog = original;
  const host = runnerHost({
    sandbox: {
      runDoctor: async () => ({ images: { pi: { present: true } }, piCatalog: catalog }),
      inspectPiCatalog: () => catalog,
    },
    async respond({ path, body }) {
      if (path === "/api/eval/runner/claim") {
        assert.deepEqual(body.piCatalog, catalog);
        if (catalog !== original) return { experiment: null };
        catalog = changed;
        await host.runner.refreshCapabilities();
        return { experiment: {
          id: "exp", status: "running", claimGeneration: 2, runnerId: "local-runner", piCatalog: original,
          rounds: [{ tasks: [{ cli: "codex" }, { cli: "pi", harnessProfile: "bare-v1" }] }]
        } };
      }
      if (path === "/api/eval/runner/exp/release") return { experiment: { ...body.experiment, status: "awaiting_provider" } };
      return { ok: true };
    }
  });
  await host.runner.start();
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "awaiting_provider");
  assert.deepEqual(result.unavailableProfiles, ["bare-v1"]);
  assert.ok(!host.requests.some(r => r.path.endsWith("/seats")));
  assert.equal(host.runner.activeEvalId, null);
  catalog = { ...original, imageId: `sha256:${"c".repeat(64)}` };
  assert.equal(await host.runner.pollOnce(), null);
});

test("a rejected inline retry checkpoints the paid draft as resumable while waiting for Pi", async () => {
  let attempts = 0;
  const host = jobHost({
    rounds: 2,
    async run({ name, options, root, files, submit }) {
      if (name === "a-R2") {
        attempts++;
        if (attempts === 1) {
          files.set(root, "paid draft");
          return { exitCode: 1, proxy: { lastStatus: 502 }, cost: { source: "header", totalUsd: 0.1 } };
        }
        if (attempts === 2) throw Object.assign(new Error("Unavailable"), { code: "SANDBOX_PROFILE_UNAVAILABLE" });
        assert.equal(files.get(root), "paid draft");
      }
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 }, cliVersion: "1.10.0" };
    }
  });
  const result = await host.runner.pollOnce();
  const held = host.states().map(s => s.rounds[1].tasks[0]).find(t => t.status === "queued" && t.attempts === 1);
  assert.equal(held?.retryPending, true);
  assert.equal(result.rounds[1].tasks[0].cliVersion, "1.10.0");
});

test("Cloud keeps a confirmed Pi catalog through one failed probe and rechecks the pinned launch before spending", async () => {
  const piCatalog = {
    imageId: `sha256:${"a".repeat(64)}`, piVersion: "1.10.0", magicVersion: "0.49.153", profiles: ["bare-v1"]
  };
  for (const persistent of [false, true]) {
    const started = [];
    let first = true;
    const host = jobHost({
      setup({ experiment }) {
        experiment.piCatalog = piCatalog;
        experiment.rounds[0].tasks[0].harnessProfile = "bare-v1";
      },
      run({ options, name, submit }) {
        const profiled = name === "a-R1";
        if (profiled) assert.equal(options.profileImageId, piCatalog.imageId);
        const image = profiled && (persistent || first) ? `sha256:${"b".repeat(64)}` : piCatalog.imageId;
        if (profiled) first = false;
        if (options.shouldLaunch({
          network: "llm-only", dockerNetwork: "none", harnessProfile: options.harnessProfile, profileImageId: image
        })) {
          started.push(name);
          submit(name, name);
          return { exitCode: 0, cost: { source: "header", totalUsd: 0.25 } };
        }
        throw new Error("Unexpected launch decline");
      }
    });
    let failure = false;
    host.runner.sandbox.runDoctor = async () => {
      if (failure) throw new Error("transient image inspection error");
      return { images: { pi: { present: true } }, piCatalog };
    };
    await host.runner.start();
    failure = true;
    await host.runner.refreshCapabilities();
    await host.runner.sendHeartbeat();
    assert.deepEqual(host.requests.findLast(r => r.path.endsWith("/heartbeat")).body.piCatalog, piCatalog);
    failure = false;
    const result = await host.runner.pollOnce();
    assert.deepEqual(started, persistent ? ["b-R1"] : ["a-R1", "b-R1"]);
    assert.equal(result.status, persistent ? "awaiting_provider" : "completed");
    assert.equal(result.totalCostUsd, persistent ? 0.25 : 0.5);
    if (persistent) {
      assert.deepEqual(result.unavailableProfiles, ["bare-v1"]);
      assert.ok(!result.unavailableModels?.length);
    }
    const a = result.rounds[0].tasks[0];
    assert.equal(a.attemptLog.length, persistent ? 0 : 1);
    assert.ok(host.waits.some(ms => ms > 0));
  }
});

test("the Runner refuses to start a sandbox that does not report an llm-only network", async () => {
  for (const launch of [{ network: "open", dockerNetwork: "bridge" }, { network: "llm-only", dockerNetwork: "bridge" }, undefined]) {
    const started = [];
    const host = jobHost({
      run({ name, options }) {
        // Mirrors runSandbox: the gate runs right before the container would start.
        if (!options.shouldLaunch(launch)) throw Object.assign(new Error("declined"), { code: "SANDBOX_LAUNCH_DECLINED" });
        started.push(name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
    });
    const result = await host.runner.pollOnce();
    assert.deepEqual(started, []);
    assert.equal(result.status, "failed");
    assert.match(result.errorMessage, /^Refused to launch pi \/ a: Auto Eval needs an llm-only sandbox/);
    const [a, b] = result.rounds[0].tasks;
    assert.deepEqual([a.status, a.costUsd, a.attempts, a.attemptLog], ["failed", 0, undefined, []]);
    assert.equal(b.status, "queued");
    assert.ok([...host.seats.values()].every((seat) => seat.revoked));
  }
});

test("receipts, charge journals and transcripts stay outside every mount the agent can write", async () => {
  const seen = [];
  const host = jobHost({
    run({ name, options, submit }) {
      seen.push(options);
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  host.runner.historyRoot = path.resolve("private-history");
  assert.equal((await host.runner.pollOnce()).status, "completed");
  assert.equal(seen.length, 2);
  for (const { workspace, historyDir, summaryOut, transcriptOut } of seen) {
    for (const mount of [workspace, historyDir]) {
      for (const file of [summaryOut, `${summaryOut}.charges`, transcriptOut]) {
        const rel = path.relative(path.resolve(mount), path.resolve(file));
        assert.ok(rel.startsWith("..") || path.isAbsolute(rel), `${file} is inside ${mount}`);
      }
    }
  }
});

test("the fallback's strategy size limit is the server's", () => {
  const source = fsReal.readFileSync(new URL("../src/sandbox/validator.ts", import.meta.url), "utf8");
  const [, expression] = /export const MAX_STRATEGY_BYTES = ([\d\s*]+);/.exec(source);
  assert.equal(expression.split("*").reduce((n, factor) => n * Number(factor), 1), MAX_STRATEGY_BYTES);
});

test("a recovered receipt of a disk-limit stop never gets its draft registered, whether the CLI exited or timed out", async () => {
  const stop = { reason: "/workspace holds 2.10 GiB, over the 2.00 GiB limit.", bytes: 2.1 * 2 ** 30, entries: 12 };
  for (const ending of [{ exitCode: 0 }, { exitCode: 124, timedOut: true }]) {
    const pendingId = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    const host = jobHost({
      setup({ experiment }) {
        experiment.timeoutSec = 3600;
        Object.assign(experiment.rounds[0].tasks[0], {
          retryPending: true, costPending: true, attempts: 1, startedAt: "2025-12-31T23:00:00.000Z", durationSec: 600,
          promptVersion: GUIDES.classic.initial, seatIds: ["seat-1-a-1"],
          pendingBill: { id: pendingId, attempt: 1, observedUsd: 0, priorIncomplete: false },
          attemptLog: [{
            attempt: 1, startedAt: "2025-12-31T23:00:00.000Z", endedAt: "2025-12-31T23:10:00.000Z", activeSec: 600,
            costUsd: null, exitCode: null, reason: "interrupted"
          }]
        });
      },
      // The kept workspace is still over the limit, so the resumed attempt is stopped again.
      run({ name, submit }) {
        if (name === "a-R1") return { exitCode: 137, diskLimitExceeded: stop, cost: { source: "header", totalUsd: 0 } };
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
    });
    host.runner.fs.writeFileSync(path.join("memory", "eval-1", "round-1", "a", "strategy.js"), "draft a");
    // The Runner died after the sandbox was stopped, before it recorded the attempt.
    host.runner.fs.writeFileSync(path.join("memory", ".metering", `${pendingId}.json`), JSON.stringify({
      ...ending, diskLimitExceeded: stop, durationMs: 300_000, cost: { source: "header", totalUsd: 0 }
    }));
    const a = (await host.runner.pollOnce()).rounds[0].tasks[0];
    assert.ok(!host.strategies.some((s) => s.code === "draft a"), JSON.stringify(ending));
    assert.deepEqual([a.status, a.error], ["failed", `Sandbox stopped: ${stop.reason}`]);
    assert.deepEqual(a.attemptLog.map((r) => [r.attempt, r.reason]), [[1, "error"], [2, "error"]]);
  }
});

test("the free-space floor defaults to 5 GiB, follows its settings and takes only readable absolute extra paths", () => {
  const statfs = (p) => {
    if (p === "/missing") throw Object.assign(new Error("no such file"), { code: "ENOENT" });
  };
  assert.deepEqual(diskFloor(undefined, undefined, statfs), { minFreeBytes: 5 * 2 ** 30, freeSpacePaths: [] });
  assert.deepEqual(diskFloor("0", "", statfs), { minFreeBytes: 0, freeSpacePaths: [] });
  assert.deepEqual(diskFloor("1.5", " /mnt/c , /srv ", statfs), { minFreeBytes: 1.5 * 2 ** 30, freeSpacePaths: ["/mnt/c", "/srv"] });
  assert.equal(diskFloor("lots", "", statfs).minFreeBytes, 5 * 2 ** 30);
  assert.throws(() => diskFloor("5", "mnt/c", statfs), /"mnt\/c", not an absolute path/);
  assert.throws(() => diskFloor("5", "/missing", statfs), /cannot read the free space of \/missing \(ENOENT\)/);
  const runner = new Runner({
    serverUrl: "https://arena.invalid", workspaceRoot: "memory", sandbox: {}, minFreeBytes: 7, freeSpacePaths: ["/mnt/c"]
  });
  assert.deepEqual(runner.diskLimit, { bytes: 2 ** 31, entries: 50_000, minFreeBytes: 7, freeSpacePaths: ["/mnt/c"] });
});

// What the arena serves at /api/eval/runner/skills/:id: the hash covers the serialized files array.
function servedSkill(id = "fog-notes-v1", files = [
  { path: "SKILL.md", content: `---\nname: ${id}\ndescription: Notes.\n---\n<!-- ai-sandbox-skill-read: ${id}/SKILL.md -->\n` },
  { path: "references/01-aim.md", content: `<!-- ai-sandbox-skill-read: ${id}/references/01-aim.md -->\nAim.\n` }
]) {
  return { id, variant: "classic", description: "Notes.", hash: crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex"), files };
}

// Task a of every round pins the skill; b has none.
function skillHost({ served = servedSkill(), pin = { id: served.id, hash: served.hash }, skills = "v1", rounds = 1, run } = {}) {
  const host = jobHost({
    rounds,
    setup({ experiment }) {
      for (const round of experiment.rounds) round.tasks[0].skills = [pin];
    },
    intercept: ({ path: url }) => (url === `/api/eval/runner/skills/${pin.id}` ? served : undefined),
    run
  });
  host.runner.sandbox.runDoctor = async () => ({ images: { pi: { present: true, skills } } });
  return host;
}

test("a skill seat gets its verified skill read-only outside every workspace; seats without it get nothing", async () => {
  const served = servedSkill();
  const launches = [];
  const host = skillHost({
    served,
    rounds: 2,
    run({ name, options, submit, files }) {
      const names = options.skills?.map(s => s.name) ?? [];
      assert.equal(options.shouldLaunch({ ...OFFLINE, skills: names }), true);
      launches.push({ name, skills: options.skills, skill: options.skills && files.get(path.join(options.skills[0].dir, "SKILL.md")) });
      submit(name, `final ${name}`);
      return {
        exitCode: 0, cost: { source: "header", totalUsd: 0 },
        ...(options.skills && { skillReads: [{ marker: `${served.id}/SKILL.md`, request: 2, at: "2026-01-01T00:00:02.000Z" }] })
      };
    }
  });
  const modes = new Map();
  host.runner.fs.chmodSync = (file, mode) => modes.set(file, mode);
  const result = await host.runner.pollOnce();
  assert.equal(result.status, "completed");
  const dir = path.join("memory", ".eval-skills", served.hash, served.id);
  assert.deepEqual(launches.map(l => [l.name, l.skills, l.skill]), [
    ["a-R1", [{ name: served.id, dir }], served.files[0].content], ["b-R1", undefined, undefined],
    ["a-R2", [{ name: served.id, dir }], served.files[0].content], ["b-R2", undefined, undefined]
  ]);
  // Downloaded once, then reused while it verifies.
  assert.equal(host.requests.filter(r => r.path === `/api/eval/runner/skills/${served.id}`).length, 1);
  assert.equal(modes.get(path.join(dir, "SKILL.md")), 0o444);
  assert.equal(modes.get(path.join(dir, "references", "01-aim.md")), 0o444);
  assert.equal(modes.get(dir), 0o555);
  assert.equal(modes.get(path.join(dir, "references")), 0o555);
  for (const round of result.rounds) {
    const rel = path.relative(path.join("memory", result.id, `round-${round.round}`), dir);
    assert.ok(rel.startsWith(".."), rel);
  }
  const [a, b] = result.rounds[0].tasks;
  assert.deepEqual(a.skillReads, [{ marker: `${served.id}/SKILL.md`, request: 2, at: "2026-01-01T00:00:02.000Z", attempt: 1 }]);
  assert.equal(b.skillReads, undefined);
  assert.deepEqual(host.requests.findLast(r => r.path === "/api/eval/runner/heartbeat").body.skillClis, ["pi"]);
});

test("a served skill that differs from its pin parks the arm before any launch, and other seats still run", async () => {
  const served = servedSkill();
  const tampered = { ...served, files: [...served.files, { path: "references/02-extra.md", content: "planted" }] };
  for (const [manifest, pin] of [[served, { id: served.id, hash: "0".repeat(64) }], [tampered, { id: served.id, hash: served.hash }]]) {
    const started = [];
    const host = skillHost({
      served: manifest, pin,
      run({ name, options, submit }) {
        started.push(name);
        options.shouldLaunch({ ...OFFLINE, skills: [] });
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
    });
    const paused = await host.runner.pollOnce();
    assert.deepEqual(started, ["b-R1"]);
    assert.equal(paused.status, "awaiting_provider");
    assert.deepEqual(paused.unavailableSkills, ["pi"]);
    const [a, b] = paused.rounds[0].tasks;
    assert.deepEqual([a.status, a.attempts, a.error], ["queued", undefined, undefined]);
    assert.match(a.summary, /pi \+fog-notes-v1 \/ a unavailable/);
    assert.equal(b.status, "submitted");
  }
});

test("a skill with an unsafe manifest fails its task before any launch", async () => {
  const unsafe = servedSkill("fog-notes-v1", [{ path: "../SKILL.md", content: "x" }]);
  const started = [];
  const host = skillHost({
    served: unsafe,
    run({ name, submit }) {
      started.push(name);
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  const result = await host.runner.pollOnce();
  assert.deepEqual(started, ["b-R1"]);
  const [a] = result.rounds[0].tasks;
  assert.deepEqual([a.status, a.costUsd], ["failed", 0]);
  assert.match(a.error, /^Cannot mount the competitor's skills: Skill fog-notes-v1 has an unsafe path/);
});

test("a claim declares the harnesses whose images mount skills", async () => {
  const host = skillHost();
  await host.runner.refreshCapabilities();
  await host.runner.pollOnce();
  assert.deepEqual(host.requests.find(r => r.path === "/api/eval/runner/claim").body.skillClis, ["pi"]);
});

test("a skill seat refuses a sandbox that would mount other skills than its own", async () => {
  const served = servedSkill();
  const refusals = [];
  const host = skillHost({
    served,
    run({ name, options, submit }) {
      if (options.skills) {
        for (const skills of [[], ["other-v1"], [served.id, "other-v1"]]) {
          try {
            options.shouldLaunch({ ...OFFLINE, skills });
            refusals.push(null);
          } catch (err) {
            refusals.push(err.code);
          }
        }
      }
      submit(name, name);
      return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
    }
  });
  assert.equal((await host.runner.pollOnce()).status, "completed");
  assert.deepEqual(refusals, Array(3).fill("SANDBOX_SKILLS_UNSUPPORTED"));
});

test("skill reads keep each file's first sighting across attempts", async () => {
  const served = servedSkill();
  const at = n => `2026-01-01T00:00:0${n}.000Z`;
  let attempt = 0;
  const host = skillHost({
    served,
    run({ name, options, submit }) {
      if (!options.skills) {
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0 } };
      }
      if (++attempt === 1) {
        return {
          exitCode: 1, stderr: "terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)", cost: { source: "header", totalUsd: 0.1 },
          skillReads: [{ marker: `${served.id}/SKILL.md`, request: 3, at: at(1) }]
        };
      }
      submit(name, name);
      // A resumed session re-sends what it already read.
      return {
        exitCode: 0, cost: { source: "header", totalUsd: 0.1 },
        skillReads: [
          { marker: `${served.id}/SKILL.md`, request: 1, at: at(2) },
          { marker: `${served.id}/references/01-aim.md`, request: 2, at: at(3) }
        ]
      };
    }
  });
  const result = await host.runner.pollOnce();
  assert.equal(attempt, 2);
  const [a] = result.rounds[0].tasks;
  assert.deepEqual([a.status, a.attempts], ["submitted", 2]);
  assert.deepEqual(a.skillReads, [
    { marker: `${served.id}/SKILL.md`, request: 3, at: at(1), attempt: 1 },
    { marker: `${served.id}/references/01-aim.md`, request: 2, at: at(3), attempt: 2 }
  ]);
});

test("a skill seat never starts without its skills: on a harness without support it parks the experiment", async () => {
  for (const unsupported of ["image", "launch"]) {
    const started = [];
    const host = skillHost({
      skills: unsupported === "image" ? null : "v1",
      run({ name, options, submit }) {
        // An older sandbox reports no skills in its launch identity.
        assert.equal(options.shouldLaunch(OFFLINE), true);
        started.push(name);
        submit(name, name);
        return { exitCode: 0, cost: { source: "header", totalUsd: 0.25 } };
      }
    });
    const paused = await host.runner.pollOnce();
    assert.deepEqual(started, ["b-R1"], unsupported);
    assert.equal(paused.status, "awaiting_provider");
    assert.deepEqual(paused.unavailableSkills, ["pi"]);
    assert.ok(!paused.unavailableModels?.length);
    const [a] = paused.rounds[0].tasks;
    assert.deepEqual([a.status, a.attempts], ["queued", undefined]);
    assert.match(a.summary, /pi \+fog-notes-v1 \/ a unavailable/);
  }
});

test("skills are written whole and read-only, reused while intact and rewritten when changed", async (t) => {
  const root = fsReal.mkdtempSync(path.join(os.tmpdir(), "eval-skills-"));
  t.after(() => {
    for (const dir of [root, ...fsReal.readdirSync(root, { recursive: true }).map(rel => path.join(root, rel))]) {
      try { fsReal.chmodSync(dir, 0o755); } catch {}
    }
    fsReal.rmSync(root, { recursive: true, force: true });
  });
  const served = servedSkill();
  let fetches = 0;
  const apiJson = async (url) => {
    assert.equal(url, `/api/eval/runner/skills/${served.id}`);
    fetches++;
    return served;
  };
  const pins = [{ id: served.id, hash: served.hash }];
  const [mount] = await mountSkills(fsReal, apiJson, root, pins);
  assert.deepEqual(mount, { name: served.id, dir: path.join(root, served.hash, served.id) });
  assert.equal(fsReal.readFileSync(path.join(mount.dir, "references", "01-aim.md"), "utf8"), served.files[1].content);
  if (process.platform !== "win32") {
    assert.equal(fsReal.statSync(path.join(mount.dir, "SKILL.md")).mode & 0o777, 0o444);
    assert.equal(fsReal.statSync(mount.dir).mode & 0o777, 0o555);
  }
  await mountSkills(fsReal, apiJson, root, pins);
  assert.equal(fetches, 1);
  // A changed copy is replaced, never mounted.
  const file = path.join(mount.dir, "SKILL.md");
  fsReal.chmodSync(mount.dir, 0o755);
  fsReal.chmodSync(file, 0o644);
  fsReal.writeFileSync(file, "changed");
  await mountSkills(fsReal, apiJson, root, pins);
  assert.equal(fetches, 2);
  assert.equal(fsReal.readFileSync(file, "utf8"), served.files[0].content);
  await assert.rejects(mountSkills(fsReal, apiJson, root, [{ id: "../x", hash: served.hash }]), /Invalid skill pin/);
});

test("the local game socket never relays the skill routes", async () => {
  const { withSeatApi } = await import("../scripts/eval-seat-api.mjs");
  const seen = [];
  const fetch = async (url) => {
    seen.push(url);
    return Response.json({ files: [] });
  };
  await withSeatApi({ envId: "d".repeat(64), origin: "https://arena.invalid", key: `seat_${"k".repeat(43)}`, fetch }, async ({ socketPath }) => {
    for (const url of [
      "/api/eval/runner/skills/tactical-fog-playbook-v1", "/api/env/local/../../eval/runner/skills/tactical-fog-playbook-v1",
      "/api/eval/skills", "/api/env/local/eval/skills", "/api/env/local/eval/runner/skills/tactical-fog-playbook-v1"
    ]) {
      assert.equal((await seatRequest(socketPath, "GET", url)).status, 403, url);
    }
  });
  assert.deepEqual(seen, []);
});
