import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { StrategyRecord } from "../src/shared/types.js";
import type { SparringOutcome } from "../src/sandbox/sparring.js";
import { createServer } from "../src/server/index.js";
import { SparringRelay } from "../src/server/sparringRelay.js";
import { RemoteComputeWorker } from "../src/worker/remoteWorker.js";

const opponents = [{ id: "opp" } as StrategyRecord];
const remote = { ok: true, report: { totalGames: 2, ranOn: "remote" } } as unknown as SparringOutcome;
const local = { ok: true, report: { totalGames: 2, ranOn: "local" } } as unknown as SparringOutcome;

function relay(options: { lostAfterMs?: number; claimHoldMs?: number; workerBusy?: (id: string) => boolean } = {}) {
  const runLocal = vi.fn(async () => local);
  return { relay: new SparringRelay({ runLocal, ...options }), runLocal };
}

describe("sparring relay", () => {
  it("runs locally when no worker is waiting", async () => {
    const { relay: r, runLocal } = relay();
    await expect(r.run("code", opponents, {})).resolves.toBe(local);
    expect(runLocal).toHaveBeenCalledOnce();
    expect(r.status()).toEqual({ idleRemoteSlots: 0, remoteRuns: 0, localRuns: 1, remoteFallbacks: 0 });
  });

  it("hands a request to a waiting worker with the remaining budget and returns its outcome", async () => {
    const { relay: r, runLocal } = relay();
    const claim = r.claim("w1", new AbortController().signal);
    expect(r.status().idleRemoteSlots).toBe(1);

    const run = r.run("code", opponents, { variant: "classic", seeds: [7], maxTicks: 120, deadlineMs: Date.now() + 30_000 });
    const job = (await claim)!;
    expect(job).toMatchObject({ code: "code", opponents, options: { variant: "classic", seeds: [7], maxTicks: 120 } });
    expect(job.options.budgetMs).toBeGreaterThan(29_000);
    expect(job.options.budgetMs).toBeLessThanOrEqual(30_000);

    expect(r.complete(job.id, "w2", remote)).toBe(false);
    expect(r.complete(job.id, "w1", remote)).toBe(true);
    await expect(run).resolves.toBe(remote);
    expect(runLocal).not.toHaveBeenCalled();
    expect(r.status()).toEqual({ idleRemoteSlots: 0, remoteRuns: 1, localRuns: 0, remoteFallbacks: 0 });
  });

  it("skips a worker that is running a tournament and a caller that already left", async () => {
    const { relay: r, runLocal } = relay({ workerBusy: (id) => id === "busy" });
    const busy = r.claim("busy", new AbortController().signal);
    const free = r.claim("free", new AbortController().signal);
    const gone = new AbortController();
    gone.abort();
    await expect(r.run("code", opponents, { signal: gone.signal })).resolves.toBe(local);
    expect(r.status().idleRemoteSlots).toBe(2);

    const run = r.run("code", opponents, {});
    const job = (await free)!;
    r.complete(job.id, "free", remote);
    await expect(run).resolves.toBe(remote);
    expect(runLocal).toHaveBeenCalledOnce();
    expect(r.status()).toMatchObject({ idleRemoteSlots: 1, remoteRuns: 1, localRuns: 1 });
    r.close();
    await expect(busy).resolves.toBeNull();
  });

  it("reruns locally when the worker reports an error, sends a malformed outcome or stops pinging", async () => {
    const { relay: r, runLocal } = relay({ lostAfterMs: 40 });
    for (const finish of [
      (id: string) => r.complete(id, "w1", undefined, "worker crashed"),
      (id: string) => r.complete(id, "w1", { ok: true }),
      () => undefined
    ]) {
      const claim = r.claim("w1", new AbortController().signal);
      const run = r.run("code", opponents, {});
      finish((await claim)!.id);
      await expect(run).resolves.toBe(local);
    }
    expect(runLocal).toHaveBeenCalledTimes(3);
    expect(r.status()).toEqual({ idleRemoteSlots: 0, remoteRuns: 0, localRuns: 3, remoteFallbacks: 3 });
  });

  it("keeps a pinging worker alive and forwards a dropped caller as a cancel", async () => {
    // Pings every 100 ms against a 1 s loss window: wide enough for a loaded CI host.
    const { relay: r, runLocal } = relay({ lostAfterMs: 1_000 });
    const caller = new AbortController();
    const claim = r.claim("w1", new AbortController().signal);
    const run = r.run("code", opponents, { signal: caller.signal });
    const { id } = (await claim)!;

    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(r.ping(id, "w1")).toEqual({ cancel: false });
    }
    expect(r.ping(id, "w2")).toBeNull();
    caller.abort();
    expect(r.ping(id, "w1")).toEqual({ cancel: true });
    r.complete(id, "w1", remote);
    await expect(run).resolves.toBe(remote);
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("drops a claim whose connection closes or whose hold expires", async () => {
    const { relay: r } = relay({ claimHoldMs: 20 });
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

  beforeAll(async () => {
    vi.stubEnv("COMPUTE_WORKER_TOKEN", token);
    app = await createServer(":memory:", { watchdogIntervalMs: 0 });
    vi.unstubAllEnvs();
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => vi.unstubAllEnvs());

  const status = async () => (await app.inject({ method: "GET", url: "/api/compute/status" })).json().sparring;

  it("runs a sparring request on the worker that is waiting for one", async () => {
    const worker = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "feng-learn", token });
    const served = worker.serveSparringOnce();
    await vi.waitFor(async () => expect((await status()).idleRemoteSlots).toBe(1));

    const res = await app.inject({
      method: "POST",
      url: "/api/strategies/sparring",
      payload: {
        code: "function decide(){return {drive:0,turn:0,fire:false}}",
        opponentIds: ["builtin-target-dummy"],
        seeds: [101],
        maxTicks: 120
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().report).toMatchObject({ totalGames: 2, requestedGames: 2, truncated: false });
    await expect(served).resolves.toBe(true);
    expect(await status()).toEqual({ idleRemoteSlots: 0, remoteRuns: 1, localRuns: 0, remoteFallbacks: 0 });
  });

  it("rejects worker calls without the token or a worker id", async () => {
    const auth = { authorization: `Bearer ${token}` };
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
