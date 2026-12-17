import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Runner } from "../scripts/eval-runner.mjs";
import { createExperimentBudget } from "../scripts/eval-budget.mjs";

test("a local refusal releases no money and does not freeze future affordable requests", () => {
  const exp = { totalCostUsd: 0, maxTotalCostUsd: 1 };
  const budget = createExperimentBudget(exp, () => false);
  const first = budget.startTask().billingGuard({ inputUsd: 0.1, outputUsd: 0.7 });
  const other = budget.startTask();
  assert.throws(() => other.billingGuard({ inputUsd: 0.3, outputUsd: 0.2 }), /budget/);
  assert.equal(other.finish({ source: "unavailable", totalUsd: 0 }), 0);
  first(0.1);
  budget.startTask().billingGuard({ inputUsd: 0.3, outputUsd: 0.2 })(0.5);
  assert.equal(exp.totalCostUsd, 0.6);
  assert.throws(() => budget.startTask().billingGuard({ inputUsd: 0.01, outputUsd: null }), /pricing/);
  assert.ok(budget.skipReason());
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

function jobHost({ rounds = 1, concurrency = 1, intercept, run } = {}) {
  const experiment = {
    id: "eval-1", envId: "env", name: "Eval", gameVariant: "classic", status: "running",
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
    existsSync: (file) => files.has(file),
    readFileSync: (file) => files.get(file),
    writeFileSync: (file, value) => files.set(file, value),
    statSync: (file) => ({ isFile: () => files.has(file), mtimeMs: 1 }),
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
      if (url === "/api/eval/runner/claim" || url === "/api/env/env/eval") return { experiment: current };
      if (url === "/api/eval/runner/heartbeat" || url.endsWith("/telemetry")) return { ok: true };
      if (url === "/api/eval/runner/eval-1/state") {
        current = body.experiment;
        return { experiment: current };
      }
      if (url.endsWith("/spec")) return { activePromptVersion: "v1", activeIteratePromptVersion: "v2" };
      if (url.endsWith("/strategies") && method === "GET") {
        return { strategies: strategies.map(({ id, name }) => ({ id, name, code: "" })) };
      }
      if (url.endsWith("/code")) return strategies.find((s) => url.endsWith(`/${s.id}/code`));
      if (url === "/api/env/env/strategies" && method === "POST") {
        return { strategy: submit(body.name, body.code) };
      }
      if (url === "/api/env/env/tournaments" && method === "POST") {
        tournament = {
          ...body, id: `tour-${current.currentRound}`, status: "queued",
          standings: body.strategyIds.map((strategyId) => ({ strategyId }))
        };
        return { tournament };
      }
      if (tournament && url === `/api/env/env/tournaments/${tournament.id}`) {
        return { tournament: { ...tournament, status: "completed" } };
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }
  });
  const states = () => host.requests.filter((r) => r.path.endsWith("/state")).map((r) => r.body.experiment);
  return { ...host, runs, states };
}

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
        if (path === "/api/env/env/eval") {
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

test("an unchanged root allows a changed subfolder fallback with parent linkage, never an unsafe replay", async () => {
  const { runner, requests } = jobHost({
    rounds: 2,
    run({ name, submit, files, options }) {
      if (name.endsWith("R1")) submit(name, `original ${name}`);
      else files.set(path.join(options.workspace, "src", "strategy.js"), `child ${name}`);
      return { cost: { source: "header", totalUsd: 0.1 } };
    },
    intercept({ path, body }) {
      if (path === "/api/env/env/strategies" && body.name === "b-R2") {
        return Response.json({ error: "Unknown outcome" }, { status: 503 });
      }
    }
  });
  const result = await runner.pollOnce();
  const fallbacks = requests.filter((r) => r.path === "/api/env/env/strategies");
  assert.deepEqual(fallbacks.map((r) => r.body.code), ["child a-R2", "child b-R2"]);
  assert.equal(fallbacks[0].body.parentStrategyId, "s-a-R1");
  assert.equal(fallbacks[0].body.basedOnTournamentId, "tour-1");
  assert.match(result.rounds[1].tasks[1].error, /Unknown outcome/);
  assert.equal(result.status, "completed");
});

test("unavailable or invalid cost is not zero: keep the known subtotal and stop subsequent work", async () => {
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
    assert.equal(runs.length, 2);
    const telemetry = requests.find((r) => r.path.endsWith("/s-b-R1/telemetry"));
    assert.equal(telemetry.body.telemetry.costUsd, null);
  }
});

test("concurrent sandboxes reserve the same $5 budget per inference and reconcile actuals only once", async () => {
  const decisions = [];
  let settleFirst;
  const { runner } = jobHost({
    concurrency: 2,
    async run({ name, options, submit }) {
      const reserve = (outputUsd) => options.billingGuard({ inputUsd: 0.5, outputUsd });
      submit(name, name);
      if (name === "a-R1") {
        settleFirst = reserve(2.5);
        await new Promise(setImmediate);
        return { cost: { source: "header", totalUsd: 1 } };
      }
      try { reserve(2.5); } catch (err) { decisions.push(err.message); }
      settleFirst(1); // releases $2, so $4 now fits
      const settleSecond = reserve(3.5);
      settleSecond(4.2); // a higher bill for an already-issued request is not clipped
      try { reserve(0.1); } catch (err) { decisions.push(err.message); }
      return { cost: { source: "header", totalUsd: 4.2 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(decisions.length, 2);
  for (const reason of decisions) assert.match(reason, /budget|maxTotalCostUsd/);
  assert.equal(result.totalCostUsd, 5.2);
  assert.deepEqual(result.rounds[0].tasks.map((t) => t.costUsd), [1, 4.2]);
  assert.ok(!result.costIncomplete);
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

test("an unsettled inference makes the task incomplete and freezes peer calls, not their already-issued bills", async () => {
  let refusal;
  const { runner } = jobHost({
    concurrency: 2,
    async run({ name, options }) {
      const reserve = () => options.billingGuard({ inputUsd: 0.05, outputUsd: 0.5 });
      if (name === "a-R1") {
        reserve()(0.15);
        reserve(); // No report for the second request when the sandbox exits.
        await new Promise(setImmediate);
        return { cost: { source: "header", totalUsd: 0.15 } };
      }
      const issued = reserve();
      await new Promise(setImmediate);
      try { reserve(); } catch (err) { refusal = err.message; }
      issued(0.4);
      return { cost: { source: "header", totalUsd: 0.4 } };
    }
  });
  const result = await runner.pollOnce();
  assert.match(refusal ?? "", /unavailable/);
  assert.equal(result.costIncomplete, true);
  assert.equal(result.totalCostUsd, 0.55);
  assert.deepEqual(result.rounds[0].tasks.map((t) => t.costUsd), [null, 0.4]);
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

test("a cancellation received by heartbeat stops new calls while the current request settles", async () => {
  let coding = false;
  let denied = false;
  const { runner, runs } = jobHost({
    intercept({ path, body }) {
      if (coding && path.endsWith("/heartbeat") && body.activeEvalId) {
        return { ok: true, activeExperiment: { id: body.activeEvalId, status: "cancelled" } };
      }
    },
    async run({ options }) {
      coding = true;
      const quote = { inputUsd: 0.1, outputUsd: 0.1 };
      const settle = options.billingGuard(quote);
      await runner.sendHeartbeat();
      try { options.billingGuard(quote); } catch { denied = true; }
      settle(0.13);
      return { cost: { source: "header", totalUsd: 0.13 } };
    }
  });
  const result = await runner.pollOnce();
  assert.equal(denied, true);
  assert.equal(result.status, "cancelled");
  assert.equal(result.totalCostUsd, 0.13);
  assert.equal(runs.length, 1);
});
