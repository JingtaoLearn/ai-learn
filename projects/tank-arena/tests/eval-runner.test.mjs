import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Runner } from "../scripts/eval-runner.mjs";
import { createExperimentBudget } from "../scripts/eval-budget.mjs";

test("only actual spend affects launch decisions; known zero and unknown cost are distinct", () => {
  const exp = { totalCostUsd: 0, maxTotalCostUsd: 1 };
  const budget = createExperimentBudget(exp);
  assert.equal(budget.startTask().finish({ cost: { source: "unavailable", totalUsd: 0 }, proxy: { requests: [] } }), 0);
  assert.equal(budget.startTask().finish({ cost: { source: "header", totalUsd: 0 } }), 0);
  assert.ok(!exp.costIncomplete);
  const task = budget.startTask();
  task.onInferenceCost(0.4);
  task.onInferenceCost(null);
  assert.equal(task.finish({ cost: { source: "unavailable", totalUsd: 0.4 } }), null);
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

function runnerHost({ sandbox = {}, fs, respond = () => ({ ok: true }) } = {}) {
  const requests = [];
  const errors = [];
  const waits = [];
  const runner = new Runner({
    serverUrl: "https://arena.invalid",
    runnerId: "local-runner",
    workspaceRoot: "memory",
    fs,
    now: () => Date.UTC(2026, 0, 1),
    sandbox: {
      SUPPORTED_CLIS: ["codex", "pi", "antigravity"],
      listModels: async () => [],
      runDoctor: async () => ({ images: {} }),
      ...sandbox
    },
    async fetch(url, { method = "GET", body, headers, signal }) {
      const request = { path: new URL(url).pathname, method, body: body && JSON.parse(body), headers, signal };
      requests.push(request);
      const reply = await respond(request);
      return reply instanceof Response ? reply : Response.json(reply);
    },
    sleep: async (ms) => { waits.push(ms); },
    logger: { log() {}, error: (...args) => errors.push(args.join(" ")) }
  });
  return { runner, requests, errors, waits };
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

function jobHost({ rounds = 1, concurrency = 1, gameVariant = "classic", intercept, run } = {}) {
  const experiment = {
    id: "eval-1", envId: jobEnv, name: "Eval", gameVariant, status: "running",
    concurrency, totalRounds: rounds, maxTotalCostUsd: 5, totalCostUsd: 0, timeoutSec: 300,
    seedCount: 2, swapSeats: true, runnerId: "local-runner",
    rounds: Array.from({ length: rounds }, (_, i) => ({
      round: i + 1, status: "pending", tournamentId: null,
      tasks: ["a", "b"].map((model) => ({
        model, competitorKey: model, cli: "pi", round: i + 1, reasoningEffort: "high",
        strategyName: `${model}-R${i + 1}`, status: "queued", strategyId: null, costUsd: null
      }))
    }))
  };
  const runs = [];
  const strategies = [];
  const files = new Map();
  const fs = {
    mkdirSync() {},
    realpathSync: (file) => file,
    existsSync: (file) => files.has(file),
    readFileSync: (file) => files.get(file),
    writeFileSync: (file, value) => files.set(file, value),
    lstatSync: (file) => ({
      isFile: () => files.has(file), isDirectory: () => !files.has(file), isSymbolicLink: () => false, mtimeMs: 1
    }),
    readdirSync(dir) {
      const entries = new Map();
      for (const file of files.keys()) {
        if (!file.startsWith(dir + path.sep)) continue;
        const [name, child] = path.relative(dir, file).split(path.sep);
        entries.set(name, { name, isDirectory: () => !!child, isFile: () => !child });
      }
      return [...entries.values()];
    }
  };
  function submit(name, code) {
    const strategy = { id: `s-${name}`, name, code };
    strategies.unshift(strategy);
    return strategy;
  }

  let current = experiment;
  let tournament;
  const host = runnerHost({
    fs,
    sandbox: {
      async runSandbox(options) {
        const name = options.prompt.match(/- name: "([^"]+)"/)[1];
        const root = path.join(options.workspace, "strategy.js");
        runs.push({ name, parent: files.get(root) });
        if (run) return run({ options, name, files, root, submit });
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
      if (url === "/api/eval/runner/eval-1/state") {
        current = body.experiment;
        return { experiment: current };
      }
      if (url === `${jobApi}/games/classic/spec`) {
        return { activePromptVersion: "20261201-090000", activeIteratePromptVersion: "20261201-090001" };
      }
      if (url === `${jobApi}/games/tactical-fog/spec`) {
        return { activePromptVersion: "20261201-100000", activeIteratePromptVersion: "20261201-100001" };
      }
      if (url.endsWith("/strategies") && method === "GET") {
        return { strategies: strategies.map(({ id, name }) => ({ id, name, code: "" })) };
      }
      if (url.endsWith("/code")) return strategies.find((s) => url.endsWith(`/${s.id}/code`));
      if (url === `${jobApi}/strategies` && method === "POST") {
        return { strategy: submit(body.name, body.code) };
      }
      if (url === `${jobApi}/tournaments` && method === "POST") {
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
  const states = () => host.requests.filter((r) => r.path.endsWith("/state")).map((r) => r.body.experiment);
  return { ...host, runs, states };
}

test("each sandbox receives its assigned guide revision and the right replay for its game", async () => {
  for (const [gameVariant, initial, iterate, frames] of [
    ["classic", "20261201-090000", "20261201-090001", "replay.frames"],
    ["tactical-fog", "20261201-100000", "20261201-100001", "replay.tacticalFrames"]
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
    assert.ok(prompts.get("a-R1").includes(`${jobApi}/prompts/${initial}?format=text`));
    const child = prompts.get("a-R2");
    assert.ok(child.includes(`${jobApi}/prompts/${iterate}?format=text`));
    assert.ok(child.includes(`${jobApi}/strategies/s-a-R1/analysis?tournamentId=tour-1`));
    assert.ok(child.includes(frames));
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

test("a tournament result racing user cancellation never turns the experiment into a failure or success", async () => {
  for (const status of ["running", "completed", "failed"]) {
    const { runner, states, errors } = jobHost({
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

test("each round creates one keyed tournament across retries and seats the previous champion", async () => {
  let tries = 0;
  const { runner, requests } = jobHost({
    rounds: 2,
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
  assert.deepEqual(creates.at(-1).body.strategyIds, ["s-a-R2", "s-b-R2", "s-a-R1"]);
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

test("iteration uses registered direct submissions, not stale files or an old champion after a failed round", async () => {
  const { runner, runs } = jobHost({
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
  const { runner, requests } = jobHost({
    rounds: 2,
    run({ name, submit, files, options }) {
      if (name.endsWith("R1")) submit(name, `original ${name}`);
      else files.set(path.join(options.workspace, "src", "strategy.js"), `child ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    },
    intercept({ path, body }) {
      if (path === `${jobApi}/strategies` && body.name === "b-R2") {
        return Response.json({ error: "Unknown outcome" }, { status: 503 });
      }
    }
  });
  const result = await runner.pollOnce();
  const fallbacks = requests.filter((r) => r.path === `${jobApi}/strategies`);
  assert.deepEqual(fallbacks.map((r) => r.body.code), ["child a-R2", "child b-R2"]);
  assert.equal(fallbacks[0].body.parentStrategyId, "s-a-R1");
  assert.equal(fallbacks[0].body.basedOnTournamentId, "tour-1");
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
    assert.equal(last.rounds[0].tasks[1].costUsd, null);
    assert.equal(last.costIncomplete, true);
    assert.equal(last.totalCostUsd, 0.3);
    assert.equal(runs.length, 4);
    assert.equal(last.status, "completed");
    const telemetry = requests.find((r) => r.path.endsWith("/s-b-R1/telemetry"));
    assert.equal(telemetry.body.telemetry.costUsd, null);
  }
});

test("running processes finish beyond the budget and the final tournament still runs", async () => {
  const calls = [];
  const { runner } = jobHost({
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
  assert.equal(result.status, "completed");
  assert.equal(result.rounds[0].tournamentId, "tour-1");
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
        return Response.json({ error: "No strategy list" }, { status: 500 });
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
  let lists = 0;
  let charged = false;
  const { runner, states, runs } = jobHost({
    concurrency: 2,
    async intercept({ path, body }) {
      if (path.endsWith("/strategies") && ++lists === 2) await started.promise;
      if (path.endsWith("/state") && body.experiment.rounds[0].tasks[1].status === "coding" && !charged) {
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
          stderr: "messages_translation_error: An unexpected error occurred during streaming, retry your request.",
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
