import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_EVAL_AUTO_RESUMES } from "../src/server/db.js";
import { DEFAULT_ITERATE_PROMPT_VERSION } from "../src/builtins/prompts.js";
import { DEFAULT_EVAL_CLAIM_GRACE_MS } from "../src/shared/evaluation.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { Runner } from "../scripts/eval-runner.mjs";
import { createServer } from "../src/server/index.js";
import { TACTICAL_STARTER_TEMPLATE_CODE } from "../src/builtins/tacticalStrategies.js";

// Past the claim grace, and past the startup grace in which the server blames its own downtime.
const STALE_MS = 2 * DEFAULT_EVAL_CLAIM_GRACE_MS + 60_000;
const portalToken = "a".repeat(64);
const workerSecret = "test-worker-secret".padEnd(32, "-");
const trigger = { "x-eval-passcode": "fixture-trigger" };
const portal = `/api/console/${portalToken}`;
const worker = { authorization: `Bearer ${workerSecret}` };

async function createPortalServer(withWorker = true, dbPath = ":memory:") {
  vi.stubEnv("EVAL_CONSOLE_TOKEN", portalToken);
  vi.stubEnv("COMPUTE_WORKER_TOKEN", withWorker ? workerSecret : "");
  try {
    return await createServer(dbPath);
  } finally {
    vi.unstubAllEnvs();
  }
}

describe("Environment-First Isolation (public vs 64-hex private) & Auto Eval API", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
    vi.stubEnv("EVAL_TRIGGER_PASSCODE", trigger["x-eval-passcode"]);
    try {
      app = await createServer(":memory:");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it("rejects invalid budgets and matrices whose R2+ tournaments would exceed 48 entries", async () => {
    const create = (count: number, totalRounds: number, maxTotalCostUsd = 5) =>
      app.inject({
        headers: trigger,
        method: "POST",
        url: "/api/eval/experiments",
        payload: {
          totalRounds, maxTotalCostUsd,
          competitors: Array.from({ length: count }, (_, i) => ({ cli: "pi", model: `model-${i}` }))
        }
      });
    expect((await create(2, 1, 0)).statusCode).toBe(400);
    expect((await create(49, 1)).statusCode).toBe(400);
    const doubled = await create(25, 2);
    expect(doubled.statusCode).toBe(400);
    expect(doubled.json().error).toBe("At most 24 competitors are allowed. Rounds 2+ also seat every strategy from the previous round.");
    for (const [count, rounds] of [[48, 1], [24, 3]]) {
      const reply = await create(count, rounds);
      expect(reply.statusCode).toBe(201);
      const { experiment } = reply.json();
      expect(experiment.competitors).toHaveLength(count);
      expect(experiment.promptVersions.iterate).toBe(DEFAULT_ITERATE_PROMPT_VERSION);
      await app.inject({ headers: trigger, method: "POST", url: `/api/env/${experiment.envId}/eval/cancel` });
    }
  });

  it("rejects competitor keys that are not a plain folder name", async () => {
    const create = (key: string) => app.inject({
      headers: trigger,
      method: "POST",
      url: "/api/eval/experiments",
      payload: { competitors: [{ key, cli: "pi", model: "A" }, { key: "b", cli: "pi", model: "B" }] }
    });
    for (const key of [".", "..", "../x", "-x", "_x"]) expect((await create(key)).statusCode, key).toBe(400);
    const reply = await create("pi a/b");
    expect(reply.statusCode).toBe(201);
    expect(reply.json().experiment.competitors.map((c: { key: string }) => c.key)).toEqual(["pi_a_b", "b"]);
    await app.inject({ headers: trigger, method: "POST", url: `/api/env/${reply.json().experiment.envId}/eval/cancel` });
  });

  it("isolates strategies, prompts, matches, and tournaments across environments and enforces blindMode", async () => {
    // 1. Create a 64-hex blind private environment
    const envRes = await app.inject({
      method: "POST",
      url: "/api/env",
      payload: { label: "Fairness Test Env", blindMode: true }
    });
    expect(envRes.statusCode).toBe(201);
    const envId: string = envRes.json().environment.id;
    expect(envId).toMatch(/^[0-9a-f]{64}$/);
    expect(envRes.json().environment.blindMode).toBe(true);

    // 2. Env-scoped llms.txt points strictly to /api/env/<envId> AND uses non-interactive headless Auto Eval instructions
    const llmsRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/games/tactical-fog/llms.txt`
    });
    expect(llmsRes.statusCode).toBe(200);
    expect(llmsRes.body).toContain(`/api/env/${envId}`);
    expect(llmsRes.body).toContain("decideSquad");
    expect(llmsRes.body).toContain("Autonomous Headless Execution");
    expect(llmsRes.body).toContain("Submit Directly (No User Confirmation)");
    expect(llmsRes.body).not.toContain("**Confirm** `name`");

    // Private R2+ iterate guide also strips interactive confirmation
    const llmsIterRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/games/tactical-fog/llms-iterate.txt`
    });
    expect(llmsIterRes.statusCode).toBe(200);
    expect(llmsIterRes.body).toContain("Submit Linked Child Directly (No User Confirmation)");
    expect(llmsIterRes.body).not.toContain("confirm with user");

    // Public env llms.txt keeps interactive confirmation guidance
    const pubLlmsRes = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/llms.txt"
    });
    expect(pubLlmsRes.statusCode).toBe(200);
    expect(pubLlmsRes.body).toContain("**Confirm** `name`");
    expect(pubLlmsRes.body).not.toContain("Autonomous Headless Execution");

    // 3. Submit a custom tactical strategy inside the private env
    const specRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/games/tactical-fog/spec`
    });
    const promptVersion = specRes.json().activePromptVersion;

    const subRes = await app.inject({
      method: "POST",
      url: `/api/env/${envId}/strategies`,
      payload: {
        gameVariant: "tactical-fog",
        name: "Pi-Gemini4Neon-01",
        model: "gemini-4-neon",
        author: "AutoEval",
        agentHarness: "pi",
        promptVersion,
        description: "Private env test strategy",
        code: TACTICAL_STARTER_TEMPLATE_CODE
      }
    });
    expect(subRes.statusCode).toBe(201);
    const privStratId: string = subRes.json().strategy.id;

    // 4. BlindMode MUST strip custom strategy source code even if ?includeCode=1 is passed!
    const peekRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/strategies/${privStratId}?includeCode=1`
    });
    expect(peekRes.statusCode).toBe(200);
    expect(peekRes.json().strategy.code).toBe("");

    // 5. Public environment MUST NOT see private environment's strategy
    const pubList = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/strategies"
    });
    expect(pubList.statusCode).toBe(200);
    expect(pubList.json().strategies.some((s: { id: string }) => s.id === privStratId)).toBe(false);

    // 6. Env-scoped prompt publication must NOT alter public prompts
    const pubPromptsBefore = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/prompts"
    });
    const privPromptCreate = await app.inject({
      method: "POST",
      url: `/api/env/${envId}/prompts`,
      payload: {
        gameVariant: "tactical-fog",
        kind: "initial",
        title: "Custom Private Env Prompt",
        changelog: "Env isolation test",
        content: "Private env prompt content with enough length to pass validation check easily."
      }
    });
    expect(privPromptCreate.statusCode).toBe(201);
    const pubPromptsAfter = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/prompts"
    });
    expect(pubPromptsAfter.json().activeInitialVersion).toBe(pubPromptsBefore.json().activeInitialVersion);
  });

  it("creates, claims, updates, and cancels an Automated Eval Experiment with a fresh 64-hex env", async () => {
    const createRes = await app.inject({
      headers: trigger,
      method: "POST",
      url: "/api/eval/experiments",
      payload: {
        name: "Pi vs Codex Top Models",
        gameVariant: "tactical-fog",
        totalRounds: 2,
        feedbackGamesPerStrategy: 40,
        concurrency: 2,
        timeoutSec: 600,
        maxTotalCostUsd: 15,
        competitors: [
          { key: "pi-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
          { key: "codex-astra", cli: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" },
          { key: "agy-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" }
        ]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const { experiment, urls } = createRes.json();
    expect(experiment.envId).toMatch(/^[0-9a-f]{64}$/);
    // 240 final games over 2 × 5 opponents of 3 competitors × 2 rounds: 24 fresh seeds per pair.
    expect(experiment).toMatchObject({ feedbackGamesPerStrategy: 40, finalGamesPerStrategy: 240, finalSeedsPerPair: 24 });
    expect(experiment.seedCount).toBeUndefined();
    expect(experiment.rounds.length).toBe(2);
    expect(experiment.rounds[0].tasks.length).toBe(3);
    expect(experiment.competitors.some((c: { cli: string }) => c.cli === "antigravity")).toBe(true);
    expect(urls.evalDashboard).toContain(`/env/${experiment.envId}/eval`);

    // Host runner claims the queued experiment
    const claimRes = await app.inject({
      headers: worker,
      method: "POST",
      url: "/api/eval/runner/claim",
      payload: { runnerId: "test-runner" }
    });
    expect(claimRes.statusCode).toBe(200);
    expect(claimRes.json().experiment.id).toBe(experiment.id);
    expect(claimRes.json().experiment.status).toBe("running");

    // Fetch live progress via 64-hex capability URL
    const viewRes = await app.inject({
      method: "GET",
      url: `/api/env/${experiment.envId}/eval`
    });
    expect(viewRes.statusCode).toBe(200);
    expect(viewRes.json().experiment.status).toBe("running");

    // Cancel experiment
    const cancelRes = await app.inject({
      headers: trigger,
      method: "POST",
      url: `/api/env/${experiment.envId}/eval/cancel`
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().experiment.status).toBe("cancelled");
  });

  it("lets only the operator park a queued experiment and resume it once at lower concurrency", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const { experiment } = (await arena.inject({
      method: "POST", url: `${portal}/experiments`,
      payload: { concurrency: 4, competitors: ["A", "B"].map(model => ({ cli: "pi", model })) }
    })).json();
    const path = `${portal}/env/${experiment.envId}`;
    const pause = () => arena.inject({ method: "POST", url: `${path}/pause` });
    const claim = async () => (await arena.inject({
      method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "fixture" }
    })).json().experiment;
    const denied = await arena.inject({
      method: "POST", url: `/api/console/invalid/env/${experiment.envId}/pause`, headers: worker
    });
    expect(denied.statusCode).toBe(404);
    const paused = (await pause()).json().experiment;
    expect(paused).toMatchObject({ status: "paused", runnerId: null });
    expect((await pause()).json().experiment.updatedAt).toBe(paused.updatedAt);
    expect(await claim()).toBeNull();
    const resume = (concurrency: number, expectedUpdatedAt = paused.updatedAt) => arena.inject({
      method: "POST", url: `${path}/resume`, payload: { expectedUpdatedAt, concurrency }
    });
    expect((await resume(1, "stale")).statusCode).toBe(409);
    expect((await resume(5)).statusCode).toBe(400);
    expect((await resume(1)).json().experiment.status).toBe("queued");
    expect((await resume(2)).statusCode).toBe(409);
    const running = await claim();
    expect(running).toMatchObject({
      id: experiment.id, status: "running", concurrency: 1, maxTotalCostUsd: experiment.maxTotalCostUsd,
      competitors: experiment.competitors, promptVersions: experiment.promptVersions
    });
    const unrequested = await arena.inject({
      method: "POST", url: `/api/eval/runner/${running.id}/state`, headers: worker,
      payload: { experiment: { ...running, status: "pausing" } }
    });
    expect(unrequested.statusCode).toBe(409);
  });

  it("interrupts live sandboxes, checkpoints bills and resumes only unfinished seats after a restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "arena-pause-"));
    const dbPath = join(root, "arena.db");
    let arena = await createPortalServer(true, dbPath);
    const signals: AbortSignal[] = [];
    const allocations: Array<[string, number]> = [];
    const updates: Array<[string, number]> = [];
    const launches: string[] = [];
    const ready = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    const updating = Promise.withResolvers<void>();
    const cpuFailure = Promise.withResolvers<void>();
    let resumed = false;
    const makeRunner = () => new Runner({
      workspaceRoot: root, runnerId: "fixture", serverUrl: "http://localhost", token: workerSecret,
      dispatchSeed: () => 0,
      sleep: () => new Promise(resolve => setTimeout(resolve, 30)),
      fetch: async (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => {
        const result = await arena.inject({
          url: new URL(url).pathname, method: init.method, headers: init.headers, payload: init.body
        });
        return new Response(result.body, { status: result.statusCode });
      },
      sandbox: {
        SUPPORTED_CLIS: ["pi"],
        listModels: async () => ["A", "B", "C"].map(id => ({ id, clis: ["pi"] })),
        runDoctor: async () => ({ images: { pi: { present: true } } }),
        async runSandbox({ model, signal, workspace, onInferenceCost, cpus, onCpuControl }) {
          allocations.push([model, cpus]);
          const file = join(workspace, "strategy.js");
          const code = `// ${model}\nfunction decide(){return {drive:0,turn:0,fire:false}}`;
          launches.push(model);
          if (!resumed && model !== "A") {
            writeFileSync(file, `// incomplete\n${code}`);
            signals.push(signal);
            const remove = onCpuControl?.(async value => {
              if (value === 0.75 && model === "C") {
                updating.resolve();
                return cpuFailure.promise;
              }
              updates.push([model, value]);
            });
            if (signals.length === 2) ready.resolve();
            await drained.promise;
            remove?.();
            onInferenceCost(0.1);
            return { exitCode: 143, cost: { source: "header", totalUsd: 0.1 }, usage: { inputTokens: 12 } };
          }
          if (resumed && !readFileSync(file, "utf8").includes("incomplete")) throw new Error("Lost workspace");
          writeFileSync(file, code);
          return { exitCode: 0, cost: { source: "header", totalUsd: 0.2 }, usage: { inputTokens: 8 } };
        }
      }
    });
    try {
      const runner = makeRunner();
      await runner.start();
      const { experiment } = (await arena.inject({
        method: "POST", url: `${portal}/experiments`,
        payload: { totalRounds: 1, swapSeats: false, concurrency: 2, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
          competitors: ["A", "B", "C"].map(model => ({ cli: "pi", model })) }
      })).json();
      const path = `${portal}/env/${experiment.envId}`;
      const view = () => arena.inject(`/api/env/${experiment.envId}/eval`).then(r => r.json());
      const run = runner.pollOnce();
      await Promise.race([ready.promise, run]);
      const change = (sandboxCpus: number, expectedRevision = 0) => arena.inject({
        method: "POST", url: `${path}/cpu`, payload: { sandboxCpus, expectedRevision }
      });
      const invalid = await change(0);
      await change(0.75);
      const updatingBeat = runner.sendHeartbeat();
      await updating.promise;
      const whileUpdating = await view();
      cpuFailure.reject(new Error("Docker unavailable"));
      await updatingBeat;
      const failedUpdate = await view();
      const desired = await change(0.5, 1);
      const stale = await change(1.5);
      await runner.sendHeartbeat();
      const live = await view();
      const requested = (await arena.inject({ method: "POST", url: `${path}/pause` })).json().experiment;
      await runner.sendHeartbeat();
      const stopping = signals.map(signal => signal.aborted);
      drained.resolve();
      await run;
      expect(invalid.statusCode).toBe(400);
      expect(stale.statusCode).toBe(409);
      expect(desired.json().experiment.cpuStatus).toBe("pending");
      expect(whileUpdating.experiment.cpuStatus).toBe("pending");
      expect(failedUpdate.experiment.cpuStatus).toBe("failed");
      expect(updates.sort()).toEqual([["B", 0.5], ["B", 0.75], ["C", 0.5]]);
      expect(live.experiment).toMatchObject({ status: "running", sandboxCpus: 0.5, cpuStatus: "applied" });
      expect(requested?.status).toBe("pausing");
      expect(stopping).toEqual([true, true]);
      const { experiment: paused, tournaments, strategies } = await view();
      expect(paused).toMatchObject({ status: "paused", totalCostUsd: 0.4 });
      expect(paused.rounds[0].tasks.map(t => t.status)).toEqual(["submitted", "queued", "queued"]);
      expect(strategies.filter(s => !s.isBuiltin)).toHaveLength(1);
      expect(tournaments).toHaveLength(0);
      await arena.close();
      arena = await createPortalServer(true, dbPath);
      const next = makeRunner();
      await next.start();
      expect(await next.pollOnce()).toBeNull();
      resumed = true;
      const response = await arena.inject({
        method: "POST", url: `${path}/resume`, payload: { expectedUpdatedAt: paused.updatedAt, concurrency: 1 }
      });
      expect(response.statusCode).toBe(200);
      await next.pollOnce();
      const finished = await view();
      // The Runner's last report hands the experiment to the server's final evaluation.
      expect(finished.experiment).toMatchObject({ id: experiment.id, concurrency: 1, status: "evaluating", totalCostUsd: 0.8 });
      expect(launches.sort()).toEqual(["A", "B", "B", "C", "C"]);
      expect(allocations.map(([, cpu]) => cpu)).toEqual([1, 1, 1, 0.5, 0.5]);
      const [a, b, c] = finished.experiment.rounds[0].tasks;
      expect(a.strategyId).toBe(paused.rounds[0].tasks[0].strategyId);
      for (const task of [b, c]) expect(task).toMatchObject({ attempts: 2, inputTokens: 20, costUsd: 0.3 });
      // The only round is the last: no feedback tournament.
      expect(finished.tournaments.filter(t => t.evalRole === "feedback")).toHaveLength(0);
    } finally {
      drained.resolve();
      await arena.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resumes only unstarted work across a budget pause, lost claim and lost tournament response", async () => {
    const arena = await createPortalServer(true);
    const workspaceRoot = mkdtempSync(join(tmpdir(), "arena-rounds-"));
    const dropped = new Set<string>();
    const launches: string[] = [];
    const runner = new Runner({
      workspaceRoot, runnerId: "local-fixture", serverUrl: "http://localhost", token: workerSecret,
      dispatchSeed: () => 0,
      sleep: () => new Promise(resolve => setTimeout(resolve, 50)),
      fetch: async (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => {
        const { pathname: endpoint, search } = new URL(url);
        const result = await arena.inject({ url: endpoint + search, method: init.method, headers: init.headers, payload: init.body });
        if (init.method === "POST" && /\/(claim|tournaments)$/.test(endpoint) && !dropped.has(endpoint)) {
          dropped.add(endpoint);
          throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
        }
        return new Response(result.body, { status: result.statusCode });
      },
      sandbox: {
        SUPPORTED_CLIS: ["pi"],
        listModels: async () => ["A", "B"].map(id => ({ id, clis: ["pi"] })),
        runDoctor: async () => ({ images: { pi: { present: true } } }),
        async runSandbox({ workspace, model, tags, onInferenceCost }) {
          launches.push(`${tags[2]} ${model}`);
          const path = join(workspace, "strategy.js");
          if (tags.includes("round:2") && !readFileSync(path, "utf8").includes(`round:1 ${model}`)) {
            throw new Error("Missing canonical parent");
          }
          onInferenceCost(0.40);
          writeFileSync(path, `// ${tags[2]} ${model}\nfunction decide() {return {drive:0,turn:0,fire:false}}`);
          return { exitCode: 0, cost: { source: "header", totalUsd: 0.40 } };
        }
      }
    });
    try {
      await runner.start();
      const { experiment } = (await arena.inject({
        method: "POST", url: `${portal}/experiments`,
        payload: {
          totalRounds: 2, swapSeats: false, concurrency: 1, maxTotalCostUsd: 1, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
          competitors: [{ cli: "pi", model: "A" }, { cli: "pi", model: "B" }]
        }
      })).json();
      const paused = await runner.pollOnce();
      expect(paused).toMatchObject({ status: "awaiting_budget", currentRound: 2, totalCostUsd: 1.2 });
      expect(paused.rounds[1].tasks.map(t => t.status), paused.rounds[1].tasks[0].error).toEqual(["submitted", "queued"]);
      // Round 1's pair waits in the background for a worker while round 2 is parked.
      const during = (await arena.inject(`/api/env/${experiment.envId}/eval`)).json();
      expect(during.experiment.finalEvaluation).toMatchObject({ status: "running", stages: [{ round: 1, pairs: 1, status: "running" }] });
      const stage1 = during.experiment.finalEvaluation.stages[0].tournamentId;
      expect(during.tournaments.find((t: { id: string }) => t.id === stage1))
        .toMatchObject({ evalRole: "final", background: true, pairCount: 1, totalMatches: 4, completedMatches: 0 });
      expect(await runner.pollOnce()).toBeNull();
      const remove = await arena.inject({
        method: "DELETE", url: `/api/env/${experiment.envId}/strategies/${paused.rounds[1].tasks[0].strategyId}`,
        headers: { "x-eval-console-token": portalToken }
      });
      expect(remove.json().error).toContain("active experiment");
      // A guide activated during the pause must not reach the rest of the round.
      const pinned = experiment.promptVersions;
      expect(pinned).toEqual({
        initial: (await arena.inject(`/api/env/${experiment.envId}/games/classic/spec`)).json().activePromptVersion,
        iterate: paused.rounds[1].tasks[0].promptVersion
      });
      const newer = (await arena.inject({
        method: "POST", url: `/api/env/${experiment.envId}/prompts`,
        payload: { gameVariant: "classic", kind: "iterate", title: "Newer", content: "x".repeat(60), activate: true }
      })).json().prompt.version;
      expect(newer).not.toBe(pinned.iterate);
      const resume = (amount: number) => arena.inject({
        method: "POST", url: `${portal}/env/${experiment.envId}/resume`,
        payload: { additionalUsd: amount, expectedBudgetUsd: 1 }
      });
      expect((await resume(0.2)).statusCode).toBe(400);
      expect((await resume(501)).statusCode).toBe(400);
      expect((await resume(1)).json().experiment).toMatchObject({ maxTotalCostUsd: 2, status: "queued" });
      expect((await resume(1)).statusCode).toBe(409);
      await runner.pollOnce();
      const view = (await arena.inject(`/api/env/${experiment.envId}/eval`)).json();
      expect(launches).toEqual(["round:1 A", "round:1 B", "round:2 A", "round:2 B"]);
      expect(dropped.size).toBe(2);
      expect(view.experiment).toMatchObject({ status: "evaluating", totalCostUsd: 1.6 });
      // 10 games per strategy against one rival: 5 seeds, one seat each. The last round has no feedback.
      expect(view.tournaments.filter(t => t.evalRole === "feedback").map(t => t.completedMatches)).toEqual([5]);
      const [initial, child] = view.experiment.rounds;
      expect(child.tasks[0].parentStrategyId).toBe(initial.tasks[0].strategyId);
      expect(child).toMatchObject({ status: "completed", tournamentId: null });
      // The last stage plays the five pairs round 2 added; round 1's stage is ordinary work now.
      expect(view.experiment.finalEvaluation.stages.map((s: { round: number; pairs: number }) => [s.round, s.pairs])).toEqual([[1, 1], [2, 5]]);
      expect(view.tournaments.find((t: { id: string }) => t.id === stage1)).toMatchObject({ background: false });
      expect(view.tournaments.some((t: object) => "matchIds" in t)).toBe(false);
      const versionOf = (id: string) => view.strategies.find((s: { id: string }) => s.id === id).promptVersion;
      expect(child.tasks.map((t: { strategyId: string }) => versionOf(t.strategyId))).toEqual([pinned.iterate, pinned.iterate]);
      expect(view.experiment.promptVersions).toEqual(pinned);
    } finally {
      await arena.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("requires a fresh catalog for every outage, applies concurrency and fences the previous claim", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const post = (url: string, payload: object) => arena.inject({ method: "POST", url, headers: worker, payload });
    const owner = { runnerId: "fixture" };
    const catalog = { ...owner, models: ["A", "B"], clis: ["pi"], modelClis: { A: ["pi"], B: ["pi"] } };
    await post("/api/eval/runner/heartbeat", { ...catalog, catalogAt: Date.now() - 1000 });
    const { experiment } = (await post(`${portal}/experiments`, {
      concurrency: 4, competitors: catalog.models.map(model => ({ model, cli: "pi" }))
    })).json();
    const path = `${portal}/env/${experiment.envId}`;
    const claim = async () => (await post("/api/eval/runner/claim", owner)).json().experiment;
    let current = await claim();
    for (const status of ["awaiting_provider", "paused"]) {
      if (status === "paused") await post(`${path}/pause`, {});
      const report = () => post(`/api/eval/runner/${experiment.id}/state`, {
        experiment: { ...current, status, unavailableModels: ["B"] }
      });
      const paused = (await report()).json().experiment;
      const resume = () => post(`${path}/resume`, { expectedUpdatedAt: paused.updatedAt, concurrency: 1 });
      await post("/api/eval/runner/heartbeat", { ...catalog, catalogAt: Date.parse(paused.updatedAt) - 1 });
      expect((await resume()).statusCode).toBe(409);
      await post("/api/eval/runner/heartbeat", { ...catalog, catalogAt: Date.now() });
      expect((await resume()).json().experiment.concurrency).toBe(1);
      const next = await claim();
      expect((await report()).statusCode).toBe(409);
      current = next;
    }
  });

  it("parks only the pair that stays out of the catalog, keeps the pause through reconnect and resumes only its seat", async () => {
    const arena = await createPortalServer();
    const workspaceRoot = mkdtempSync(join(tmpdir(), "arena-provider-"));
    const launches: string[] = [];
    let online = true;
    // Simulated time: the Runner's waits move it, so a two-minute outage passes at once.
    let skew = 0;
    const runner = new Runner({
      workspaceRoot, runnerId: "fixture", serverUrl: "http://localhost", token: workerSecret,
      dispatchSeed: () => 0,
      now: () => Date.now() + skew,
      sleep: (ms: number) => {
        skew += ms;
        return new Promise(resolve => setTimeout(resolve, 5));
      },
      fetch: async (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => {
        const result = await arena.inject({
          url: new URL(url).pathname, method: init.method, headers: init.headers, payload: init.body
        });
        return new Response(result.body, { status: result.statusCode });
      },
      sandbox: {
        SUPPORTED_CLIS: ["pi"],
        listModels: async () => (online ? ["A", "B"] : ["A"]).map(id => ({ id, clis: ["pi"] })),
        runDoctor: async () => ({ images: { pi: { present: true } } }),
        async runSandbox({ workspace, model, signal }) {
          launches.push(model);
          if (model === "A") {
            // B leaves the catalog while A works; A itself is never interrupted.
            online = false;
            await runner.refreshModels();
            expect(signal.aborted).toBe(false);
          }
          writeFileSync(join(workspace, "strategy.js"), `// ${model}\nfunction decide(){return {drive:0,turn:0,fire:false}}`);
          return { exitCode: 0, cost: { source: "header", totalUsd: 0.2 } };
        }
      }
    });
    try {
      await runner.start();
      const { experiment } = (await arena.inject({
        method: "POST", url: `${portal}/experiments`,
        payload: { totalRounds: 1, concurrency: 1, maxTotalCostUsd: 1, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
          competitors: [{ cli: "pi", model: "A" }, { cli: "pi", model: "B" }] }
      })).json();
      await runner.pollOnce();
      expect(skew).toBeGreaterThanOrEqual(120_000);
      const view = () => arena.inject(`/api/env/${experiment.envId}/eval`).then(r => r.json());
      const { experiment: paused, tournaments } = await view();
      expect(paused).toMatchObject({ status: "awaiting_provider", unavailableModels: ["B"], totalCostUsd: 0.2 });
      expect(paused.rounds[0].tasks.map((t: { status: string }) => t.status)).toEqual(["submitted", "queued"]);
      expect(tournaments).toHaveLength(0);
      const resume = (expectedUpdatedAt: string) => arena.inject({
        method: "POST", url: `${portal}/env/${experiment.envId}/resume`, payload: { expectedUpdatedAt }
      });
      expect((await resume(paused.updatedAt)).statusCode).toBe(409);
      online = true;
      await runner.refreshModels();
      await runner.sendHeartbeat();
      expect(await runner.pollOnce()).toBeNull();
      expect((await resume("stale")).statusCode).toBe(409);
      expect((await resume(paused.updatedAt)).json().experiment).toMatchObject({ status: "queued", maxTotalCostUsd: 1 });
      expect((await resume(paused.updatedAt)).statusCode).toBe(409);
      await runner.pollOnce();
      const finished = await view();
      expect(launches).toEqual(["A", "B"]);
      expect(finished.experiment).toMatchObject({ status: "evaluating", totalCostUsd: 0.4 });
      expect(finished.experiment.rounds[0].tasks[0].strategyId).toBe(paused.rounds[0].tasks[0].strategyId);
      expect(finished.tournaments.filter(t => t.evalRole === "feedback")).toHaveLength(0);
    } finally {
      await arena.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("replays a lost claim response and preserves cancellation even when final usage arrives late", async () => {
    const { experiment } = (await app.inject({
      headers: trigger,
      method: "POST", url: "/api/eval/experiments",
      payload: { competitors: [{ cli: "pi", model: "A" }, { cli: "pi", model: "B" }] }
    })).json();
    const claim = () => app.inject({
      method: "POST", url: "/api/eval/runner/claim",
      headers: { ...worker, "idempotency-key": "claim-1" }, payload: { runnerId: "runner-a" }
    });
    const running = (await claim()).json().experiment;
    expect((await claim()).json().experiment?.id).toBe(experiment.id);
    const recovery = await app.inject({
      headers: worker,
      method: "POST", url: "/api/eval/runner/recover", payload: { runnerId: "runner-b" }
    });
    expect(recovery.json().recovered).toBe(0);
    await app.inject({ headers: trigger, method: "POST", url: `/api/env/${experiment.envId}/eval/cancel` });
    const attempt = {
      attempt: 1, startedAt: running.createdAt, endedAt: new Date().toISOString(), reason: "interrupted",
      activeSec: 1, costUsd: 0.5, exitCode: 143, cliVersion: "1.10.0"
    };
    Object.assign(running.rounds[0].tasks[0], { costUsd: 0.5, cliVersion: attempt.cliVersion, attemptLog: [attempt] });
    const report = await app.inject({
      headers: worker,
      method: "POST", url: `/api/eval/runner/${experiment.id}/state`,
      payload: { experiment: { ...running, status: "failed", totalCostUsd: 0.5 } }
    });
    expect(report.json().experiment).toMatchObject({
      status: "cancelled", totalCostUsd: 0.5, errorMessage: "Cancelled by user."
    });
    expect(report.json().experiment.rounds[0].tasks[0].cliVersion).toBe(attempt.cliVersion);
  });

  it("keeps a paused experiment out of the queue until the operator explicitly ends or funds it", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const { experiment } = (await arena.inject({
      method: "POST", url: `${portal}/experiments`,
      payload: { maxTotalCostUsd: 1, competitors: [{ cli: "pi", model: "A" }, { cli: "pi", model: "B" }] }
    })).json();
    const claim = () => arena.inject({
      method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "budget-test" }
    });
    const state = (await claim()).json().experiment;
    state.status = state.rounds[0].status = "awaiting_budget";
    state.totalCostUsd = 1.1;
    await arena.inject({
      method: "POST", url: `/api/eval/runner/${state.id}/state`, headers: worker, payload: { experiment: state }
    });
    expect((await claim()).json().experiment).toBeNull();
    const path = `${portal}/env/${experiment.envId}`;
    const ended = (await arena.inject({ method: "POST", url: `${path}/cancel` })).json().experiment;
    expect(ended).toMatchObject({ status: "cancelled", totalCostUsd: 1.1 });
    expect(ended.rounds[0].tasks.every(t => t.status === "cancelled")).toBe(true);
    const staleClick = await arena.inject({
      method: "POST", url: `${path}/resume`, payload: { additionalUsd: 1, expectedBudgetUsd: 1 }
    });
    expect(staleClick.statusCode).toBe(409);
  });

  it("keeps the subtotal incomplete until both in-flight tasks settle after a cancel", async () => {
    const status = "cancelled";
    await app.inject({
      headers: trigger,
      method: "POST", url: "/api/eval/experiments",
      payload: { competitors: ["A", "B", "C"].map(model => ({ cli: "pi", model })) }
    });
    const { experiment } = (await app.inject({
      headers: worker,
      method: "POST", url: "/api/eval/runner/claim", payload: { runnerId: "parallel" }
    })).json();
    const report = async () => (await app.inject({
      headers: worker,
      method: "POST", url: `/api/eval/runner/${experiment.id}/state`, payload: { experiment }
    })).json().experiment;
    const [first, second] = experiment.rounds[0].tasks;
    // The last acknowledged snapshot precedes the local process start timestamps.
    first.status = second.status = "coding";
    await report();
    await app.inject({ headers: trigger, method: "POST", url: `/api/env/${experiment.envId}/eval/cancel` });
    experiment.totalCostUsd = first.costUsd = 0.37;
    expect(await report()).toMatchObject({ status, costIncomplete: true, totalCostUsd: 0.37 });
    second.costUsd = 0;
    expect(await report()).toMatchObject({ status, costIncomplete: false, totalCostUsd: 0.37 });
  });

  it("keeps the lease while a runner is stopping and still signals the pause", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const post = (url: string, payload: object) => arena.inject({ method: "POST", url, headers: worker, payload });
    await post(`${portal}/experiments`, { competitors: ["A", "B"].map(model => ({ cli: "pi", model })) });
    const owner = { runnerId: "fixture" };
    const { experiment } = (await post("/api/eval/runner/claim", owner)).json();
    await post(`${portal}/env/${experiment.envId}/pause`, {});
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(Date.now() + 50_000);
        const beat = await post("/api/eval/runner/heartbeat", { ...owner, busy: true, activeEvalId: experiment.id });
        expect(beat.json().activeExperiment.status).toBe("pausing");
        expect((await post("/api/eval/runner/recover", owner)).json().recovered).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the manual pause on lease expiry and rejects stale writes after the same runner reclaims", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const { experiment } = (await arena.inject({
      method: "POST", url: `${portal}/experiments`,
      payload: { competitors: ["A", "B"].map(model => ({ cli: "pi", model })) }
    })).json();
    const path = `${portal}/env/${experiment.envId}`;
    const post = (url: string, payload: object) => arena.inject({ method: "POST", url, headers: worker, payload });
    const owner = { runnerId: "same-host" };
    const claim = async () => (await post("/api/eval/runner/claim", owner)).json().experiment;
    const state = await claim();
    state.rounds[0].status = state.rounds[0].tasks[0].status = "coding";
    const report = () => post(`/api/eval/runner/${state.id}/state`, { experiment: state });
    await report();
    const { experiment: stopping } = (await post(`${path}/pause`, {})).json();
    expect((await report()).json().experiment.status).toBe("pausing");
    expect((await post(`${path}/resume`, { expectedUpdatedAt: stopping.updatedAt })).statusCode).toBe(409);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + STALE_MS);
      await post("/api/eval/runner/recover", owner);
      expect(await claim()).toBeNull();
      const paused = (await arena.inject(`/api/env/${state.envId}/eval`)).json().experiment;
      expect(paused.status).toBe("paused");
      expect(paused.rounds[0].tasks[0]).toMatchObject({ status: "queued", retryPending: true, costIncomplete: true });
      expect((await post(`${path}/resume`, { expectedUpdatedAt: paused.updatedAt })).statusCode).toBe(200);
      expect((await claim()).id).toBe(state.id);
      expect((await report()).statusCode).toBe(409);
      expect((await post(`${path}/pause`, {})).json().experiment.status).toBe("pausing");
      expect((await post(`${path}/cancel`, {})).json().experiment.status).toBe("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never auto-resumes if the runner restarts while draining a provider outage", async () => {
    await app.inject({
      headers: trigger,
      method: "POST", url: "/api/eval/experiments",
      payload: { competitors: [{ cli: "pi", model: "A" }, { cli: "pi", model: "B" }] }
    });
    const claim = () => app.inject({ headers: worker, method: "POST", url: "/api/eval/runner/claim", payload: { runnerId: "test" } });
    const { experiment } = (await claim()).json();
    experiment.rounds[0].status = "coding";
    experiment.rounds[0].tasks[0].status = "coding";
    experiment.unavailableModels = ["A"];
    await app.inject({ headers: worker, method: "POST", url: `/api/eval/runner/${experiment.id}/state`, payload: { experiment } });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + STALE_MS);
      await app.inject({ headers: worker, method: "POST", url: "/api/eval/runner/recover", payload: { runnerId: "other" } });
      expect((await claim()).json().experiment).toBeNull();
      const view = (await app.inject(`/api/env/${experiment.envId}/eval`)).json().experiment;
      expect(view.status).toBe("awaiting_provider");
      expect(view.rounds[0].tasks[0]).toMatchObject({ status: "queued", retryPending: true, costIncomplete: true });
      const ended = await app.inject({ headers: trigger, method: "POST", url: `/api/env/${experiment.envId}/eval/cancel` });
      expect(ended.json().experiment.status).toBe("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a replacement claim starts with the pending CPU target already in effect", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const post = (url: string, payload: object) => arena.inject({ method: "POST", url, headers: worker, payload });
    await post(`${portal}/experiments`, { competitors: ["A", "B"].map(model => ({ cli: "pi", model })) });
    const claim = async () => (await post("/api/eval/runner/claim", { runnerId: "same" })).json().experiment;
    const first = await claim();
    const edit = await post(`${portal}/env/${first.envId}/cpu`, { sandboxCpus: 0.5, expectedRevision: 0 });
    expect(edit.json().experiment.cpuStatus).toBe("pending");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + STALE_MS);
      await post("/api/eval/runner/recover", {});
      expect(await claim()).toMatchObject({ id: first.id, cpuRevision: 1, sandboxCpus: 0.5, cpuStatus: "applied" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("requeues an interrupted experiment so its tasks resume, then parks it for an operator once the resumes run out", async () => {
    await app.inject({
      headers: trigger,
      method: "POST", url: "/api/eval/experiments",
      payload: { competitors: [{ cli: "pi", model: "A" }, { cli: "pi", model: "B" }] }
    });
    const claim = async (runnerId: string) => (await app.inject({
      headers: worker,
      method: "POST", url: "/api/eval/runner/claim", payload: { runnerId }
    })).json().experiment;
    // The owner stopped heartbeating; any runner's sweep finds the expired lease.
    const sweep = async () => {
      vi.setSystemTime(Date.now() + STALE_MS);
      return app.inject({ headers: worker, method: "POST", url: "/api/eval/runner/recover", payload: { runnerId: "other" } });
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => vi.useRealTimers());

    let experiment = await claim("restarting");
    for (let resumes = 1; resumes <= MAX_EVAL_AUTO_RESUMES; resumes++) {
      const [first, second] = experiment.rounds[0].tasks;
      experiment.rounds[0].status = "coding";
      first.status = "submitted";
      first.strategyId = "s-1";
      first.costUsd = 0.2;
      second.status = "coding";
      second.attempts = resumes;
      second.costUsd = resumes > 1 ? 0.1 : null;
      await app.inject({ headers: worker, method: "POST", url: `/api/eval/runner/${experiment.id}/state`, payload: { experiment } });
      // A live owner keeps its lease: only the expired one is requeued.
      expect((await app.inject({ headers: worker, method: "POST", url: "/api/eval/runner/recover", payload: { runnerId: "other" } })).json().recovered).toBe(0);
      expect((await sweep()).json().recovered).toBe(1);
      const view = (await app.inject(`/api/env/${experiment.envId}/eval`)).json().experiment;
      expect(view).toMatchObject({ status: "queued", runnerId: null, autoResumes: resumes, costIncomplete: true, errorMessage: null });
      expect(view.rounds[0].status).toBe("pending");
      expect(view.rounds[0].tasks[0]).toMatchObject({ status: "submitted", strategyId: "s-1", costUsd: 0.2 });
      expect(view.rounds[0].tasks[1]).toMatchObject({ status: "queued", retryPending: true, costPending: true, costIncomplete: true });
      experiment = await claim("restarting");
      expect(experiment).toMatchObject({ id: view.id, status: "running", runnerId: "restarting" });
    }
    experiment.rounds[0].status = experiment.rounds[0].tasks[1].status = "coding";
    await app.inject({ headers: worker, method: "POST", url: `/api/eval/runner/${experiment.id}/state`, payload: { experiment } });
    await sweep();
    const final = (await app.inject(`/api/env/${experiment.envId}/eval`)).json().experiment;
    expect(final).toMatchObject({ status: "paused", autoResumes: MAX_EVAL_AUTO_RESUMES });
    expect(final.errorMessage).toContain(`after ${MAX_EVAL_AUTO_RESUMES} automatic resumes`);
    expect(final.rounds[0].status).toBe("paused");
    expect(final.rounds[0].tasks[1]).toMatchObject({ status: "queued", retryPending: true, costPending: true });
    expect(await claim("restarting")).toBeNull();
  });

  it("keeps a capped experiment paused against a late report until an operator resumes it", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const post = (url: string, payload: object) => arena.inject({ method: "POST", url, headers: worker, payload });
    const runner = { runnerId: "delayed" };
    await post(`${portal}/experiments`, { competitors: ["A", "B"].map(model => ({ cli: "pi", model })) });
    const experiment = (await post("/api/eval/runner/claim", runner)).json().experiment;
    const state = () => post(`/api/eval/runner/${experiment.id}/state`, { experiment });
    const task = experiment.rounds[0].tasks[0];
    task.status = "coding";
    experiment.autoResumes = MAX_EVAL_AUTO_RESUMES;
    await state();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + STALE_MS);
      expect((await post("/api/eval/runner/recover", runner)).json().recovered).toBe(1);
      const parked = (await arena.inject(`/api/env/${experiment.envId}/eval`)).json().experiment;
      expect(parked).toMatchObject({ status: "paused", costIncomplete: true });
      expect(parked.rounds[0].tasks[0]).toMatchObject({ status: "queued", retryPending: true, costPending: true });
      experiment.totalCostUsd = task.costUsd = 0.37;
      expect((await state()).json().experiment).toMatchObject({ status: "paused", totalCostUsd: 0 });
      const resumed = await post(`${portal}/env/${experiment.envId}/resume`, { expectedUpdatedAt: parked.updatedAt });
      expect(resumed.json().experiment).toMatchObject({ status: "queued", errorMessage: null });
      expect((await post("/api/eval/runner/claim", runner)).json().experiment).toMatchObject({ status: "running", claimGeneration: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Portal disabled on a CLI-only deployment", async ({ onTestFinished }) => {
    const passcode = "fixture";
    vi.stubEnv("EVAL_CONSOLE_TOKEN", "");
    vi.stubEnv("EVAL_TRIGGER_PASSCODE", passcode);
    vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
    onTestFinished(() => vi.unstubAllEnvs());
    const cli = await createServer(":memory:");
    onTestFinished(() => cli.close());
    const created = await cli.inject({
      method: "POST", url: "/api/eval/experiments", headers: { "x-eval-passcode": passcode },
      payload: { competitors: ["A", "B"].map(model => ({ cli: "pi", model })) }
    });
    expect(created.statusCode).toBe(201);
    const envPath = `${portal}/env/${created.json().experiment.envId}`;
    expect((await cli.inject(`${portal}/status`)).statusCode).toBe(404);
    for (const url of [`${portal}/experiments`, `${envPath}/cancel`, `${envPath}/resume`]) {
      expect((await cli.inject({ method: "POST", url, payload: {} })).statusCode).toBe(404);
    }
  });

  it.each([
    ["console token", { EVAL_CONSOLE_TOKEN: portalToken }],
    ["trigger passcode", { EVAL_TRIGGER_PASSCODE: "fixture" }]
  ])("refuses Auto Eval before any AI spend when a %s is set without a worker token", async (_, vars: Record<string, string>) => {
    for (const [name, value] of Object.entries({ EVAL_CONSOLE_TOKEN: "", EVAL_TRIGGER_PASSCODE: "", ...vars })) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv("COMPUTE_WORKER_TOKEN", "");
    onTestFinished(() => vi.unstubAllEnvs());
    const arena = await createServer(":memory:");
    onTestFinished(() => arena.close());
    const payload = { competitors: ["A", "B"].map(model => ({ cli: "pi", model })) };
    const headers = { "x-eval-passcode": "fixture" };
    const created = vars.EVAL_CONSOLE_TOKEN
      ? await arena.inject({ method: "POST", url: `${portal}/experiments`, payload })
      : await arena.inject({ method: "POST", url: "/api/eval/experiments", headers, payload });
    expect(created.statusCode).toBe(409);
    expect(created.json().error).toMatch(/COMPUTE_WORKER_TOKEN on the server and the eval Runner/);
    for (const [method, url] of [["POST", "/api/eval/runner/claim"], ["GET", "/api/eval/runner/strategies/x/code"]] as const) {
      expect((await arena.inject({ method, url, payload: method === "POST" ? {} : undefined })).statusCode).toBe(409);
    }
  });

  it("lets only the claiming runner enter only its experiment's submissions in the blind tournament", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const { experiment } = (await arena.inject({
      method: "POST", url: `${portal}/experiments`,
      payload: { totalRounds: 1, competitors: ["A", "B"].map(model => ({ cli: "pi", model })) }
    })).json();
    const claimed = (await arena.inject({
      method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "owner" }
    })).json().experiment;
    const submit = async (name: string, model: string, code: string) => (await arena.inject({
      method: "POST", url: `/api/env/${experiment.envId}/strategies`,
      payload: {
        gameVariant: "classic", name, model, agentHarness: "pi", promptVersion: experiment.promptVersions.initial, code
      }
    })).json().strategy.id;
    const ids = [
      await submit(claimed.rounds[0].tasks[0].strategyName, "A", "function decide() { return { drive: 1, turn: 0, fire: true }; }"),
      await submit(claimed.rounds[0].tasks[1].strategyName, "B", "function decide() { return { drive: 0, turn: 1, fire: true }; }")
    ];
    const stray = await submit("Stray", "A", "function decide() { return { drive: 1, turn: 1, fire: false }; }");
    claimed.rounds[0].tasks.forEach((t: { strategyId: string; status: string }, i: number) => {
      t.strategyId = ids[i];
      t.status = "submitted";
    });
    await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: claimed }
    });
    const create = (headers: Record<string, string>, runnerId: string, strategyIds: string[]) => arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/tournaments`, headers,
      payload: { runnerId, strategyIds, seedCount: 1, swapSeats: false }
    });
    expect((await create({}, "owner", ids)).statusCode).toBe(401);
    expect((await create(worker, "other", ids)).statusCode).toBe(409);
    expect((await create(worker, "owner", [ids[0], stray])).statusCode).toBe(403);
    const official = await create(worker, "owner", ids);
    expect(official.statusCode).toBe(202);
    expect(official.json().tournament.strategyIds).toEqual(ids);
    const agent = await arena.inject({
      method: "POST", url: `/api/env/${experiment.envId}/tournaments`, payload: { strategyIds: ids, seedCount: 1 }
    });
    expect(agent.statusCode).toBe(403);
  });

  it("seats 48 entries for the eval Runner and Console operators, but not for anonymous private requests", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const operator = { "x-eval-console-token": portalToken };
    const ids = (n: number, prefix = "strategy") => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
    // Anyone can create a private environment, so its anonymous requests keep the public limits.
    const { environment } = (await arena.inject({ method: "POST", url: "/api/env", payload: { blindMode: false } })).json();
    const cup = (count: number, headers: Record<string, string> = {}) => arena.inject({
      method: "POST", url: `/api/env/${environment.id}/tournaments`, headers, payload: { strategyIds: ids(count), seedCount: 1 }
    });
    const anonymous = await cup(11);
    expect(anonymous.statusCode).toBe(400);
    expect(anonymous.json()).toEqual({ error: "Tournaments without operator access accept 2 to 10 unique strategies." });
    // Past the size checks, the unknown strategies are what fails.
    expect((await cup(48, operator)).json()).toEqual({ error: "Strategy not found in this environment: strategy-0" });
    expect((await cup(49, operator)).json()).toEqual({ error: "Tournaments accept 2 to 48 unique strategies." });
    const limits = async (headers: Record<string, string> = {}) =>
      (await arena.inject({ url: `/api/env/${environment.id}/games/classic/spec`, headers })).json().tournamentLimits;
    expect(await limits()).toEqual({ maxStrategies: 10, maxGames: 2000 });
    expect(await limits(operator)).toEqual({ maxStrategies: 48, maxGames: null });

    // The Runner seats a doubled R2 field (24 competitors) of its own submissions.
    const { experiment } = (await arena.inject({
      method: "POST", url: `${portal}/experiments`,
      payload: { totalRounds: 2, competitors: ids(24, "model").map(model => ({ cli: "pi", model })) }
    })).json();
    const claimed = (await arena.inject({
      method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "owner" }
    })).json().experiment;
    claimed.rounds.forEach((round: { tasks: Array<{ status: string; strategyId: string }> }, r: number) =>
      round.tasks.forEach((t, i) => Object.assign(t, { status: "submitted", strategyId: `own-${r}-${i}` })));
    await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: claimed }
    });
    const entries = claimed.rounds.flatMap((round: { tasks: Array<{ strategyId: string }> }) => round.tasks.map(t => t.strategyId));
    expect(entries).toHaveLength(48);
    const official = await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/tournaments`, headers: worker,
      payload: { runnerId: "owner", claimGeneration: claimed.claimGeneration, strategyIds: entries, seedCount: 4 }
    });
    expect(official.json()).toEqual({ error: "Strategy not found in this environment: own-0-0" });
  });

  it("pins the experiment's guides at creation and refuses a runner state that changes them", async ({ onTestFinished }) => {
    const arena = await createPortalServer();
    onTestFinished(() => arena.close());
    const { experiment } = (await arena.inject({
      method: "POST", url: `${portal}/experiments`,
      payload: { gameVariant: "tactical-fog", competitors: ["A", "B"].map(model => ({ cli: "pi", model })) }
    })).json();
    const spec = (await arena.inject(`/api/env/${experiment.envId}/games/tactical-fog/spec`)).json();
    expect(experiment.promptVersions).toEqual({
      initial: spec.activePromptVersion, iterate: spec.activeIteratePromptVersion
    });
    const claimed = (await arena.inject({
      method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "pin" }
    })).json().experiment;
    const rewritten = { ...claimed, promptVersions: { ...claimed.promptVersions, iterate: spec.activePromptVersion } };
    const state = await arena.inject({
      method: "POST", url: `/api/eval/runner/${claimed.id}/state`, headers: worker, payload: { experiment: rewritten }
    });
    expect(state.statusCode).toBe(409);
  });

  it("gates /api/console/:token/* strictly behind EVAL_CONSOLE_TOKEN when configured", async () => {
    const validToken = portalToken;
    const badToken = "b".repeat(64);
    const gatedApp = await createPortalServer();
    try {
      const denied = await gatedApp.inject({ method: "GET", url: `/api/console/${badToken}/status` });
      expect(denied.statusCode).toBe(404);

      const allowed = await gatedApp.inject({ method: "GET", url: `/api/console/${validToken}/status` });
      expect(allowed.statusCode).toBe(200);
      expect(Array.isArray(allowed.json().experiments)).toBe(true);

      const created = await gatedApp.inject({
        method: "POST",
        url: `/api/console/${validToken}/experiments`,
        payload: {
          name: "Console Token Run",
          gameVariant: "tactical-fog",
          totalRounds: 1,
          competitors: [
            { key: "pi-neon", cli: "pi", model: "gemini-4-neon" },
            { key: "agy-neon", cli: "antigravity", model: "gemini-4-neon" }
          ]
        }
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().experiment.competitors[1].cli).toBe("antigravity");

      // Reject incompatible CLI + model pair (antigravity with non-Gemini)
      const badCombo = await gatedApp.inject({
        method: "POST",
        url: `/api/console/${validToken}/experiments`,
        payload: {
          name: "Bad Combo",
          gameVariant: "tactical-fog",
          totalRounds: 1,
          competitors: [
            { key: "pi-neon", cli: "pi", model: "gemini-4-neon" },
            { key: "agy-gpt", cli: "antigravity", model: "gpt-6.3-astra" }
          ]
        }
      });
      expect(badCombo.statusCode).toBe(400);

      // Disambiguate strategyName when same cli+model uses different reasoning efforts
      const sameModel = await gatedApp.inject({
        method: "POST",
        url: `/api/console/${validToken}/experiments`,
        payload: {
          name: "Effort Matrix",
          gameVariant: "classic",
          totalRounds: 1,
          competitors: [
            { key: "pi-neon-low", cli: "pi", model: "gemini-4-neon", reasoningEffort: "low" },
            { key: "pi-neon-high", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" }
          ]
        }
      });
      expect(sameModel.statusCode).toBe(201);
      const taskNames = sameModel.json().experiment.rounds[0].tasks.map((t: { strategyName: string }) => t.strategyName);
      expect(new Set(taskNames).size).toBe(2);

      // Blind env blocks unauthenticated DELETE/PATCH on strategies
      const blindEnvId = created.json().experiment.envId;
      const stratList = await gatedApp.inject({
        method: "GET",
        url: `/api/env/${blindEnvId}/games/tactical-fog/strategies`
      });
      const firstId = stratList.json().strategies[0].id;
      const delDenied = await gatedApp.inject({
        method: "DELETE",
        url: `/api/env/${blindEnvId}/strategies/${firstId}`
      });
      expect(delDenied.statusCode).toBe(403);
    } finally {
      await gatedApp.close();
    }
  });

  it("enforces blindMode fair sparring (built-ins + baselineCode/selfPlay only) and blocks unauth rival matches/tournaments", async () => {
    const gatedApp = await createPortalServer();
    try {
      const envRes = await gatedApp.inject({
        method: "POST",
        url: "/api/env",
        payload: { label: "Fair Iteration Guard", blindMode: true }
      });
      expect(envRes.statusCode).toBe(201);
      const blindEnvId: string = envRes.json().environment.id;

      const spec = (await gatedApp.inject({ method: "GET", url: `/api/env/${blindEnvId}/games/classic/spec` })).json();
      const validCode = `function decide(state) { return { drive: 0.6, turn: 0.2, fire: state.tick % 5 === 0 }; }`;
      const altCode = `function decide(state) { return { drive: 0.8, turn: -0.2, fire: state.tick % 4 === 0 }; }`;

      const s1 = (
        await gatedApp.inject({
          method: "POST",
          url: `/api/env/${blindEnvId}/strategies`,
          payload: {
            gameVariant: "classic",
            name: "Rival-Alpha",
            model: "test-a",
            promptVersion: spec.activePromptVersion,
            code: validCode
          }
        })
      ).json().strategy;
      const s2 = (
        await gatedApp.inject({
          method: "POST",
          url: `/api/env/${blindEnvId}/strategies`,
          payload: {
            gameVariant: "classic",
            name: "Rival-Beta",
            model: "test-b",
            promptVersion: spec.activePromptVersion,
            code: altCode
          }
        })
      ).json().strategy;

      // 1. Sparring against a rival competitor ID in blindMode MUST be blocked (403)
      const rivalSpar = await gatedApp.inject({
        method: "POST",
        url: `/api/env/${blindEnvId}/strategies/sparring`,
        payload: { gameVariant: "classic", code: altCode, opponentIds: [s1.id], seeds: [101], swapSeats: false }
      });
      expect(rivalSpar.statusCode).toBe(403);

      // 2. Sparring against inline baselineCode (own previous self) or selfPlay works cleanly (200)
      const selfSpar = await gatedApp.inject({
        method: "POST",
        url: `/api/env/${blindEnvId}/strategies/sparring`,
        payload: {
          gameVariant: "classic",
          code: altCode,
          baselineCode: validCode,
          selfPlay: true,
          seeds: [101],
          swapSeats: false,
          maxTicks: 160
        }
      });
      expect(selfSpar.statusCode).toBe(200);
      expect(selfSpar.json().report.byOpponent.map((o: { opponentId: string }) => o.opponentId)).toEqual([
        "sparring-baseline",
        "sparring-self"
      ]);

      // 3. Unauthenticated POST /matches & POST /tournaments with non-builtin strategies are blocked (403)
      const unauthMatch = await gatedApp.inject({
        method: "POST",
        url: `/api/env/${blindEnvId}/matches`,
        payload: { strategyIds: [s1.id, s2.id], seed: 101, maxTicks: 120 }
      });
      expect(unauthMatch.statusCode).toBe(403);

      const unauthTour = await gatedApp.inject({
        method: "POST",
        url: `/api/env/${blindEnvId}/tournaments`,
        payload: { strategyIds: [s1.id, s2.id], seedCount: 1, swapSeats: false }
      });
      expect(unauthTour.statusCode).toBe(403);

      // 4. Operator with Console token CAN run official match & analysis only recommends built-ins
      const authMatch = await gatedApp.inject({
        method: "POST",
        url: `/api/env/${blindEnvId}/matches`,
        headers: { "x-eval-console-token": portalToken },
        payload: { strategyIds: [s1.id, s2.id], seed: 101, maxTicks: 120 }
      });
      expect(authMatch.statusCode).toBe(201);

      const analysisRes = await gatedApp.inject({
        method: "GET",
        url: `/api/env/${blindEnvId}/strategies/${s1.id}/analysis`
      });
      expect(analysisRes.statusCode).toBe(200);
      const recommended: string[] = analysisRes.json().analysis.recommendedSparringOpponents;
      expect(recommended.every((id) => id.startsWith("builtin-"))).toBe(true);
      expect(recommended).not.toContain(s2.id);
    } finally {
      await gatedApp.close();
    }
  });
});
