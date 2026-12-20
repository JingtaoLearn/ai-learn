import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { StrategyRecord } from "../src/shared/types.js";
import type { SparringJob, SparringOutcome } from "../src/sandbox/sparring.js";
import { createServer } from "../src/server/index.js";
import { SparringRelay } from "../src/server/sparringRelay.js";
import { RemoteComputeWorker } from "../src/worker/remoteWorker.js";

const batch: Omit<SparringJob, "id"> = {
  code: "code",
  opponents: [{ id: "opp" } as StrategyRecord],
  options: { variant: "classic", seeds: [7], maxTicks: 120, budgetMs: 30_000, concurrency: 1 }
};
const remote = { ok: true, report: { totalGames: 2, ranOn: "remote" } } as unknown as SparringOutcome;

describe("sparring relay", () => {
  it("has nothing to dispatch to when no worker is waiting", () => {
    const r = new SparringRelay();
    expect(r.hasIdle()).toBe(false);
    expect(r.dispatch(batch)).toBeNull();
    expect(r.status()).toEqual({ idleRemoteSlots: 0, busyRemoteSlots: 0 });
  });

  it("hands a batch to a waiting worker, tells the scheduler it waits, and returns the outcome", async () => {
    const r = new SparringRelay();
    const onIdle = vi.fn();
    r.onIdle = onIdle;
    const claim = r.claim("w1", new AbortController().signal);
    expect(onIdle).toHaveBeenCalledOnce();
    expect(r.hasIdle()).toBe(true);

    const run = r.dispatch(batch)!;
    const job = (await claim)!;
    expect(job).toMatchObject(batch);
    expect(r.status()).toEqual({ idleRemoteSlots: 0, busyRemoteSlots: 1 });

    expect(r.complete(job.id, "w2", remote)).toBe(false);
    expect(r.complete(job.id, "w1", remote, undefined, 1234)).toBe(true);
    await expect(run).resolves.toEqual({ outcome: remote, elapsedMs: 1234 });
    expect(r.status()).toEqual({ idleRemoteSlots: 0, busyRemoteSlots: 0 });
  });

  it("skips and does not count as idle a worker that is running a tournament", async () => {
    let tournament = true;
    const r = new SparringRelay({ workerBusy: (id) => tournament && id === "busy" });
    const busy = r.claim("busy", new AbortController().signal);
    expect(r.hasIdle()).toBe(false);
    expect(r.status().idleRemoteSlots).toBe(0);
    expect(r.dispatch(batch)).toBeNull();

    const free = r.claim("free", new AbortController().signal);
    const run = r.dispatch(batch)!;
    const job = (await free)!;
    r.complete(job.id, "free", remote);
    await expect(run).resolves.toEqual({ outcome: remote, elapsedMs: undefined });
    expect(r.status().idleRemoteSlots).toBe(0);
    tournament = false;
    expect(r.status().idleRemoteSlots).toBe(1);
    r.close();
    await expect(busy).resolves.toBeNull();
  });

  it("hands the batch back when the worker reports an error, sends a malformed outcome, stops pinging or overruns its cap", async () => {
    const r = new SparringRelay({ lostAfterMs: 40 });
    for (const finish of [
      (id: string) => r.complete(id, "w1", undefined, "worker crashed"),
      (id: string) => r.complete(id, "w1", { ok: true }),
      () => undefined,
      // Keeps pinging, never finishes.
      (id: string) => { const t = setInterval(() => r.ping(id, "w1") ?? clearInterval(t), 10); }
    ]) {
      const claim = r.claim("w1", new AbortController().signal);
      const run = r.dispatch(batch, undefined, 200)!;
      finish((await claim)!.id);
      await expect(run).resolves.toBeNull();
    }
    expect(r.status().busyRemoteSlots).toBe(0);
  });

  it("keeps a pinging worker alive and forwards a stopped job as a cancel", async () => {
    // Pings every 100 ms against a 1 s loss window: wide enough for a loaded CI host.
    const r = new SparringRelay({ lostAfterMs: 1_000 });
    const stop = new AbortController();
    const claim = r.claim("w1", new AbortController().signal);
    const run = r.dispatch(batch, stop.signal)!;
    const { id } = (await claim)!;

    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(r.ping(id, "w1")).toEqual({ cancel: false });
    }
    expect(r.ping(id, "w2")).toBeNull();
    stop.abort();
    expect(r.ping(id, "w1")).toEqual({ cancel: true });
    r.complete(id, "w1", remote);
    await expect(run).resolves.toEqual({ outcome: remote, elapsedMs: undefined });
  });

  it("drops a claim whose connection closes or whose hold expires", async () => {
    const r = new SparringRelay({ claimHoldMs: 20 });
    const gone = new AbortController();
    const closed = r.claim("w1", gone.signal);
    const expired = r.claim("w2", new AbortController().signal);
    expect(r.status().idleRemoteSlots).toBe(2);
    gone.abort();
    await expect(closed).resolves.toBeNull();
    await expect(expired).resolves.toBeNull();
    expect(r.status().idleRemoteSlots).toBe(0);
  });
});

describe("sparring offload through a remote worker", () => {
  let app: FastifyInstance;
  let baseUrl = "";

  const token = "test-worker-token".padEnd(32, "-");
  const code = "function decide(){return {drive:0,turn:0,fire:false}}";

  beforeAll(async () => {
    vi.stubEnv("COMPUTE_WORKER_TOKEN", token);
    app = await createServer(":memory:", { watchdogIntervalMs: 0 }, { sparring: { localSlots: 1 } });
    vi.unstubAllEnvs();
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => vi.unstubAllEnvs());

  const status = async () => (await app.inject({ method: "GET", url: "/api/compute/status" })).json().sparring;
  const auth = { authorization: `Bearer ${token}` };

  it("runs a sparring request on the worker that is waiting for one", async () => {
    const worker = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "feng-learn", token });
    const served = worker.serveSparringOnce();
    await vi.waitFor(async () => expect((await status()).idleRemoteSlots).toBe(1));

    const res = await app.inject({
      method: "POST",
      url: "/api/strategies/sparring",
      payload: { code, opponentIds: ["builtin-target-dummy"], seeds: [101], maxTicks: 120 }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().report).toMatchObject({ totalGames: 2, requestedGames: 2, truncated: false });
    await expect(served).resolves.toBe(true);
    expect(await status()).toMatchObject({ idleRemoteSlots: 0, busyRemoteSlots: 0, remoteRuns: 2, localRuns: 0, remoteFallbacks: 0 });
  });

  it("plays a failed remote batch here and still returns every game", async () => {
    const before = await status();
    // A raw worker that takes the batch and reports an error, as a crashing worker would.
    const claim = fetch(`${baseUrl}/api/compute/sparring/claim`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ workerId: "flaky" })
    }).then((r) => r.json() as Promise<{ job: SparringJob }>);
    await vi.waitFor(async () => expect((await status()).idleRemoteSlots).toBe(1));

    const spar = app.inject({
      method: "POST",
      url: "/api/strategies/sparring",
      payload: { code, opponentIds: ["builtin-target-dummy"], seeds: [101], maxTicks: 120 }
    });
    const { job } = await claim;
    expect(job.options).toMatchObject({ seeds: [101], swapSeats: true, concurrency: 1, validation: { valid: true } });
    expect(job.options.budgetMs).toBeGreaterThan(0);
    const result = await app.inject({
      method: "POST", url: `/api/compute/sparring/${job.id}/result`, headers: auth, payload: { workerId: "flaky", error: "crashed" }
    });
    expect(result.statusCode).toBe(200);

    const res = await spar;
    expect(res.statusCode).toBe(200);
    expect(res.json().report).toMatchObject({ totalGames: 2, truncated: false });
    expect(await status()).toMatchObject({
      remoteFallbacks: before.remoteFallbacks + 2, localRuns: before.localRuns + 2, remoteRuns: before.remoteRuns
    });
  });

  it("rejects worker calls without the token or a worker id", async () => {
    const anonymous = await app.inject({ method: "POST", url: "/api/compute/sparring/claim", payload: { workerId: "w" } });
    expect(anonymous.statusCode).toBe(401);
    const noId = await app.inject({ method: "POST", url: "/api/compute/sparring/claim", headers: auth, payload: {} });
    expect(noId.statusCode).toBe(400);
    const ping = await app.inject({ method: "POST", url: "/api/compute/sparring/none/ping", headers: auth, payload: { workerId: "w" } });
    expect(ping.statusCode).toBe(404);
  });

  it("never hands sparring jobs out on a server without a worker token", async () => {
    const open = await createServer(":memory:", { watchdogIntervalMs: 0 });
    try {
      const res = await open.inject({ method: "POST", url: "/api/compute/sparring/claim", payload: { workerId: "w" } });
      expect(res.statusCode).toBe(404);
      expect((await open.inject({ method: "GET", url: "/api/compute/status" })).json().sparring.idleRemoteSlots).toBe(0);
    } finally {
      await open.close();
    }
  });
});
