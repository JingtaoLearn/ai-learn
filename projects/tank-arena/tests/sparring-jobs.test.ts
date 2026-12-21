import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { SparringMatchDiagnostic, StrategyRecord, ValidationReport } from "../src/shared/types.js";
import { runSparring, type SparringTask } from "../src/sandbox/sparring.js";
import { BUILTIN_STRATEGIES, STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";
import { createServer } from "../src/server/index.js";
import { SparringRelay } from "../src/server/sparringRelay.js";
import {
  SparringScheduler,
  type JobMode,
  type SparringJobInput,
  type SparringJobRecord,
  type SparringSchedulerOptions
} from "../src/server/sparringJobs.js";

const report = (valid = true): ValidationReport => ({
  valid,
  codeHash: "hash",
  byteLength: 1,
  stages: [],
  metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] }
});
const validate = async (code: string) => report(!code.startsWith("bad"));
const opp = (id: string) => ({ id, name: id, code: "", envId: "env", gameVariant: "classic" }) as StrategyRecord;
const diag = ({ opp, seed, candidateSeat }: Pick<SparringTask, "opp" | "seed" | "candidateSeat">): SparringMatchDiagnostic => ({
  opponentId: opp.id, opponentName: opp.name, seed, candidateSeat, outcome: "win", ticks: 100, kills: 1, selfKilled: false,
  ricochetKills: 0, bouncesTriggered: 0, shotsFired: 1, faults: 0, avgTickMs: 0.5, maxTickMs: 1, summary: "won"
});

const input = (principal: string, code: string, extra: Partial<SparringJobInput> = {}): SparringJobInput => ({
  envId: "env", principal, code, variant: "classic", opponents: [opp("a")], baselineCode: "", selfPlay: false,
  seeds: [1], swapSeats: true, maxTicks: 120, ...extra
});
const blocking = (ms = 30_000, signal = new AbortController().signal): JobMode => ({ kind: "sync", deadlineMs: Date.now() + ms, signal });

interface Game {
  code: string;
  task: SparringTask;
  finish: () => void;
  fail: (err: Error) => void;
}

/** Games that finish when released, or after `autoMs` (0 = next turn of the event loop). */
function games(options: { autoMs?: number; cpuMs?: number } = {}) {
  const started: Game[] = [];
  let running = 0;
  let peak = 0;
  const play: NonNullable<SparringSchedulerOptions["playGame"]> = (candidate, task) =>
    new Promise((resolve, reject) => {
      peak = Math.max(peak, ++running);
      const game = {
        code: candidate.code,
        task,
        finish: () => {
          running--;
          resolve({ diag: diag(task), durationMs: 5, cpuMs: options.cpuMs ?? 1 });
        },
        fail: (err: Error) => {
          running--;
          reject(err);
        }
      };
      started.push(game);
      if (options.autoMs !== undefined) setTimeout(game.finish, options.autoMs);
    });
  return { started, play, peak: () => peak };
}

async function until(cond: () => boolean, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("Timed out waiting for the condition.");
    await new Promise((r) => setTimeout(r, 1));
  }
}

/** Releases started games in order until the condition holds. */
async function playUntil(g: ReturnType<typeof games>, cond: () => boolean) {
  let next = 0;
  while (!cond()) {
    await until(() => g.started.length > next || cond());
    if (cond()) break;
    g.started[next++].finish();
  }
}

function scheduler(options: SparringSchedulerOptions, relay = new SparringRelay()) {
  return new SparringScheduler(relay, { localSlots: 1, validate, ...options });
}

function submit(s: SparringScheduler, job: SparringJobInput, mode: JobMode = { kind: "async" }): SparringJobRecord {
  const res = s.submit(job, mode);
  if (!res.ok) throw new Error(res.error);
  return res.job;
}

describe("sparring job scheduler", () => {
  afterEach(() => vi.useRealTimers());

  it("runs a job through queued, running and succeeded, starting a session's jobs in order", async () => {
    const g = games();
    const s = scheduler({ playGame: g.play });
    const first = submit(s, input("A", "first", { seeds: [1, 2] }));
    const second = submit(s, input("A", "second"));
    expect(s.view(second)).toMatchObject({ status: "queued", queuePosition: 1, progress: { gamesDone: 0, gamesTotal: 2 } });

    await until(() => g.started.length === 1);
    expect(s.view(first)).toMatchObject({ status: "running", progress: { gamesDone: 0, gamesTotal: 4 } });
    g.started[0].finish();
    await until(() => g.started.length === 2);
    expect(s.view(first).report).toMatchObject({ totalGames: 1, requestedGames: 4 });
    for (let i = 1; i < 3; i++) {
      g.started[i].finish();
      await until(() => g.started.length === i + 2);
    }
    // The first job's last game is out, so the second job starts.
    expect(s.view(second).status).toBe("running");
    await playUntil(g, () => second.status === "succeeded");
    expect(g.started.map((game) => game.code)).toEqual(["first", "first", "first", "first", "second", "second"]);
    expect(s.view(first)).toMatchObject({ status: "succeeded", progress: { gamesDone: 4, gamesTotal: 4 }, error: null });
    expect(s.view(first).report).toMatchObject({ totalGames: 4, requestedGames: 4, truncated: false, wins: 4 });
    expect(s.view(first).report!.matches.map((m) => [m.seed, m.candidateSeat])).toEqual([[1, 0], [1, 1], [2, 0], [2, 1]]);
    expect(s.status()).toMatchObject({ queuedJobs: 0, runningJobs: 0, queueDepth: 0, activePrincipals: 0, localRuns: 6 });
  });

  it("validates and plays blocking requests ahead of jobs, even within one session", async () => {
    const g = games();
    const s = scheduler({ playGame: g.play });
    const job = submit(s, input("A", "job", { seeds: [1, 2, 3, 4, 5, 6] }));
    const later = submit(s, input("A", "later-job"));
    await until(() => g.started.length === 1);
    const res = s.submit(input("A", "blocking", { seeds: [9] }), blocking());
    if (!res.ok) throw new Error(res.error);
    await playUntil(g, () => res.job.status === "succeeded");
    // Only the game already running when the request came in went before it.
    expect(g.started.slice(0, 3).map((game) => game.code)).toEqual(["job", "blocking", "blocking"]);
    expect(res.job.report).toMatchObject({ totalGames: 2, truncated: false });
    expect(job.status).toBe("running");
    expect(later.status).toBe("queued");
    s.close();
  });

  it("keeps serving a session while another one floods the queue", async () => {
    const g = games({ autoMs: 0 });
    const s = scheduler({ playGame: g.play });
    const flood = [1, 2, 3].map((n) => submit(s, input("flood", `flood-${n}`, { seeds: [1, 2, 3, 4, 5, 6] })));
    const light = submit(s, input("light", "light", { seeds: [1, 2] }));
    await light.done;
    expect(s.view(light)).toMatchObject({ status: "succeeded", progress: { gamesDone: 4, gamesTotal: 4 } });
    // Sessions alternate, so the light job is done before the first flood job.
    expect(flood[0].status).toBe("running");
    expect(g.started.filter((game) => game.code !== "light").length).toBeLessThanOrEqual(6);
    s.close();
  });

  it("limits sessions, environments and both lanes, and always keeps room for blocking requests", () => {
    const s = scheduler({
      playGame: games().play, jobsPerPrincipal: 3, asyncJobsPerEnv: 4, maxAsyncJobs: 5, syncJobsPerPrincipal: 1, maxSyncJobs: 2
    });
    const job = (principal: string, envId = "env") => s.submit(input(principal, principal, { envId }), { kind: "async" });
    for (let i = 0; i < 3; i++) expect(job("A").ok).toBe(true);
    expect(job("A")).toMatchObject({ ok: false, status: 429, retryAfterSec: 10, error: expect.stringMatching(/session/) });
    expect(job("B").ok).toBe(true);
    expect(job("B")).toMatchObject({ ok: false, status: 429, error: expect.stringMatching(/environment/) });
    expect(job("C", "env2").ok).toBe(true);
    expect(job("D", "env3")).toMatchObject({ ok: false, status: 503, retryAfterSec: 15 });

    // Jobs fill their lane; blocking requests still get in, up to their own limits.
    expect(s.submit(input("A", "sync-a"), blocking()).ok).toBe(true);
    expect(s.submit(input("A", "sync-a2"), blocking())).toMatchObject({ ok: false, status: 429 });
    expect(s.submit(input("B", "sync-b"), blocking()).ok).toBe(true);
    expect(s.submit(input("C", "sync-c"), blocking())).toMatchObject({ ok: false, status: 503 });
    const { activePrincipals, queuedJobs, runningJobs } = s.status();
    expect([activePrincipals, queuedJobs + runningJobs]).toEqual([3, 7]);
    s.close();
  });

  it("cancels a job: running games finish unrecorded, no further game starts and the next job runs", async () => {
    const g = games();
    const s = scheduler({ playGame: g.play });
    const job = submit(s, input("A", "doomed", { seeds: [1, 2] }));
    const next = submit(s, input("A", "next"));
    await until(() => g.started.length === 1);
    s.cancel(job);
    expect(s.view(job)).toMatchObject({ status: "cancelled", progress: { gamesDone: 0 } });
    g.started[0].finish();
    await until(() => g.started.length === 2);
    expect(g.started[1].code).toBe("next");
    expect(s.view(job).progress.gamesDone).toBe(0);
    await playUntil(g, () => next.status === "succeeded");
    expect(s.view(next).report).toMatchObject({ totalGames: 2 });
  });

  it("fails a job whose game errors and keeps the games already played", async () => {
    const g = games();
    const s = scheduler({ playGame: g.play });
    const job = submit(s, input("A", "crashy"));
    await until(() => g.started.length === 1);
    g.started[0].finish();
    await until(() => g.started.length === 2);
    g.started[1].fail(new Error("Match worker exceeded hard timeout."));
    await job.done;
    expect(s.view(job)).toMatchObject({ status: "failed", error: "Match worker exceeded hard timeout.", validation: null });
    expect(s.view(job).report).toMatchObject({ totalGames: 1, requestedGames: 2 });
  });

  it("fails a job with the report of the source that failed validation", async () => {
    const s = scheduler({ playGame: games().play });
    const candidate = submit(s, input("A", "bad-candidate"));
    const baseline = submit(s, input("B", "good", { baselineCode: "bad-baseline" }));
    await Promise.all([candidate.done, baseline.done]);
    expect(s.view(candidate)).toMatchObject({
      status: "failed", error: "Strategy failed validation before sparring.", validation: { valid: false }, report: null
    });
    expect(s.view(baseline)).toMatchObject({ status: "failed", error: "baselineCode failed validation before sparring." });
  });

  it("stops a job at its match-time budget and does not charge time spent waiting", async () => {
    // Each game charges 30 ms of CPU against a 50 ms budget, so the second game exhausts it.
    const cpuHeavy = games({ autoMs: 0, cpuMs: 30 });
    const s = scheduler({ playGame: cpuHeavy.play, budgetMs: 50 });
    const capped = submit(s, input("A", "capped", { seeds: [1, 2, 3] }));
    await capped.done;
    expect(s.view(capped).report).toMatchObject({ totalGames: 2, requestedGames: 6, truncated: true, stopReason: "time_budget" });
    expect(s.view(capped).status).toBe("succeeded");

    // Wall time is not match time: a job queued behind a slow one still plays every game.
    const slowWall = games({ autoMs: 20, cpuMs: 1 });
    const t = scheduler({ playGame: slowWall.play, budgetMs: 50 });
    const ahead = submit(t, input("A", "ahead", { seeds: [1, 2, 3] }));
    const behind = submit(t, input("A", "behind", { seeds: [1, 2] }));
    await Promise.all([ahead.done, behind.done]);
    expect(t.view(behind).report).toMatchObject({ totalGames: 4, truncated: false });
    expect(t.view(behind).usedMs).toBe(4);
  });

  it("keeps a job on many slots within half of them and within its budget", async () => {
    const g = games({ autoMs: 5, cpuMs: 30 });
    const s = scheduler({ playGame: g.play, localSlots: 8, budgetMs: 100 });
    const job = submit(s, input("A", "wide", { seeds: Array.from({ length: 10 }, (_, i) => i) }));
    await job.done;
    expect(g.peak()).toBeLessThanOrEqual(4);
    // Games in flight are counted against the budget, so it overruns by less than one more game.
    expect(job.usedMs).toBeGreaterThanOrEqual(100);
    expect(job.usedMs).toBeLessThan(100 + 30);
    expect(s.view(job).report).toMatchObject({ truncated: true, stopReason: "time_budget" });
  });

  it("starts no game after a blocking request's deadline but counts games already running", async () => {
    const g = games({ autoMs: 60 });
    const s = scheduler({ playGame: g.play });
    const res = s.submit(input("A", "sync", { seeds: [1, 2] }), blocking(90));
    if (!res.ok) throw new Error(res.error);
    await res.job.done;
    expect(g.started).toHaveLength(2);
    expect(res.job.report).toMatchObject({ totalGames: 2, requestedGames: 4, truncated: true, stopReason: "time_budget" });
    // Blocking requests are not visible through the job API.
    expect(s.get(res.job.id, "env", "A")).toBeNull();
  });

  it("fails a blocking request whose deadline passes before it gets a validation slot, and cancels one whose caller left", async () => {
    const validated: string[] = [];
    const held: Array<() => void> = [];
    const s = scheduler({
      playGame: games().play,
      validate: (code) => {
        validated.push(code);
        return new Promise((resolve) => held.push(() => resolve(report())));
      }
    });
    // Two requests hold both validation slots.
    for (const principal of ["A", "B"]) s.submit(input(principal, `hold-${principal}`), blocking());
    const late = s.submit(input("C", "late"), blocking(30));
    if (!late.ok) throw new Error(late.error);
    await late.job.done;
    expect(late.job.failure).toEqual({ kind: "validation_cancelled" });
    expect(validated).toEqual(["hold-A", "hold-B"]);
    for (const release of held) release();

    const caller = new AbortController();
    const gone = s.submit(input("D", "gone"), blocking(30_000, caller.signal));
    if (!gone.ok) throw new Error(gone.error);
    caller.abort();
    await gone.job.done;
    expect(gone.job.status).toBe("cancelled");
    s.close();
  });

  it("prefers an idle remote slot with a bounded budget share, and plays a failed batch here", async () => {
    const relay = new SparringRelay();
    const g = games();
    const s = scheduler({ playGame: g.play, localSlots: 3 }, relay);
    const claim = relay.claim("w1", new AbortController().signal);
    const job = submit(s, input("A", "remote", { seeds: [1, 2] }));
    const batch = (await claim)!;
    expect(batch).toMatchObject({ code: "remote", opponents: [{ id: "a" }] });
    expect(batch.options).toMatchObject({ seeds: [1], swapSeats: true, concurrency: 1, validation: { valid: true } });
    // Two games at the default estimate, doubled; not the whole 10 min.
    expect(batch.options.budgetMs).toBe(8_000);
    // The second batch runs here meanwhile, one game at a time.
    await until(() => g.started.length === 1);
    expect(g.started[0].task.seed).toBe(2);

    const matches = [0, 1].map((seat) => diag({ opp: opp("a"), seed: 1, candidateSeat: seat as 0 | 1 }));
    await new Promise((r) => setTimeout(r, 30));
    relay.complete(batch.id, "w1", { ok: true, report: { matches } }, undefined, 3);
    await playUntil(g, () => job.status === "succeeded");
    expect(s.view(job).report).toMatchObject({ totalGames: 4, truncated: false });
    expect(s.status()).toMatchObject({ remoteRuns: 2, localRuns: 2, remoteFallbacks: 0 });
    // The worker's own time is charged, not the time since dispatch.
    expect(job.usedMs).toBe(3 + 2);

    // A batch the worker fails is handed back and played here.
    const claim2 = relay.claim("w1", new AbortController().signal);
    const retried = submit(s, input("A", "handed-back"));
    const failed = (await claim2)!;
    relay.complete(failed.id, "w1", undefined, "worker crashed");
    await playUntil(g, () => retried.status === "succeeded");
    expect(s.view(retried).report).toMatchObject({ totalGames: 2, truncated: false });
    expect(s.status()).toMatchObject({ remoteFallbacks: 2, localRuns: 4 });
  });

  it("plays the games a worker skipped here and rebuilds its games from whitelisted fields", async () => {
    const relay = new SparringRelay();
    const g = games();
    const s = scheduler({ playGame: g.play }, relay);
    const claim = relay.claim("w1", new AbortController().signal);
    const job = submit(s, input("A", "partial"));
    const batch = (await claim)!;
    const forged = {
      ...diag({ opp: opp("a"), seed: 1, candidateSeat: 0 }),
      ricochetKills: "5", ticks: -3, avgTickMs: "1", summary: "x".repeat(5_000), injected: "<script>"
    };
    const bogus = { ...diag({ opp: opp("a"), seed: 1, candidateSeat: 1 }), outcome: "triumph" };
    relay.complete(batch.id, "w1", { ok: true, report: { matches: [forged, bogus] } });
    await playUntil(g, () => job.status === "succeeded");
    const { report: done } = s.view(job);
    expect(done).toMatchObject({ totalGames: 2, ricochetKills: 0 });
    expect(done!.matches[0]).toMatchObject({ ricochetKills: 0, ticks: 0, avgTickMs: 0, opponentName: "a" });
    expect(done!.matches[0].summary).toHaveLength(200);
    expect(done!.matches[0]).not.toHaveProperty("injected");
    expect(g.started.map((game) => game.task.candidateSeat)).toEqual([1]);
    expect(s.status()).toMatchObject({ remoteRuns: 1, localRuns: 1, remoteFallbacks: 1 });
  });

  it("hands queued work to a waiting worker as soon as its tournament slots free up", async () => {
    let tournament = true;
    const relay = new SparringRelay({ workerBusy: () => tournament });
    const g = games();
    const s = scheduler({ playGame: g.play }, relay);
    // The only local slot is taken, and the waiting worker is running a tournament.
    submit(s, input("A", "holder"));
    await until(() => g.started.length === 1);
    const claim = relay.claim("w1", new AbortController().signal);
    const waiting = submit(s, input("B", "waiting"));
    await new Promise((r) => setTimeout(r, 20));
    expect(waiting.inFlight).toBe(0);
    tournament = false;
    s.kick();
    expect((await claim)!.code).toBe("waiting");
    s.close();
  });

  it("tells a worker to stop a cancelled job's batch and ignores what it sends back", async () => {
    const relay = new SparringRelay();
    const s = scheduler({ playGame: games().play }, relay);
    const claim = relay.claim("w1", new AbortController().signal);
    const job = submit(s, input("A", "cancelled"));
    const batch = (await claim)!;
    expect(relay.ping(batch.id, "w1")).toEqual({ cancel: false });
    s.cancel(job);
    expect(relay.ping(batch.id, "w1")).toEqual({ cancel: true });
    const matches = [0, 1].map((seat) => diag({ opp: opp("a"), seed: 1, candidateSeat: seat as 0 | 1 }));
    expect(relay.complete(batch.id, "w1", { ok: true, report: { matches } })).toBe(true);
    await until(() => relay.status().busyRemoteSlots === 0);
    expect(s.view(job)).toMatchObject({ status: "cancelled", progress: { gamesDone: 0 } });
    expect(s.status()).toMatchObject({ remoteRuns: 0, busyRemoteSlots: 0 });
  });

  it("works with a worker older than the job queue, which validates again and reports no batch time", async () => {
    const relay = new SparringRelay();
    const s = scheduler({ playGame: games().play }, relay);
    const claim = relay.claim("old", new AbortController().signal);
    const [dummy] = BUILTIN_STRATEGIES;
    const job = submit(s, input("A", STARTER_TEMPLATE_CODE, { opponents: [dummy] }));
    const batch = (await claim)!;
    // What a worker from before this change reads: it ignores `validation` and validates the code itself.
    const { budgetMs, validation: _ignored, ...options } = batch.options;
    const outcome = await runSparring(batch.code, batch.opponents, { ...options, deadlineMs: Date.now() + budgetMs! });
    relay.complete(batch.id, "old", outcome);
    await job.done;
    expect(s.view(job).report).toMatchObject({ totalGames: 2, truncated: false });
    expect(job.usedMs).toBeGreaterThan(0);
    expect(s.status()).toMatchObject({ remoteRuns: 2, localRuns: 0 });
  });

  it("wakes a long poll when the job finishes and shows a job only to its session in its environment", async () => {
    const g = games();
    const s = scheduler({ playGame: g.play });
    const job = submit(s, input("A", "polled"));
    expect(s.get(job.id, "env", "A")).toBe(job);
    expect(s.get(job.id, "env", "B")).toBeNull();
    expect(s.get(job.id, "other-env", "A")).toBeNull();

    const started = Date.now();
    await s.waitFor(job, 20);
    expect(job.status).toBe("running");
    const poll = s.waitFor(job, 20_000);
    await playUntil(g, () => job.status === "succeeded");
    await poll;
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps each session's own newest finished jobs, and every finished job for 30 min", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = scheduler({ playGame: games().play, finishedJobsPerPrincipal: 2 });
    const kept = submit(s, input("B", "kept"));
    s.cancel(kept);
    // A submit-and-cancel loop only pushes out the same session's jobs.
    const loop = Array.from({ length: 5 }, (_, i) => {
      const job = submit(s, input("A", `loop-${i}`));
      s.cancel(job);
      return job;
    });
    expect(loop.map((job) => s.get(job.id, "env", "A") !== null)).toEqual([false, false, false, true, true]);
    expect(s.get(kept.id, "env", "B")).toBe(kept);

    vi.setSystemTime(Date.now() + 29 * 60_000);
    expect(s.get(kept.id, "env", "B")).toBe(kept);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(s.get(kept.id, "env", "B")).toBeNull();
    expect(s.get(loop[4].id, "env", "A")).toBeNull();
  });
});

describe("sparring job API", () => {
  let app: FastifyInstance;
  const code = "function decide(){return {drive:0,turn:0,fire:false}}";
  const jobs = "/api/strategies/sparring/jobs";
  const from = (ip: string) => ({ "x-forwarded-for": ip });

  beforeAll(async () => {
    app = await createServer(":memory:", { watchdogIntervalMs: 0 }, { sparring: { localSlots: 2, jobsPerPrincipal: 2 } });
  });

  afterAll(async () => {
    await app.close();
  });

  it("accepts a job, long-polls it to its report and keeps it to its client and environment", async () => {
    const created = await app.inject({
      method: "POST", url: jobs, headers: from("10.1.0.1"),
      payload: { code, opponentIds: ["builtin-target-dummy"], seeds: [101, 202], maxTicks: 120 }
    });
    expect(created.statusCode).toBe(202);
    const { job } = created.json();
    expect(job).toMatchObject({ id: expect.stringMatching(/^spar-/), queuePosition: 0, progress: { gamesDone: 0, gamesTotal: 4 } });
    expect(job.opponentIds).toEqual(["builtin-target-dummy"]);

    const env = (await app.inject({ method: "POST", url: "/api/env", payload: { blindMode: true } })).json().environment.id;
    expect((await app.inject({ url: `/api/env/${env}/strategies/sparring/jobs/${job.id}`, headers: from("10.1.0.1") })).statusCode).toBe(404);
    expect((await app.inject({ url: `${jobs}/${job.id}`, headers: from("10.1.0.2") })).statusCode).toBe(404);
    // Only the address the proxy saw counts, not one the client wrote in front of it.
    expect((await app.inject({ url: `${jobs}/${job.id}`, headers: from("10.1.0.2, 10.1.0.1") })).statusCode).toBe(200);

    let view = job;
    for (let i = 0; i < 20 && view.status !== "succeeded"; i++) {
      view = (await app.inject({ url: `${jobs}/${job.id}?waitMs=25000`, headers: from("10.1.0.1") })).json().job;
    }
    expect(view).toMatchObject({ status: "succeeded", progress: { gamesDone: 4, gamesTotal: 4 }, error: null });
    expect(view.report).toMatchObject({ totalGames: 4, requestedGames: 4, truncated: false });
    expect((await app.inject({ method: "DELETE", url: `${jobs}/${job.id}`, headers: from("10.1.0.1") })).json().job.status).toBe("succeeded");
  });

  it("plays two fresh random seeds when a request names none, reports them, and plays the same games when they are named", async () => {
    // Cheap opponents only: a decision's CPU time sets its think ticks, so a heavier bot's games vary with host load.
    const body = { code, opponentIds: ["builtin-target-dummy"], selfPlay: true, maxTicks: 120 };
    const opponents = ["builtin-target-dummy", "sparring-self"];
    const spar = (payload: object) => app.inject({ method: "POST", url: "/api/strategies/sparring", headers: from("10.2.0.1"), payload });
    const games = (report: { matches: SparringMatchDiagnostic[] }) => report.matches.map((m) => [m.opponentId, m.seed, m.candidateSeat, m.outcome, m.ticks]);
    // Every opponent plays exactly the reported seeds.
    const seedsBy = (report: { matches: SparringMatchDiagnostic[] }, opponentId: string) =>
      [...new Set(report.matches.filter((m) => m.opponentId === opponentId).map((m) => m.seed))];

    const first = (await spar(body)).json().report;
    expect(first.seeds).toHaveLength(2);
    expect(new Set(first.seeds).size).toBe(2);
    for (const seed of first.seeds) expect(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 31, String(seed)).toBe(true);
    expect(first.seeds).not.toEqual([101, 202]);
    for (const id of opponents) expect(seedsBy(first, id), id).toEqual(first.seeds);
    expect((await spar(body)).json().report.seeds).not.toEqual(first.seeds);
    const named = (await spar({ ...body, seeds: first.seeds })).json().report;
    expect(named.seeds).toEqual(first.seeds);
    expect(games(named)).toEqual(games(first));

    // A job draws its seeds when it is created, shows them at once and reports them.
    const created = await app.inject({ method: "POST", url: jobs, headers: from("10.2.0.1"), payload: body });
    expect(created.statusCode, created.body).toBe(202);
    let view = created.json().job;
    expect(view.seeds).toHaveLength(2);
    expect(view.seeds).not.toEqual(first.seeds);
    for (let i = 0; i < 20 && view.status !== "succeeded"; i++) {
      view = (await app.inject({ url: `${jobs}/${view.id}?waitMs=25000`, headers: from("10.2.0.1") })).json().job;
    }
    expect(view.status).toBe("succeeded");
    expect(view.report.seeds).toEqual(view.seeds);
    for (const id of opponents) expect(seedsBy(view.report, id), id).toEqual(view.seeds);
    // 32 games and four validations, which a loaded host slows down.
  }, 60_000);

  it("rejects requests beyond the published limits and rival opponents in blind environments", async () => {
    const post = (payload: Record<string, unknown>, url = jobs) => app.inject({ method: "POST", url, payload: { code, ...payload } });
    const blockingRoute = "/api/strategies/sparring";
    expect((await post({ seeds: Array.from({ length: 21 }, (_, i) => i) })).statusCode).toBe(400);
    expect((await post({ seeds: [1, "2"] })).statusCode).toBe(400);
    expect((await post({ opponentIds: Array.from({ length: 17 }, () => "builtin-target-dummy") })).statusCode).toBe(400);
    for (const url of [jobs, blockingRoute]) {
      expect((await post({ opponentIds: [{ id: "builtin-target-dummy" }] }, url)).json()).toEqual({ error: "opponentIds must be strategy IDs (strings)." });
      for (const maxTicks of [60, 5_000, "600"]) expect((await post({ maxTicks }, url)).statusCode).toBe(400);
    }
    const huge = `${code}\n//${"x".repeat(64 * 1024)}`;
    expect((await post({ code: huge })).statusCode).toBe(413);
    expect((await post({ baselineCode: huge })).statusCode).toBe(413);
    // The blocking route answers an oversized source as before, with its validation report.
    const tooBig = await post({ code: huge }, blockingRoute);
    expect(tooBig.statusCode).toBe(422);
    expect(tooBig.json().report.stages[0].message).toMatch(/exceeds 65536 bytes/);

    const tooMany = await post({ seeds: Array.from({ length: 20 }, (_, i) => i), opponentIds: Array(10).fill("builtin-target-dummy"), selfPlay: true });
    expect(tooMany.json().error).toMatch(/at most 400 games/);
    // 20 seeds x 2 seats x 10 opponents is exactly the cap.
    const atCap = await post({ seeds: Array.from({ length: 20 }, (_, i) => i), opponentIds: Array(10).fill("builtin-target-dummy"), maxTicks: 120 });
    expect(atCap.statusCode).toBe(202);
    await app.inject({ method: "DELETE", url: `${jobs}/${atCap.json().job.id}` });

    const env = (await app.inject({ method: "POST", url: "/api/env", payload: { blindMode: true } })).json().environment.id;
    const spec = (await app.inject(`/api/env/${env}/games/classic/spec`)).json();
    const rival = (await app.inject({
      method: "POST", url: `/api/env/${env}/strategies`,
      payload: { name: "Rival", model: "m", promptVersion: spec.activePromptVersion, code }
    })).json().strategy;
    expect((await post({ opponentIds: [rival.id] }, `/api/env/${env}/strategies/sparring/jobs`)).statusCode).toBe(403);
    const inline = await post({ baselineCode: code, selfPlay: true, seeds: [5], maxTicks: 120 }, `/api/env/${env}/strategies/sparring/jobs`);
    expect(inline.statusCode).toBe(202);
    expect(inline.json().job.opponentIds).toEqual(["sparring-baseline", "sparring-self"]);
  });

  it("serves every public client's blocking sparring while another runs a 400-game job", async () => {
    // Fake games of 20 ms: a 400-game job would hold the slots for seconds.
    const server = await createServer(":memory:", { watchdogIntervalMs: 0 }, {
      sparring: {
        localSlots: 2,
        playGame: (_c, task) => new Promise((resolve) => setTimeout(() => resolve({
          diag: { opponentId: task.opp.id, opponentName: task.opp.name, seed: task.seed, candidateSeat: task.candidateSeat, outcome: "draw",
            ticks: 1, kills: 0, selfKilled: false, ricochetKills: 0, bouncesTriggered: 0, shotsFired: 0, faults: 0, avgTickMs: 0, maxTickMs: 0, summary: "" },
          durationMs: 20
        }), 20))
      }
    });
    try {
      const big = await server.inject({
        method: "POST", url: jobs, headers: from("10.2.0.1"),
        payload: { code, seeds: Array.from({ length: 20 }, (_, i) => i), opponentIds: Array(10).fill("builtin-target-dummy") }
      });
      expect(big.json().job.progress.gamesTotal).toBe(400);
      const started = Date.now();
      const [sameClient, otherClient] = await Promise.all(["10.2.0.1", "10.2.0.2"].map((ip) => server.inject({
        method: "POST", url: "/api/strategies/sparring", headers: from(ip), payload: { code, seeds: [101, 202], swapSeats: true }
      })));
      expect(sameClient.statusCode).toBe(200);
      expect(otherClient.statusCode).toBe(200);
      expect(otherClient.json().report).toMatchObject({ totalGames: 12, truncated: false });
      expect(Date.now() - started).toBeLessThan(10_000);
      const status = (await server.inject("/api/compute/status")).json().sparring;
      expect(status).toMatchObject({ runningJobs: 1, activePrincipals: 1 });
      expect(status.queueDepth).toBeGreaterThan(300);
    } finally {
      await server.close();
    }
  });

  it("answers a session over its limit with 429 and a full lane with 503, both with Retry-After", async () => {
    const held = await createServer(":memory:", { watchdogIntervalMs: 0 }, {
      sparring: {
        localSlots: 1, jobsPerPrincipal: 2, maxAsyncJobs: 3, maxSyncJobs: 1,
        playGame: () => new Promise(() => {})
      }
    });
    try {
      const post = (url: string, ip = "10.3.0.1") => held.inject({ method: "POST", url, headers: from(ip), payload: { code, seeds: [1], maxTicks: 120 } });
      expect((await post(jobs)).statusCode).toBe(202);
      expect((await post(jobs)).statusCode).toBe(202);
      const limited = await post(jobs);
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toBe("10");
      expect(limited.json()).toMatchObject({ retryAfterSec: 10, error: expect.stringMatching(/session/) });

      expect((await post(jobs, "10.3.0.2")).statusCode).toBe(202);
      const full = await post(jobs, "10.3.0.3");
      expect(full.statusCode).toBe(503);
      expect(full.headers["retry-after"]).toBe("15");

      // Jobs filled their lane, yet a blocking request still runs; a second one finds its lane full.
      const first = post("/api/strategies/sparring", "10.3.0.4");
      await vi.waitFor(async () => expect((await held.inject("/api/compute/status")).json().sparring.runningJobs).toBe(3));
      const blocked = await post("/api/strategies/sparring", "10.3.0.5");
      expect(blocked.statusCode).toBe(503);
      expect(blocked.headers["retry-after"]).toBe("15");
      expect(blocked.json()).toEqual({ error: expect.stringMatching(/^The server is busy/), retryAfterSec: 15 });

      const status = (await held.inject("/api/compute/status")).json().sparring;
      expect(status).toMatchObject({ localSlots: 1, busyLocalSlots: 1, activePrincipals: 3 });
      await held.close();
      expect((await first).statusCode).toBe(503);
    } finally {
      await held.close();
    }
  });

  it("cancels a queued job through DELETE", async () => {
    const created = (await app.inject({
      method: "POST", url: jobs, payload: { code, seeds: Array.from({ length: 20 }, (_, i) => i), opponentIds: ["builtin-target-dummy"] }
    })).json().job;
    const cancelled = await app.inject({ method: "DELETE", url: `${jobs}/${created.id}` });
    expect(cancelled.json().job).toMatchObject({ status: "cancelled" });
    expect(cancelled.json().job.progress.gamesDone).toBeLessThan(40);
    expect((await app.inject({ method: "DELETE", url: `${jobs}/spar-missing` })).statusCode).toBe(404);
  });
});
