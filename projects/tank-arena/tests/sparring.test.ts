import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatchReplay, StrategyRecord } from "../src/shared/types.js";

const calls: Array<{ signal?: AbortSignal; threadClass?: string; release: () => void }> = [];
// Calls beyond the worker slots wait in the queue, where the signal can still cancel them.
let workerSlots = 2;

vi.mock("../src/sandbox/runner.js", () => ({
  runMatch: (_strategies: StrategyRecord[], _seed: number, _maxTicks: number, signal?: AbortSignal, threadClass?: string) =>
    new Promise<{ replay: MatchReplay; durationMs: number }>((resolve, reject) => {
      const participant = { faults: 0, avgTickMs: 1, maxTickMs: 1 };
      const replay = { variant: "classic", participants: [participant, participant], outcome: "draw", winnerSeat: null, frames: [], totalTicks: 100 };
      const onAbort = () => reject(new DOMException("Match was cancelled before it started.", "AbortError"));
      if (calls.length >= workerSlots) signal?.addEventListener("abort", onAbort, { once: true });
      calls.push({
        signal,
        threadClass,
        release: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve({ replay: replay as unknown as MatchReplay, durationMs: 1 });
        }
      });
    })
}));

const { runSparring } = await import("../src/sandbox/sparring.js");

const code = "function decide(){return {drive:0,turn:0,fire:false}}";
const idle = { id: "idle", name: "idle", code, codeHash: "idle", gameVariant: "classic" } as StrategyRecord;
const until = async (cond: () => boolean) => {
  while (!cond()) await new Promise((r) => setTimeout(r, 1));
};

describe("sparring time budget", () => {
  afterEach(() => {
    calls.length = 0;
    workerSlots = 2;
  });

  it("finishes games already running, cancels queued ones and reports the partial sample when the caller leaves", async () => {
    const caller = new AbortController();
    const run = runSparring(code, [idle], { seeds: [1, 2, 3], swapSeats: true, concurrency: 2, signal: caller.signal });
    await until(() => calls.length === 2);
    calls[0].release();
    await until(() => calls.length === 3);
    caller.abort();
    calls[1].release();
    const res = await run;
    expect(res.ok && res.report).toMatchObject({ totalGames: 2, requestedGames: 6, truncated: true, stopReason: "client_closed" });
    expect(res.ok && res.report.matches).toHaveLength(2);
    expect(calls.map((c) => c.threadClass)).toEqual(["sparring", "sparring", "sparring"]);
  });

  it("starts no game after the deadline", async () => {
    workerSlots = 1;
    const deadlineMs = Date.now() + 2_000;
    const run = runSparring(code, [idle], { seeds: [1, 2], swapSeats: false, concurrency: 1, deadlineMs });
    await until(() => calls.length === 1);
    await until(() => Date.now() > deadlineMs);
    calls[0].release();
    const res = await run;
    expect(res.ok && res.report).toMatchObject({ totalGames: 1, requestedGames: 2, truncated: true, stopReason: "time_budget" });
    expect(calls).toHaveLength(1);
  });
});
