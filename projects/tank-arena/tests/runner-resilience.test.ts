import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "../src/server/index.js";
import { createRecoveryGate } from "../src/server/recoveryGate.js";
import { DEFAULT_EVAL_CLAIM_GRACE_MS } from "../src/shared/evaluation.js";
import type { EvalExperimentRecord } from "../src/shared/types.js";

const consoleToken = "d".repeat(64);
const workerSecret = "resilience-worker".padEnd(32, "-");
const localSecret = "resilience-local".padEnd(32, "-");
const portal = `/api/console/${consoleToken}`;
const GRACE = DEFAULT_EVAL_CLAIM_GRACE_MS;
const MINUTE = 60_000;

afterEach(() => vi.useRealTimers());

async function arena(dbPath = ":memory:") {
  vi.stubEnv("EVAL_CONSOLE_TOKEN", consoleToken);
  vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
  vi.stubEnv("EVAL_LOCAL_RUNNER_TOKEN", localSecret);
  vi.stubEnv("EVAL_LOCAL_RUNNER_ID", "desk");
  const app = await createServer(dbPath).finally(() => vi.unstubAllEnvs());
  const post = (url: string, payload: object, token = workerSecret) =>
    app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${token}` } });
  const view = async (envId: string): Promise<EvalExperimentRecord> => (await app.inject(`/api/env/${envId}/eval`)).json().experiment;
  const create = async (payload: object = {}) => (await post(`${portal}/experiments`, {
    totalRounds: 1, competitors: ["A", "B"].map(model => ({ cli: "pi", model })), ...payload
  })).json();
  return { app, post, view, create };
}

type Arena = Awaited<ReturnType<typeof arena>>;

// Attempt 2 follows a settled first attempt that cost 0.2.
async function claimCoding(a: Arena, runnerId = "vm", token = workerSecret, experimentId?: string, attempt = 1) {
  const exp: EvalExperimentRecord = (await a.post("/api/eval/runner/claim", { runnerId, experimentId }, token)).json().experiment;
  const task = exp.rounds[0].tasks[0];
  exp.rounds[0].status = task.status = "coding";
  const now = new Date().toISOString();
  const earlier = attempt > 1
    ? [{ attempt: 1, startedAt: now, endedAt: now, activeSec: 0, costUsd: 0.2, exitCode: 143, reason: "interrupted" as const }]
    : [];
  Object.assign(task, {
    attempts: attempt, startedAt: now, ...(attempt > 1 ? { costUsd: 0.2 } : {}),
    pendingBill: { id: "6ba7b810-9dad-11d1-80b4-00c04fd430c8", attempt, observedUsd: 0.1, priorIncomplete: false },
    attemptLog: [...earlier, { attempt, startedAt: now, endedAt: null, activeSec: null, costUsd: null, exitCode: null, reason: null }]
  });
  exp.totalCostUsd = attempt > 1 ? 0.3 : 0.1;
  expect((await a.post(`/api/eval/runner/${exp.id}/state`, { experiment: exp }, token)).statusCode).toBe(200);
  return exp;
}

const beat = (a: Arena, exp: EvalExperimentRecord, runnerId = "vm", token = workerSecret) => a.post("/api/eval/runner/heartbeat", {
  runnerId, busy: true, activeEvalId: exp.id, claimGeneration: exp.claimGeneration
}, token);

it("a five-minute silence keeps the claim; past the grace, recovery ends the open attempt at the last heartbeat", async ({ onTestFinished }) => {
  const a = await arena();
  onTestFinished(() => a.app.close());
  vi.useFakeTimers({ toFake: ["Date"] });
  // Get past the startup grace first, so only the Runner's silence counts.
  vi.setSystemTime(Date.now() + 2 * GRACE);
  await a.create();
  const exp = await claimCoding(a);
  const started = Date.parse(exp.rounds[0].tasks[0].attemptLog![0].startedAt);
  vi.setSystemTime(started + MINUTE);
  await beat(a, exp);
  vi.setSystemTime(started + 6 * MINUTE);
  expect((await a.post("/api/eval/runner/recover", { runnerId: "other" })).json().recovered).toBe(0);
  const back = (await beat(a, exp)).json().activeExperiment;
  expect(back).toMatchObject({ id: exp.id, status: "running" });
  expect(back.claimLost).toBeUndefined();

  vi.setSystemTime(started + 6 * MINUTE + GRACE + 1000);
  expect((await a.post("/api/eval/runner/recover", { runnerId: "other" })).json().recovered).toBe(1);
  const requeued = await a.view(exp.envId);
  expect(requeued).toMatchObject({ status: "queued", runnerId: null, autoResumes: 1 });
  const task = requeued.rounds[0].tasks[0];
  expect(task).toMatchObject({ status: "queued", retryPending: true, costPending: true, durationSec: 360, attempts: 1 });
  expect(task.attemptLog).toEqual([{
    attempt: 1, startedAt: new Date(started).toISOString(), endedAt: new Date(started + 6 * MINUTE).toISOString(),
    activeSec: 360, costUsd: null, exitCode: null, reason: "interrupted"
  }]);
  expect((await beat(a, exp)).json().activeExperiment).toMatchObject({ claimLost: true });
});

it("a stalled server waits twice the grace before it blames a silent Runner again", () => {
  const clock = { wall: 0, mono: 0 };
  const gate = createRecoveryGate(GRACE, () => clock.wall, () => clock.mono);
  const step = (ms: number, stalled = false) => {
    clock.wall += ms;
    clock.mono += stalled ? ms : Math.min(ms, 5_000);
  };
  expect(gate.open()).toBe(false);
  for (let elapsed = 0; elapsed < 2 * GRACE; elapsed += 5_000) {
    step(5_000);
    gate.markAlive();
  }
  expect(gate.open()).toBe(true);
  // Starved under memory pressure for 35 minutes: every Runner looked silent through no fault of its own.
  step(35 * MINUTE, true);
  expect(gate.open()).toBe(false);
  for (let elapsed = 0; elapsed < 2 * GRACE - 5_000; elapsed += 5_000) {
    step(5_000);
    gate.markAlive();
  }
  expect(gate.open()).toBe(false);
  step(5_000);
  expect(gate.open()).toBe(true);
});

it("a server restart inside the startup grace recovers nothing, and the same claim continues", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "arena-restart-"));
  const dbPath = join(root, "arena.db");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  let a = await arena(dbPath);
  await a.create();
  const exp = await claimCoding(a);
  await a.app.close();
  vi.useFakeTimers({ toFake: ["Date"] });
  // A deploy longer than the grace: the claim looks stale only because the server itself was down.
  vi.setSystemTime(Date.now() + GRACE + MINUTE);
  a = await arena(dbPath);
  onTestFinished(() => a.app.close());
  expect((await a.post("/api/eval/runner/recover", { runnerId: "vm" })).json().recovered).toBe(0);
  expect((await beat(a, exp)).json().activeExperiment).toMatchObject({ status: "running" });
  vi.setSystemTime(Date.now() + 2 * GRACE - MINUTE);
  expect((await a.post("/api/eval/runner/recover", { runnerId: "vm" })).json().recovered).toBe(0);
  // Silent for a full grace after the startup grace ends: now it is the Runner that is gone.
  vi.setSystemTime(Date.now() + 2 * MINUTE);
  expect((await a.post("/api/eval/runner/recover", { runnerId: "vm" })).json().recovered).toBe(1);
  expect(await a.view(exp.envId)).toMatchObject({ status: "queued", autoResumes: 1 });
});

it("a clean stop releases a Cloud claim to the queue without an automatic resume and parks a Local one", async ({ onTestFinished }) => {
  const a = await arena();
  onTestFinished(() => a.app.close());
  const { experiment } = await a.create();
  const exp = await claimCoding(a);
  const seat = (await a.post(`/api/eval/runner/${exp.id}/seats`, {
    runnerId: "vm", claimGeneration: exp.claimGeneration, round: 1, competitorKey: exp.rounds[0].tasks[1].competitorKey, attempt: 1
  })).json();
  const release = (body: EvalExperimentRecord, token = workerSecret) =>
    a.post(`/api/eval/runner/${exp.id}/release`, { experiment: body }, token);
  expect((await release(exp)).statusCode).toBe(409);
  const task = exp.rounds[0].tasks[0];
  Object.assign(task, { status: "queued", retryPending: true, costUsd: 0.1 });
  delete task.pendingBill;
  Object.assign(task.attemptLog![0], { endedAt: new Date().toISOString(), activeSec: 0, costUsd: 0.1, exitCode: 143, reason: "interrupted" });
  expect((await release({ ...exp, runnerId: "intruder" })).statusCode).toBe(409);
  const released = (await release(exp)).json().experiment;
  expect(released).toMatchObject({ status: "queued", runnerId: null, totalCostUsd: 0.1 });
  expect(released.autoResumes ?? 0).toBe(0);
  expect(released.rounds[0]).toMatchObject({ status: "pending" });
  expect(released.rounds[0].tasks[0]).toMatchObject({ status: "queued", retryPending: true, attemptLog: task.attemptLog });
  // A replay after a lost response is harmless, and the attempt's key is gone with the claim.
  expect((await release(exp)).json().experiment.status).toBe("queued");
  expect((await a.app.inject({
    url: `/api/env/${experiment.envId}/games/classic/spec`, headers: { authorization: `Bearer ${seat.key}` }
  })).statusCode).toBe(401);
  expect((await a.post("/api/eval/runner/claim", { runnerId: "vm" })).json().experiment)
    .toMatchObject({ id: exp.id, claimGeneration: 1 });

  await a.post("/api/eval/runner/heartbeat", {
    runnerId: "desk", models: ["A", "B"], clis: ["pi"], modelClis: { A: ["pi"], B: ["pi"] }, catalogAt: Date.now()
  }, localSecret);
  const { experiment: localExp } = await a.create({ executionTarget: "local" });
  const desk = await claimCoding(a, "desk", localSecret, localExp.id);
  desk.rounds[0].tasks[0].status = "queued";
  const parked = (await a.post(`/api/eval/runner/${desk.id}/release`, { experiment: desk }, localSecret)).json().experiment;
  expect(parked).toMatchObject({ status: "paused", runnerId: "desk" });
  expect(parked.rounds[0].status).toBe("paused");
  // A parked Local claim waits for the Console and a new approval.
  expect((await a.post("/api/eval/runner/claim", { runnerId: "desk", experimentId: desk.id }, localSecret)).json().experiment).toBeNull();
});

it.each([1, 2])("a cancel with a silent Runner ends attempt %i, and the Runner later settles that bill exactly once", async (attempt) => {
  const a = await arena();
  onTestFinished(() => a.app.close());
  const { experiment } = await a.create();
  const exp = await claimCoding(a, "vm", workerSecret, undefined, attempt);
  const prior = attempt > 1 ? 0.2 : 0;
  const billId = exp.rounds[0].tasks[0].pendingBill!.id;
  await a.post(`${portal}/env/${experiment.envId}/cancel`, {});
  const cancelled = await a.view(experiment.envId);
  expect(cancelled).toMatchObject({ costIncomplete: true });
  expect(cancelled.rounds[0].tasks[0]).toMatchObject({ status: "cancelled", costPending: true });
  expect(cancelled.rounds[0].tasks[0].attemptLog![attempt - 1]).toMatchObject({ reason: "interrupted", activeSec: 0 });
  expect(cancelled.rounds[0].tasks[0].attemptLog![attempt - 1].endedAt).not.toBeNull();

  expect((await a.app.inject({ url: "/api/eval/runner/bills", headers: { authorization: `Bearer ${localSecret}` } })).json().bills).toEqual([]);
  const { bills } = (await a.app.inject({ url: "/api/eval/runner/bills", headers: { authorization: `Bearer ${workerSecret}` } })).json();
  expect(bills).toEqual([{ experimentId: exp.id, round: 1, competitorKey: exp.rounds[0].tasks[0].competitorKey,
    id: billId, attempt, observedUsd: 0.1, priorIncomplete: false }]);
  const settle = () => a.post(`/api/eval/runner/${exp.id}/bills/${billId}`, {
    round: 1, competitorKey: bills[0].competitorKey, usd: 0.3, incomplete: false, totalRequests: 3
  });
  expect((await settle()).json()).toEqual({ ok: true, settled: true });
  expect((await settle()).json()).toEqual({ ok: true, settled: false });
  const settled = await a.view(experiment.envId);
  // The 0.1 reported live was already in the total; the bill adds the other 0.2.
  expect(settled).toMatchObject({ status: "cancelled", totalCostUsd: prior + 0.3, costIncomplete: false });
  expect(settled.rounds[0].tasks[0]).toMatchObject({ costUsd: prior + 0.3, totalRequests: 3 });
  expect(settled.rounds[0].tasks[0].costPending).toBeUndefined();
  expect(settled.rounds[0].tasks[0].pendingBill).toBeUndefined();
  expect(settled.rounds[0].tasks[0].attemptLog!.map(r => r.costUsd)).toEqual(attempt > 1 ? [0.2, 0.3] : [0.3]);
  expect((await a.app.inject({ url: "/api/eval/runner/bills", headers: { authorization: `Bearer ${workerSecret}` } })).json().bills).toEqual([]);
});

it("shows a Runner's reported memory to the Console only, and drops values that are not sizes", async ({ onTestFinished }) => {
  const a = await arena();
  onTestFinished(() => a.app.close());
  const report = async (memory: object) => {
    await a.post("/api/eval/runner/heartbeat", { runnerId: "vm", memory });
    return (await a.app.inject(`${portal}/status`)).json().runners.cloud.runner.memory;
  };
  expect(await report({ totalGb: 7.66, availableGb: 5.84, reserveGb: 2 })).toEqual({ totalGb: 7.7, availableGb: 5.8, reserveGb: 2 });
  expect((await a.app.inject("/api/eval/runner/status")).json().runner.memory).toBeUndefined();
  expect(await report({ totalGb: "lots", availableGb: 3 })).toBeUndefined();
  expect(await report({ totalGb: 31, availableGb: -1, reserveGb: 2 })).toEqual({ totalGb: 31, reserveGb: 2 });
});

it("allows one parallel sandbox per competitor, at creation and on resume", async ({ onTestFinished }) => {
  const a = await arena();
  onTestFinished(() => a.app.close());
  const eight = [..."ABCDEFGH"].map(model => ({ cli: "pi", model }));
  expect((await a.create({ competitors: eight, concurrency: 8 })).experiment.concurrency).toBe(8);
  const { experiment } = await a.create({ competitors: eight, concurrency: 99 });
  expect(experiment.concurrency).toBe(8);
  const paused = (await a.post(`${portal}/env/${experiment.envId}/pause`, {})).json().experiment;
  const resume = (concurrency: number) =>
    a.post(`${portal}/env/${experiment.envId}/resume`, { expectedUpdatedAt: paused.updatedAt, concurrency });
  expect((await resume(9)).json().error).toBe("Choose between 1 and 8 parallel sandboxes.");
  expect((await resume(6)).json().experiment).toMatchObject({ status: "queued", concurrency: 6 });
});

it("stores a supported memory limit per sandbox and keeps it out of the Runner's reach", async ({ onTestFinished }) => {
  const a = await arena();
  onTestFinished(() => a.app.close());
  expect((await a.post(`${portal}/experiments`, {
    competitors: ["A", "B"].map(model => ({ cli: "pi", model })), sandboxMemoryGb: 5
  })).statusCode).toBe(400);
  expect((await a.create()).experiment.sandboxMemoryGb).toBe(4);
  const { experiment } = await a.create({ sandboxMemoryGb: 8 });
  const claimed: EvalExperimentRecord = (await a.post("/api/eval/runner/claim", { runnerId: "vm" })).json().experiment;
  // The oldest queued experiment comes first.
  expect(claimed.sandboxMemoryGb).toBe(4);
  const report = await a.post(`/api/eval/runner/${claimed.id}/state`, { experiment: { ...claimed, sandboxMemoryGb: 16 } });
  expect(report.json().experiment.sandboxMemoryGb).toBe(4);
  expect((await a.view(experiment.envId)).sandboxMemoryGb).toBe(8);
});
