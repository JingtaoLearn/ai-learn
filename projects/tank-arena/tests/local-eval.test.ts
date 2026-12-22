import { expect, it, vi } from "vitest";
import { createServer } from "../src/server/index.js";
import { Runner } from "../scripts/eval-runner.mjs";
import { DEFAULT_EVAL_CLAIM_GRACE_MS } from "../src/shared/evaluation.js";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const portal = `/api/console/${"b".repeat(64)}`;
const cloud = "fixture-cloud".padEnd(32, "-");
const local = "fixture-local".padEnd(32, "-");
// Past the claim grace, and past the startup grace in which the server blames its own downtime.
const STALE_MS = 2 * DEFAULT_EVAL_CLAIM_GRACE_MS + 60_000;

// A sandboxed CLI reaches the arena only through its game socket.
function seatPost(socketPath: string, path: string, body: object) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ socketPath, method: "POST", path, headers: { "content-type": "application/json" } }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.once("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function fixture() {
  vi.stubEnv("EVAL_CONSOLE_TOKEN", "b".repeat(64));
  vi.stubEnv("COMPUTE_WORKER_TOKEN", cloud);
  vi.stubEnv("EVAL_LOCAL_RUNNER_TOKEN", local);
  vi.stubEnv("EVAL_LOCAL_RUNNER_ID", "desk");
  try {
    const arena = await createServer(":memory:");
    const post = (url: string, payload: object, token = "", key = "") => arena.inject({
      method: "POST", url, payload, headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(key && { "idempotency-key": key })
      }
    });
    const heartbeat = (token: string, runnerId: string, model: string) => post("/api/eval/runner/heartbeat", {
      runnerId, models: [model], clis: ["pi"], modelClis: { [model]: ["pi"] }, catalogAt: Date.now()
    }, token);
    const create = (executionTarget: string, model: string) => post(`${portal}/experiments`, {
      executionTarget, totalRounds: 1, competitors: [{ cli: "pi", model }, { cli: "pi", model }]
    });
    const claim = (token: string, runnerId: string, experimentId?: string, key?: string) =>
      post("/api/eval/runner/claim", { runnerId, experimentId }, token, key);
    return { arena, post, heartbeat, create, claim };
  } finally {
    vi.unstubAllEnvs();
  }
}

it("routes whole experiments to independent catalogs and never lets Cloud drain the Local queue", async ({ onTestFinished }) => {
  const { arena, heartbeat, create, claim, post } = await fixture();
  onTestFinished(() => arena.close());
  expect((await create("local", "desk-model")).statusCode).toBe(409);
  expect((await heartbeat(local, "desk", "desk-model")).statusCode).toBe(200);
  expect((await arena.inject("/api/health")).json().evalRunnerOnline).toBe(false);
  expect((await heartbeat(cloud, "vm", "cloud-model")).statusCode).toBe(200);
  const status = (await arena.inject(`${portal}/status`)).json();
  expect(status.runners.local.runner.models).toEqual(["desk-model"]);
  expect(status.runner.models).toEqual(["cloud-model"]);
  expect((await arena.inject("/api/eval/runner/status")).body).not.toContain("desk-model");
  expect((await create("local", "cloud-model")).statusCode).toBe(400);
  expect((await create("other", "desk-model")).statusCode).toBe(400);
  expect((await post(`${portal}/experiments`, {
    executionTarget: "local", competitors: ["..", "ok"].map(key => ({ key, cli: "pi", model: "desk-model" }))
  })).statusCode).toBe(400);
  const desk = (await create("local", "desk-model")).json().experiment;
  expect(desk).toMatchObject({ executionTarget: "local", targetRunnerId: "desk" });
  await post("/api/eval/runner/heartbeat", {
    runnerId: "desk", models: ["desk-model", "private-model"], clis: ["pi"],
    modelClis: { "desk-model": ["pi"], "private-model": ["pi"] }, catalogAt: Date.now()
  }, local);
  const view = (await arena.inject(`/api/env/${desk.envId}/eval`)).json();
  expect(view.runnerStatus).toEqual({ online: true, busy: false, providersReady: true });
  expect(view.canManage).toBe(false);
  const headers = { "x-eval-console-token": "b".repeat(64) };
  expect((await arena.inject({ url: `/api/env/${desk.envId}/eval`, headers })).json().canManage).toBe(true);
  expect((await post(`/api/env/${desk.envId}/eval/cancel`, {}, cloud)).statusCode).toBe(403);
  const vm = (await create("cloud", "cloud-model")).json().experiment;
  expect((await claim(local, "desk", vm.id)).json().experiment).toBeNull();
  expect((await claim(cloud, "vm")).json().experiment.id).toBe(vm.id);
  expect((await claim(cloud, "vm")).json().experiment).toBeNull();
  expect((await claim(local, "desk")).statusCode).toBe(400);
  expect((await claim(local, "wrong", desk.id)).statusCode).toBe(403);
  const active = (await claim(local, "desk", desk.id, "claim")).json().experiment;
  expect(active).toMatchObject({ id: desk.id, status: "running", runnerId: "desk" });
  expect((await claim(local, "desk", desk.id, "claim")).json().experiment.id).toBe(desk.id);
  const other = (await create("local", "desk-model")).json().experiment;
  expect((await claim(local, "desk", other.id)).json().experiment).toBeNull();
  expect((await post(`/api/eval/runner/${desk.id}/state`, { experiment: active }, cloud)).statusCode).toBe(403);
  expect((await post(`/api/eval/runner/${desk.id}/state`, { experiment: { ...active, executionTarget: "cloud" } }, local)).statusCode).toBe(409);
  expect((await post("/api/compute/claim", { workerId: "desk" }, local)).statusCode).toBe(401);
  expect((await post("/api/eval/runner/recover", { runnerId: "desk" }, local)).statusCode).toBe(401);
});

const astra = "gpt-6.3-astra";
const piCatalog = {
  imageId: `sha256:${"a".repeat(64)}`, piVersion: "1.10.0", magicVersion: "0.49.153",
  profiles: ["bare-v1", "magic-memory-v1", "magic-astra-v1"]
};

it("pins supported Pi profiles to every round, not to the submitted display label or client image", async ({ onTestFinished }) => {
  const { arena, post } = await fixture();
  onTestFinished(() => arena.close());
  const launch = (cli = "pi", model = astra, harnessProfile: unknown = "magic-astra-v1") => post(`${portal}/experiments`, {
    executionTarget: "local", totalRounds: 2, piCatalog: { ...piCatalog, imageId: "untrusted" },
    competitors: [{ cli: "pi", model: astra, harnessProfile: "bare-v1", label: "Magic Astra" }, { cli, model, harnessProfile }]
  });
  const heartbeat = (catalog?: object) => post("/api/eval/runner/heartbeat", {
    runnerId: "desk", clis: ["pi", "codex"], models: [astra, "other"],
    modelClis: { [astra]: ["pi", "codex"], other: ["pi"] }, piCatalog: catalog, catalogAt: Date.now()
  }, local);
  await heartbeat();
  expect((await launch()).statusCode).toBe(400);
  await heartbeat({ ...piCatalog, profiles: ["bare-v1"] });
  expect((await launch()).statusCode).toBe(400);
  await heartbeat(piCatalog);
  for (const invalid of [launch("codex"), launch("pi", "other"), launch("pi", astra, "../plugin"),
    launch("pi", astra, ["bare-v1"]), launch("pi", astra, null)]) {
    expect((await invalid).statusCode).toBe(400);
  }
  const created = (await launch()).json().experiment;
  const stored = (await arena.inject(`/api/env/${created.envId}/eval`)).json().experiment;
  expect(stored.piCatalog).toEqual(piCatalog);
  const profiles = [{ harnessProfile: "bare-v1" }, { harnessProfile: "magic-astra-v1" }];
  expect(stored.competitors).toMatchObject(profiles);
  expect(stored.rounds).toMatchObject([{ tasks: profiles }, { tasks: profiles }]);
});

it("fences Pi assignments against outdated runners, changed images and relabeled attempts", async ({ onTestFinished }) => {
  const { arena, post, claim } = await fixture();
  onTestFinished(() => arena.close());
  const changed = { ...piCatalog, imageId: `sha256:${"b".repeat(64)}` };
  const report = (catalog: typeof piCatalog) => post("/api/eval/runner/heartbeat", {
    runnerId: "desk", models: [astra], modelClis: { [astra]: ["pi"] }, clis: ["pi"],
    piCatalog: catalog, catalogAt: Date.now()
  }, local);
  await report(piCatalog);
  const exp = (await post(`${portal}/experiments`, {
    executionTarget: "local", totalRounds: 1, competitors: ["bare-v1", "magic-astra-v1"]
      .map(harnessProfile => ({ cli: "pi", model: astra, harnessProfile }))
  })).json().experiment;
  const take = (catalog: typeof piCatalog) => post("/api/eval/runner/claim", {
    runnerId: "desk", experimentId: exp.id, piCatalog: catalog
  }, local, "claim-profile");
  expect((await claim(local, "desk", exp.id)).json().experiment).toBeNull();
  expect((await take(changed)).json().experiment).toBeNull();
  const active = (await take({ ...piCatalog, profiles: [...piCatalog.profiles].reverse() })).json().experiment;
  expect(active.status).toBe("running");
  expect((await take(changed)).json().experiment).toBeNull();
  const switched = structuredClone(active);
  switched.rounds[0].tasks[0].harnessProfile = "magic-astra-v1";
  expect((await post(`/api/eval/runner/${exp.id}/state`, { experiment: switched }, local)).statusCode).toBe(409);
  expect((await post(`/api/eval/runner/${exp.id}/release`, {
    experiment: { ...active, piCatalog: changed }
  }, local)).statusCode).toBe(409);
  const paused = (await post(`/api/eval/runner/${exp.id}/state`, {
    experiment: { ...active, status: "paused" }
  }, local)).json().experiment;
  const resume = () => post(`${portal}/env/${exp.envId}/resume`, { expectedUpdatedAt: paused.updatedAt });
  await report(changed);
  expect((await arena.inject(`/api/env/${exp.envId}/eval`)).json().runnerStatus.providersReady).toBe(false);
  expect((await resume()).statusCode).toBe(409);
  await report(piCatalog);
  expect((await resume()).statusCode).toBe(200);
});

it("rejects wrong assignments and unsafe workspaces before touching local files", async ({ onTestFinished }) => {
  const { arena, create, claim, heartbeat } = await fixture();
  onTestFinished(() => arena.close());
  await heartbeat(local, "desk", "desk-model");
  const queued = (await create("local", "desk-model")).json().experiment;
  const exp = (await claim(local, "desk", queued.id)).json().experiment;
  const root = mkdtempSync(join(tmpdir(), "unused-workspace-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const runner = new Runner({
    runnerId: "desk", target: "local", token: local, serverUrl: "https://preview.invalid", workspaceRoot: root,
    fetch: async (url: string) => {
      if (url.endsWith("/claim")) return Response.json({ experiment: exp });
      throw new Error("No other requests are expected.");
    }
  });
  await expect(runner.pollOnce(`eval-${crypto.randomUUID()}`)).rejects.toThrow(/approval/);
  exp.rounds[0].tasks[0].competitorKey = exp.competitors[0].key = "..";
  await expect(runner.pollOnce(exp.id)).rejects.toThrow(/workspace/);
  expect(readdirSync(root)).toEqual([]);
});

it("declares skill support in a Local claim and rejects skill seats it did not offer or with unsafe pins", async ({ onTestFinished }) => {
  const { arena, create, claim, heartbeat } = await fixture();
  onTestFinished(() => arena.close());
  await heartbeat(local, "desk", "desk-model");
  const queued = (await create("local", "desk-model")).json().experiment;
  const exp = (await claim(local, "desk", queued.id)).json().experiment;
  const root = mkdtempSync(join(tmpdir(), "unused-workspace-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const claims: Array<{ skillClis?: unknown }> = [];
  const runner = new Runner({
    runnerId: "desk", target: "local", token: local, serverUrl: "https://preview.invalid", workspaceRoot: root,
    fetch: async (url: string, init?: { body?: string }) => {
      if (!url.endsWith("/claim")) throw new Error("No other requests are expected.");
      claims.push(JSON.parse(init?.body ?? "{}"));
      return Response.json({ experiment: exp });
    }
  });
  const pin = (hash: string) => [{ id: "fog-notes-v1", hash }];
  exp.competitors[0].skills = exp.rounds[0].tasks[0].skills = pin("a".repeat(64));
  await expect(runner.pollOnce(exp.id)).rejects.toThrow(/skills this Runner did not offer/);
  runner.skillClis = ["pi"];
  exp.competitors[0].skills = exp.rounds[0].tasks[0].skills = pin("../x");
  await expect(runner.pollOnce(exp.id)).rejects.toThrow(/skills this Runner did not offer/);
  expect(claims.map(c => c.skillClis)).toEqual([[], ["pi"]]);
  expect(readdirSync(root)).toEqual([]);
});

async function runnerFixture(onTestFinished: (cleanup: () => Promise<void>) => void, interrupt?: (signal: AbortSignal) => void) {
  const { arena, post, create } = await fixture();
  const root = mkdtempSync(join(tmpdir(), "arena-desk-"));
  onTestFinished(async () => { await arena.close(); rmSync(root, { recursive: true, force: true }); });
  const launches: string[] = [];
  const faults = {
    refuseTimeoutDraft: false, dropSubmission: false, loseTelemetry: false, loseTournament: false, loseParent: false
  };
  const runner = new Runner({
    runnerId: "desk", target: "local", token: local, serverUrl: "https://preview.invalid", workspaceRoot: root,
    now: () => Date.now() + 30_000,
    dispatchSeed: () => 0,
    sleep: () => new Promise(resolve => setTimeout(resolve, 20)),
    fetch: async (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => {
      const path = new URL(url).pathname;
      // The Runner credential never leaves the runner routes; the game socket carries only its seat key.
      if (!path.startsWith("/api/eval/runner/")) expect(JSON.stringify(init.headers ?? {})).not.toContain(local);
      if ((faults.refuseTimeoutDraft && path.endsWith("/strategies") && init.method === "POST") ||
          (faults.loseTelemetry && path.endsWith("/telemetry"))) return new Response("", { status: 502 });
      const r = await arena.inject({ url: path, method: init.method, headers: init.headers, payload: init.body });
      if (faults.dropSubmission && path.endsWith("/strategies") && init.method === "POST" && r.statusCode === 201) {
        throw new TypeError("fetch failed");
      }
      if ((faults.loseTournament && path.endsWith("/tournaments") && init.method === "POST") ||
          (faults.loseParent && path.endsWith("/code"))) return new Response("", { status: 502 });
      return new Response(r.body, { status: r.statusCode });
    },
    sandbox: {
      SUPPORTED_CLIS: ["pi"], listModels: async () => [{ id: "desk-model", clis: ["pi"] }],
      runDoctor: async () => ({ images: { pi: { present: true } } }),
      async runSandbox({ workspace, tags, signal, network, seatSocketPath }) {
        expect([network, Boolean(seatSocketPath)]).toEqual(["llm-only", true]);
        launches.push(tags.find((tag: string) => tag.startsWith("round:")));
        if (interrupt) {
          interrupt(signal);
          return { exitCode: 143, cost: { source: "header", totalUsd: 0.2 } };
        }
        writeFileSync(join(workspace, "strategy.js"),
          `// ${launches.length}\nfunction decide(){return {drive:0,turn:0,fire:false}}`);
        if (faults.refuseTimeoutDraft) return { exitCode: 143, timedOut: true, cost: { source: "header", totalUsd: 0.1 } };
        return { exitCode: 0, cost: { source: "header", totalUsd: 0.1 } };
      }
    }
  });

  await runner.start();
  return { arena, post, create, runner, launches, faults };
}

it("keeps the selected Pi image and tools on independent seats after a Local pause and new approval", async ({ onTestFinished }) => {
  const { arena, post, runner } = await runnerFixture(onTestFinished);
  runner.sandbox.listModels = async () => [{ id: astra, clis: ["pi"] }];
  runner.sandbox.runDoctor = async () => ({ images: { pi: { present: true } }, piCatalog });
  await runner.refreshCapabilities();
  await runner.sendHeartbeat();
  const created = await post(`${portal}/experiments`, {
    executionTarget: "local", totalRounds: 1, concurrency: 1,
    competitors: ["bare-v1", "magic-astra-v1"].map(harnessProfile => ({
      model: astra, cli: "pi", reasoningEffort: "max", harnessProfile
    }))
  });
  expect(created.statusCode).toBe(201);
  const exp = created.json().experiment;
  const seen: string[] = [];
  const launch = runner.sandbox.runSandbox;
  runner.sandbox.runSandbox = async opts => {
    expect(opts.profileImageId).toBe(piCatalog.imageId);
    expect(opts.allowedModels).toEqual([astra]);
    expect(opts.prompt).not.toContain(opts.harnessProfile);
    seen.push(opts.harnessProfile);
    if (seen.length === 1) {
      await post(`${portal}/env/${exp.envId}/pause`, {});
      await runner.sendHeartbeat();
      return { exitCode: 143, interrupted: true, cost: { source: "header", totalUsd: 0.05 } };
    }
    const profileTools = opts.harnessProfile === "bare-v1" ? ["read"] : ["read", "ctx_reduce"];
    return { ...await launch(opts), profileTools };
  };
  const paused = await runner.pollOnce(exp.id);
  expect(paused.status).toBe("paused");
  const view = (await arena.inject(`/api/env/${exp.envId}/eval`)).json().experiment;
  await runner.refreshCapabilities();
  await runner.sendHeartbeat();
  expect((await post(`${portal}/env/${exp.envId}/resume`, { expectedUpdatedAt: view.updatedAt })).statusCode).toBe(200);
  const result = await runner.pollOnce(exp.id);
  expect(seen).toEqual(["bare-v1", "bare-v1", "magic-astra-v1"]);
  expect(result.rounds[0].tasks).toMatchObject([
    { status: "submitted", profileTools: ["read"] },
    { status: "submitted", profileTools: ["read", "ctx_reduce"] }
  ]);
});

it("reconciles a seat's direct submission before the receipt was journaled, independent of workstation time", async ({ onTestFinished }) => {
  const { arena, post, runner, launches } = await runnerFixture(onTestFinished);
  const exp = (await post(`${portal}/experiments`, {
    executionTarget: "local", totalRounds: 1, swapSeats: false, concurrency: 1,
    competitors: [1, 2].map(() => ({ model: "desk-model", cli: "pi" }))
  })).json().experiment;
  const first = exp.rounds[0].tasks[0];
  const run = runner.sandbox.runSandbox;
  let interrupted = false;
  runner.sandbox.runSandbox = async opts => {
    const result = await run(opts);
    if (!interrupted) {
      interrupted = true;
      const sub = await seatPost(opts.seatSocketPath, "/api/env/local/strategies", {
        gameVariant: exp.gameVariant, name: "spoofed", model: "spoofed", code: "function decide(){return {drive:1,turn:0,fire:false}}"
      });
      expect(sub.status).toBe(201);
      expect(JSON.parse(sub.body).receipt).toMatchObject({ name: first.strategyName, model: first.model, author: "AutoEval" });
      expect(sub.body).not.toContain(exp.envId);
      await post(`${portal}/env/${exp.envId}/pause`, {});
      return { ...result, exitCode: 143 };
    }
    return result;
  };
  const poll = runner.apiJson;
  let interruptedRead = false;
  runner.apiJson = async (url, options) => {
    if (interrupted && !interruptedRead && url.endsWith("/strategies") && !options) {
      interruptedRead = true;
      return { strategies: [] };
    }
    return poll(url, options);
  };
  expect((await runner.pollOnce(exp.id)).status).toBe("paused");
  const view = (await arena.inject(`/api/env/${exp.envId}/eval`)).json();
  expect(view.experiment.rounds[0].tasks[0].strategyId).toBeNull();
  await runner.refreshCapabilities();
  await runner.sendHeartbeat();
  const resume = await post(`${portal}/env/${exp.envId}/resume`, { expectedUpdatedAt: view.experiment.updatedAt });
  expect(resume.statusCode).toBe(200);
  const result = await runner.pollOnce(exp.id);
  expect(launches).toHaveLength(2);
  expect(result).toMatchObject({ status: "completed", totalCostUsd: 0.2 });
});

it("parks on lost Local receipts and parent reads; fresh approvals reconcile without extra launches or tournaments",
  async ({ onTestFinished }) => {
    const { arena, post, runner, launches, faults } = await runnerFixture(onTestFinished);
    const exp = (await post(`${portal}/experiments`, {
      executionTarget: "local", totalRounds: 2, swapSeats: false, concurrency: 1, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
      competitors: [1, 2].map(() => ({ model: "desk-model", cli: "pi" }))
    })).json().experiment;
    for (const fault of ["refuseTimeoutDraft", "dropSubmission", "loseTelemetry", "loseTournament", "loseParent"] as const) {
      faults[fault] = true;
      const parked = await runner.pollOnce(exp.id);
      faults[fault] = false;
      const view = (await arena.inject(`/api/env/${exp.envId}/eval`)).json();
      const beforeTournament = fault !== "loseTournament" && fault !== "loseParent";
      expect(parked.status).toBe("paused");
      expect(view.experiment).toMatchObject({ status: "paused", totalCostUsd: beforeTournament ? 0.1 : 0.2 });
      expect(view.tournaments.filter(t => t.evalRole === "feedback")).toHaveLength(beforeTournament ? 0 : 1);
      expect(view.strategies.filter(s => !s.isBuiltin)).toHaveLength(fault === "refuseTimeoutDraft" ? 0 : beforeTournament ? 1 : 2);
      await runner.refreshCapabilities();
      await runner.sendHeartbeat();
      const resume = await post(`${portal}/env/${exp.envId}/resume`, { expectedUpdatedAt: view.experiment.updatedAt });
      expect(resume.statusCode).toBe(200);
    }
    expect(await runner.pollOnce(exp.id)).toMatchObject({ status: "completed", totalCostUsd: 0.4 });
    expect(launches).toHaveLength(4);
    const view = (await arena.inject(`/api/env/${exp.envId}/eval`)).json();
    // Only round 1 has feedback; the last round hands over to the final evaluation.
    expect(view.tournaments.filter(t => t.evalRole === "feedback")).toHaveLength(1);
    const submitted = view.strategies.filter(s => !s.isBuiltin);
    expect(submitted).toHaveLength(4);
    expect(submitted.every(s => s.telemetry?.costUsd === 0.1)).toBe(true);
  });

it("a manual Local stop interrupts active work and checkpoints its spend without dispatching the next seat", async ({ onTestFinished }) => {
  let interrupted = false;
  const { runner, create, arena, launches } = await runnerFixture(onTestFinished, signal => {
    runner.stop();
    interrupted = signal.aborted;
  });
  const exp = (await create("local", "desk-model")).json().experiment;
  await runner.pollOnce(exp.id);
  expect(interrupted).toBe(true);
  expect(launches).toHaveLength(1);
  const view = (await arena.inject(`/api/env/${exp.envId}/eval`)).json();
  expect(view.experiment).toMatchObject({ status: "paused", totalCostUsd: 0.2 });
  expect(view.experiment.rounds[0].tasks[0]).toMatchObject({ status: "queued", retryPending: true });
});

it("only runs the locally approved ID, including parent retrieval, telemetry and its feedback tournament", async ({ onTestFinished }) => {
  const { arena, post, create, runner, launches } = await runnerFixture(onTestFinished);
  const waiting = (await create("local", "desk-model")).json().experiment;
  const selected = (await post(`${portal}/experiments`, {
    executionTarget: "local", totalRounds: 2, swapSeats: false, concurrency: 1, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
    competitors: [1, 2].map(() => ({ model: "desk-model", cli: "pi" }))
  })).json().experiment;
  expect(await runner.pollOnce()).toBeNull();
  expect(launches).toEqual([]);
  const result = await runner.pollOnce(selected.id);
  expect(result).toMatchObject({ id: selected.id, status: "completed", totalCostUsd: 0.4 });
  expect(launches).toEqual(["round:1", "round:1", "round:2", "round:2"]);
  const view = (await arena.inject(`/api/env/${selected.envId}/eval`)).json();
  // The server, not the Local Runner, runs the final evaluation.
  expect(view.experiment.status).toBe("evaluating");
  expect(view.tournaments.filter(t => t.evalRole === "feedback")).toHaveLength(1);
  const submitted = view.strategies.filter(s => !s.isBuiltin);
  expect(submitted).toHaveLength(4);
  expect(submitted.every(s => s.telemetry?.costUsd === 0.1)).toBe(true);
  expect((await arena.inject(`/api/env/${waiting.envId}/eval`)).json().experiment.status).toBe("queued");
  const url = `/api/eval/runner/strategies/${result.rounds[0].tasks[0].strategyId}/code`;
  for (const token of [cloud, local]) {
    const headers = { authorization: `Bearer ${token}`, "x-eval-claim": `${selected.id}:${result.claimGeneration}` };
    expect((await arena.inject({ url, headers })).statusCode).toBe(403);
    const late = await arena.inject({
      method: "POST", url: url.replace(/code$/, "telemetry"), headers, payload: { telemetry: { costUsd: 50 } }
    });
    expect(late.statusCode).toBe(403);
  }
});

it("a repeated catalog from a fast workstation cannot become fresh after a pause", async ({ onTestFinished }) => {
  const { arena, create, post } = await fixture();
  onTestFinished(() => arena.close());
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const ahead = Date.now() + 30_000;
    const beat = (catalogAt: number) => post("/api/eval/runner/heartbeat", {
      runnerId: "desk", catalogAt, models: ["m"], clis: ["pi"], modelClis: { m: ["pi"] }
    }, local);
    await beat(ahead);
    const exp = (await create("local", "m")).json().experiment;
    vi.setSystemTime(Date.now() + 1_000);
    const paused = (await post(`${portal}/env/${exp.envId}/pause`, {})).json().experiment;
    const resume = () => post(`${portal}/env/${exp.envId}/resume`, { expectedUpdatedAt: paused.updatedAt });
    vi.setSystemTime(Date.now() + 5_000);
    await beat(ahead);
    expect((await resume()).statusCode).toBe(409);
    await beat(ahead + 6_000);
    expect((await resume()).statusCode).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

it.for(["heartbeat", "console"])("rejects an expired Local lease before the recovery sweep: %s", async (source, { onTestFinished }) => {
  const { arena, heartbeat, create, post, claim } = await fixture();
  onTestFinished(() => arena.close());
  await heartbeat(local, "desk", "desk-model");
  const exp = (await create("local", "desk-model")).json().experiment;
  const first = (await claim(local, "desk", exp.id)).json().experiment;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + STALE_MS);
    if (source === "console") {
      const pause = await post(`${portal}/env/${exp.envId}/pause`, {});
      expect(pause.json().experiment.status).toBe("paused");
    }
    const late = await post("/api/eval/runner/heartbeat", {
      runnerId: "desk", activeEvalId: exp.id, claimGeneration: first.claimGeneration, busy: true
    }, local);
    expect(late.json().activeExperiment.status).toBe("paused");
    expect((await post(`/api/eval/runner/${exp.id}/state`, { experiment: first }, local)).json().experiment.status).toBe("paused");
  } finally {
    vi.useRealTimers();
  }
});

it("parks Local after disconnect, requires fresh approval on the same host and never falls back to Cloud",
  async ({ onTestFinished }) => {
    const { arena, heartbeat, create, post, claim } = await fixture();
    onTestFinished(() => arena.close());
    await heartbeat(local, "desk", "desk-model");
    const exp = (await create("local", "desk-model")).json().experiment;
    const first = (await claim(local, "desk", exp.id)).json().experiment;
    first.rounds[0].status = first.rounds[0].tasks[0].status = "coding";
    await post(`/api/eval/runner/${exp.id}/state`, { experiment: first }, local);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + STALE_MS);
      await post("/api/eval/runner/recover", {}, cloud);
      const view = (await arena.inject(`/api/env/${exp.envId}/eval`)).json();
      expect(view.experiment.status).toBe("paused");
      expect(view.experiment.rounds[0].tasks[0].retryPending).toBe(true);
      const resume = () => post(`${portal}/env/${exp.envId}/resume`, { expectedUpdatedAt: view.experiment.updatedAt });
      expect((await resume()).statusCode).toBe(409);
      await heartbeat(local, "desk", "desk-model");
      expect((await claim(local, "desk", exp.id)).json().experiment).toBeNull();
      expect((await resume()).statusCode).toBe(200);
      expect((await claim(cloud, "vm")).json().experiment).toBeNull();
      const next = (await claim(local, "desk", exp.id)).json().experiment;
      expect(next).toMatchObject({ executionTarget: "local", targetRunnerId: "desk", claimGeneration: 1 });
      expect((await post(`/api/eval/runner/${exp.id}/state`, { experiment: first }, local)).statusCode).toBe(409);
    } finally {
      vi.useRealTimers();
    }
  });
