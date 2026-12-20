import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { BUILTIN_STRATEGIES } from "../src/builtins/strategies.js";
import { compactReplayForStorage } from "../src/engine/hydrateReplay.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { createFullReplayRenderer, renderFullReplay } from "../src/server/replayRender.js";
import { createServer } from "../src/server/index.js";
import { WorkQueue } from "../src/server/workQueue.js";
import type { MatchSummary } from "../src/shared/types.js";

function gated() {
  const gates: Array<() => void> = [];
  const task = (value: string) => () => new Promise<string>((resolve) => gates.push(() => resolve(value)));
  return { gates, task };
}

async function until(cond: () => boolean) {
  while (!cond()) await new Promise((r) => setTimeout(r, 1));
}

describe("work queue", () => {
  it("runs a bounded number of tasks, shares identical ones and refuses beyond the queue with a retry hint", async () => {
    const q = new WorkQueue<string>({ concurrency: 1, maxQueued: 1, maxWaitMs: 60_000, estimateMs: 2_000, perOwner: 10, busyText: "testing", workText: "tests" });
    const { gates, task } = gated();
    const a = q.run("a", task("A"), "c");
    const b = q.run("b", task("B"), "c");
    const sameB = q.run("b", task("never runs"), "c");
    // One running, one queued: the next waits about two estimates.
    await expect(q.run("c", task("C"), "c")).rejects.toMatchObject({
      statusCode: 503, retryAfterSec: 4, message: "The server is busy testing. Retry in 4 s."
    });
    expect(q.status()).toEqual({ running: 1, queued: 1 });
    await until(() => gates.length === 1);
    gates[0]();
    expect(await a).toBe("A");
    await until(() => gates.length === 2);
    gates[1]();
    expect(await Promise.all([b, sameB])).toEqual(["B", "B"]);
    expect(gates).toHaveLength(2);
  });

  it("drops a queued task once every caller left, but finishes a started one", async () => {
    const q = new WorkQueue<string>({ concurrency: 1, maxQueued: 4, maxWaitMs: 60_000, estimateMs: 10, perOwner: 10, busyText: "testing", workText: "tests" });
    const { gates, task } = gated();
    const running = new AbortController();
    const first = q.run("a", task("A"), "c", running.signal);
    const left = new AbortController();
    const second = q.run("b", task("B"), "c", left.signal);
    left.abort();
    running.abort();
    await expect(second).rejects.toBeDefined();
    await expect(first).rejects.toBeDefined();
    expect(q.status()).toEqual({ running: 1, queued: 0 });
    await until(() => gates.length === 1);
    gates[0]();
    await until(() => q.status().running === 0);
    expect(gates).toHaveLength(1);
  });

  it("refuses work whose estimated wait is too long even when the queue has room", async () => {
    const q = new WorkQueue<string>({ concurrency: 1, maxQueued: 10, maxWaitMs: 1_000, estimateMs: 2_000, perOwner: 10, busyText: "testing", workText: "tests" });
    const { gates, task } = gated();
    const a = q.run("a", task("A"), "c");
    await expect(q.run("b", task("B"), "c")).rejects.toMatchObject({ retryAfterSec: 2 });
    await until(() => gates.length === 1);
    gates[0]();
    await a;
  });

  it("keeps each session to its share and lets anyone join a run already queued", async () => {
    const q = new WorkQueue<string>({ concurrency: 1, maxQueued: 10, maxWaitMs: 60_000, estimateMs: 10, perOwner: 1, busyText: "testing", workText: "tests" });
    const { gates, task } = gated();
    const mine = q.run("a", task("A"), "seat-1");
    await expect(q.run("b", task("B"), "seat-1")).rejects.toMatchObject({
      statusCode: 429, message: expect.stringMatching(/^This session already has 1 tests waiting/)
    });
    const theirs = q.run("b", task("B"), "seat-2");
    const joined = q.run("a", task("never runs"), "seat-2");
    await until(() => gates.length === 1);
    gates[0]();
    expect(await Promise.all([mine, joined])).toEqual(["A", "A"]);
    // Its run finished, so the session may ask again.
    const again = q.run("c", task("C"), "seat-1");
    await until(() => gates.length === 2);
    gates[1]();
    await until(() => gates.length === 3);
    gates[2]();
    expect(await Promise.all([theirs, again])).toEqual(["B", "C"]);
  });
});

describe("full replay rendering", () => {
  const [a, b] = BUILTIN_STRATEGIES;
  const { replay } = executeMatchInProcess([a, b], 101, 300);
  const stored = JSON.stringify(compactReplayForStorage(replay));
  const summary = { id: "match-1", totalTicks: replay.totalTicks } as MatchSummary;

  it("renders a match once, serves identity clients the same JSON and renders again once highlights arrive", async () => {
    const render = createFullReplayRenderer({ concurrency: 1, maxQueued: 4 });
    let loads = 0;
    const load = () => {
      loads++;
      return stored;
    };
    const inline = renderFullReplay({ summary, replay: JSON.parse(stored), acceptsGzip: false });
    const zipped = await render(summary, load, true, "c");
    const plain = await render(summary, load, false, "c");
    expect(loads).toBe(1);
    expect(zipped.gzip).toBe(true);
    expect(zlib.gunzipSync(zipped.body).toString()).toBe(inline.body);
    expect(plain.gzip).toBe(false);
    expect(Buffer.from(plain.body).toString()).toBe(inline.body);

    await render({ ...summary, highlights: { ricochetKills: 0, selfKills: 0, zoneKills: 0, bounces: 0, shots: 0 } }, load, true, "c");
    expect(loads).toBe(2);
    expect(render.status()).toMatchObject({ running: 0, queued: 0, cache: { entries: 2 } });
  });

  it("evicts the least recently used replay beyond the byte budget", async () => {
    const zippedBytes = (await createFullReplayRenderer()(summary, () => stored, true, "c")).body.length;
    const render = createFullReplayRenderer({ cacheBytes: zippedBytes * 8 + 1 });
    let loads = 0;
    const load = () => {
      loads++;
      return stored;
    };
    for (let i = 0; i < 10; i++) await render({ ...summary, id: `m${i}` }, load, true, "c");
    expect(render.status().cache.entries).toBe(8);
    await render({ ...summary, id: "m9" }, load, true, "c");
    expect(loads).toBe(10);
    await render({ ...summary, id: "m0" }, load, true, "c");
    expect(loads).toBe(11);
  });
});

describe("replay route", () => {
  it("splices the stored compact replay into the response and renders the full one", async () => {
    const app = await createServer(":memory:", { watchdogIntervalMs: 0 });
    try {
      const played = await app.inject({
        method: "POST", url: "/api/matches", payload: { strategyIds: ["builtin-target-dummy", "builtin-chaser-bot"], seed: 7, maxTicks: 300 }
      });
      const { summary, replay } = played.json();
      const compact = await app.inject({ url: `/api/matches/${summary.id}?compact=1`, headers: { "accept-encoding": "gzip" } });
      expect(compact.headers["content-encoding"]).toBe(compact.rawPayload.length < 16384 ? undefined : "gzip");
      const body = JSON.parse(compact.headers["content-encoding"] ? zlib.gunzipSync(compact.rawPayload).toString() : compact.body);
      expect(body).toEqual({ summary, replay: compactReplayForStorage(replay) });

      const full = await app.inject({ url: `/api/matches/${summary.id}` });
      expect(full.headers["content-type"]).toMatch(/application\/json/);
      expect(full.json().replay.frames).toHaveLength(replay.frames.length);
      expect((await app.inject(`/api/env/public/matches/match-missing`)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
