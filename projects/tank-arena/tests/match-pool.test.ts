import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compactReplayForStorage } from "../src/engine/hydrateReplay.js";
import { setCpuNormalizationScaleForTest, setThreadCpuClockForTest } from "../src/sandbox/cpuCalibration.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import type { MatchWorkerPool as Pool } from "../src/sandbox/matchPool.js";
import { executeTacticalMatchInProcess } from "../src/sandbox/tacticalRunner.js";
import { renderFullReplay } from "../src/server/replayRender.js";
import type { StrategyRecord } from "../src/shared/types.js";
import { busySeat, killBusiestSeat, seatProcessCpuMs, seatsExit } from "./seatProcesses.js";

// Source imports under Vitest use the in-process fallback, so these run the compiled worker-thread pool.
const outDir = `dist/pool-hardening-${crypto.randomUUID()}`;
let pool: Pool;

function strat(id: string, code: string): StrategyRecord {
  return {
    id, envId: "public", gameVariant: "classic", name: id, version: "1", model: "test", author: "test",
    agentHarness: "test", promptVersion: "v1", parentStrategyId: null, iterationRound: 1, basedOnTournamentId: null,
    iterationNotes: "", description: "", code, codeHash: `${id}-${code.length}`, isBuiltin: false,
    validation: { valid: true, codeHash: id, byteLength: 0, stages: [], metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] } },
    createdAt: new Date().toISOString()
  };
}

const idle = strat("idle", "function decide() { return { drive: 0, turn: 0, fire: false }; }");
const idle2 = strat("idle-2", "function decide() { return { drive: 0.1, turn: 0, fire: false }; }");
const hostile = (id: string, body: string, prelude = "") => strat(id, `${prelude}
  let calls = 0;
  function decide(state, memory) {
    if (++calls > 3) { ${body} }
    return { drive: 0, turn: 0, fire: false };
  }`);

describe("compiled match worker pool", () => {
  beforeAll(async () => {
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.json", "--noCheck", "--outDir", outDir]);
    const url = new URL(`../${outDir}/sandbox/matchPool.js`, import.meta.url);
    const { MatchWorkerPool } = await import(/* @vite-ignore */ url.href);
    pool = new MatchWorkerPool(2);
  }, 60_000);

  afterAll(async () => {
    await pool?.close();
    rmSync(outDir, { recursive: true, force: true });
  });

  it("leaves no promise job running on the worker after a match", async () => {
    const wedge = hostile("microtask-loop", "Promise.resolve().then(() => { for (;;) {} });");
    const first = await pool.runMatch([wedge, idle], 101, 200);
    const next = await pool.runMatch([idle, idle2], 202, 60);
    expect(next.replay.totalTicks).toBe(60);
    expect(first.replay.participants[0].disqualifiedReason).toMatch(/timed out/);
  }, 90_000);

  it("finishes the match when a strategy's error toString loops", async () => {
    const wedge = hostile("tostring-loop", `Error.prototype.toString = function () { for (;;) {} }; throw new Error("x");`);
    const { replay } = await pool.runMatch([wedge, idle], 101, 60);
    expect(replay.participants[0].disqualifiedReason).toBe("Error: x");
  }, 90_000);

  it("finishes the match when a strategy's __argJson setter loops", async () => {
    const wedge = hostile("setter-loop", `Object.defineProperty(realm, "__argJson", { get() { return "{}"; }, set() { for (;;) {} } });`, "const realm = this;");
    const { replay } = await pool.runMatch([wedge, idle], 101, 60);
    expect(replay.participants[0].faults).toBeGreaterThan(0);
  }, 90_000);

  it("disqualifies a strategy that burns its CPU budget on timeouts before the pool's hard timeout", async () => {
    const burner = hostile("cpu-burner", "if (calls % 3 !== 0) for (;;) {}");
    const { replay } = await pool.runMatch([burner, idle], 101, 200);
    expect(replay.participants[0].disqualifiedReason).toMatch(/CPU budget/);
  }, 90_000);

  it("faults a strategy that tries to sleep instead of letting it block the worker", async () => {
    const sleeper = hostile("sleeper", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 160);");
    const { replay } = await pool.runMatch([sleeper, idle], 101, 200);
    expect(replay.participants[0].disqualifiedReason).toMatch(/not a function/);
  }, 90_000);

  const spin = "const until = Date.now() + 150; while (Date.now() < until) {}";
  // On Linux, V8's last collections near the limit and a piped crash dump can outlast the kill deadline.
  const orKilled = process.platform === "linux" ? String.raw`|No answer from the strategy's process within \d+ ms: .*` : "";

  it.each([
    ["exhausts its heap", "const hog = memory.hog ||= []; for (;;) hog.push(new Array(1e6).fill(1.5));", new RegExp(String.raw`^(Strategy exhausted its 128 MB heap\.` + orKilled + ")$")],
    ["makes one allocation larger than its heap", "memory.huge = new Array(3e7).fill(1.5);", new RegExp(String.raw`^(Strategy exhausted its 128 MB heap\.` + orKilled + ")$")],
    ["crashes", spin, new RegExp(String.raw`^(Strategy's process crashed \(signal SIGSEGV\)\.` + orKilled + ")$")]
  ])("disqualifies only a seat whose process %s, and that match and a concurrent one finish", async (label, body, reason) => {
    const crashes = label === "crashes";
    // Windows has no SIGSEGV to send.
    if (crashes && process.platform !== "linux") return;
    const [{ replay }, concurrent] = await Promise.all([
      pool.runMatch([idle, hostile(`seat-${label}`, body)], 101, crashes ? 2400 : 60),
      pool.runMatch([idle2, idle], 202, 60),
      crashes ? killBusiestSeat("SIGSEGV") : null
    ]);
    expect(replay.participants[1].disqualifiedReason).toMatch(reason);
    expect(replay.actionTape!.faults).toEqual([expect.objectContaining({ seat: 1, disqualified: true })]);
    expect(replay.participants[0]).toMatchObject({ faults: 0, disqualifiedReason: undefined });
    expect(replay.winnerSeat).toBe(0);
    expect(concurrent.replay.totalTicks).toBe(60);
    expect((await pool.runMatch([idle, idle2], 303, 60)).replay.totalTicks).toBe(60);
  }, 90_000);

  it("fails a match whose seat the host kills, as a host fault, and a concurrent one finishes", async () => {
    const [killed, concurrent] = await Promise.allSettled([
      pool.runMatch([idle, hostile("host-killed", spin)], 101, 2400),
      pool.runMatch([idle2, idle], 202, 60),
      killBusiestSeat("SIGKILL")
    ]);
    expect(killed).toMatchObject({
      status: "rejected",
      reason: { name: "SeatHostFaultError", message: expect.stringMatching(/^The host ended the strategy's process \((signal SIGKILL|exit code \d+)\)\.$/) }
    });
    expect(concurrent).toMatchObject({ status: "fulfilled", value: { replay: { totalTicks: 60 } } });
  }, 90_000);

  it("ends its seat processes when it closes, idle ones and those of a match thread it terminates mid-match", async () => {
    const url = new URL(`../${outDir}/sandbox/matchPool.js`, import.meta.url);
    const { MatchWorkerPool } = await import(/* @vite-ignore */ url.href);
    const closing: Pool = new MatchWorkerPool(2);
    const before = await seatProcessCpuMs();
    // Two match threads, each left with two idle seats; then one of them plays a long match on its own.
    await Promise.all([closing.runMatch([idle, idle2], 101, 30), closing.runMatch([idle2, idle], 202, 30)]);
    const running = closing.runMatch([idle, hostile("closed-mid-match", spin)], 303, 2400);
    running.catch(() => {});
    const busy = await busySeat();
    const seats = [...(await seatProcessCpuMs()).keys()].filter((pid) => !before.has(pid));
    expect(seats).toContain(busy);
    expect(seats.length).toBeGreaterThanOrEqual(4);
    await closing.close();
    await expect(running).rejects.toThrow(/closed/i);
    await seatsExit(seats);
  }, 90_000);

  it("seeds Math.random in match threads as the in-process runner does", async () => {
    const random = strat("random", `function decide() { return { drive: Math.random() * 2 - 1, turn: Math.random() * 2 - 1, fire: Math.random() < 0.1 }; }`);
    const twin = strat("random-twin", random.code);
    // At the lowest scale a coarse (Windows) clock step still charges one tick, so only Math.random can vary.
    const calibration = await import(/* @vite-ignore */ new URL(`../${outDir}/sandbox/cpuCalibration.js`, import.meta.url).href);
    calibration.setCpuNormalizationScaleForTest(calibration.MIN_CPU_SCALE);
    setThreadCpuClockForTest(() => 0);
    setCpuNormalizationScaleForTest(1);
    try {
      const viaWorker = await pool.runMatch([random, twin], 101, 120);
      expect(viaWorker.replay.actionTape).toEqual(executeMatchInProcess([random, twin], 101, 120).replay.actionTape);
      expect((await pool.runMatch([random, twin], 101, 120)).replay.actionTape).toEqual(viaWorker.replay.actionTape);
    } finally {
      setThreadCpuClockForTest(null);
      setCpuNormalizationScaleForTest(null);
      calibration.setCpuNormalizationScaleForTest(null);
    }
  }, 60_000);

  it("charges match threads with the scale their process measured", async () => {
    // Fixed work of more than one 15.6 ms Windows clock step, so every decision reads above zero.
    const busy = strat("busy", `function decide() { let x = 0; for (let i = 0; i < 3e7; i++) x += i % 7; return { drive: x > 0 ? 0 : 1, turn: 0, fire: false }; }`);
    const calibration = await import(/* @vite-ignore */ new URL(`../${outDir}/sandbox/cpuCalibration.js`, import.meta.url).href);
    const peak = async (scale: number) => {
      calibration.setCpuNormalizationScaleForTest(scale);
      return (await pool.runMatch([busy, idle], 101, 30)).replay.participants[0].maxTickMs;
    };
    try {
      expect(await peak(calibration.MAX_CPU_SCALE)).toBeGreaterThan(4 * await peak(calibration.MIN_CPU_SCALE));
    } finally {
      calibration.setCpuNormalizationScaleForTest(null);
    }
  }, 60_000);

  it("renders a full replay in a worker byte-for-byte like the inline path", async () => {
    const squad = "function decideSquad(s) { const a = {}; for (const t of s.allies) a[t.id] = { drive: 0, turn: 0.2, turretTurn: 0.3, fire: false }; return a; }";
    const teams = [0, 1].map((i) => ({ ...strat(`squad-${i}`, squad), gameVariant: "tactical-fog" as const }));
    const { replay } = executeTacticalMatchInProcess(teams, 101, 600);
    const summary = { id: "m1", totalTicks: replay.totalTicks };
    const url = new URL(`../${outDir}/server/replayRender.js`, import.meta.url);
    const { createFullReplayRenderer } = await import(/* @vite-ignore */ url.href);
    const render = createFullReplayRenderer();
    const stored = JSON.stringify(compactReplayForStorage(replay));
    for (const acceptsGzip of [false, true]) {
      const viaWorker = await render(summary, () => stored, acceptsGzip, "test");
      const inline = renderFullReplay({ summary, replay: JSON.parse(stored), acceptsGzip });
      expect(viaWorker.gzip).toBe(inline.gzip);
      expect(Buffer.from(viaWorker.body).equals(Buffer.from(inline.body))).toBe(true);
    }
  }, 60_000);

  it("serves analysis and replays of a database file from workers, refusing work beyond their queues", async () => {
    const url = new URL(`../${outDir}/server/index.js`, import.meta.url);
    const { createServer } = await import(/* @vite-ignore */ url.href);
    const dir = mkdtempSync(path.join(os.tmpdir(), "tank-offthread-"));
    const app = await createServer(path.join(dir, "arena.db"), { watchdogIntervalMs: 0 }, {
      replays: { concurrency: 1, maxQueued: 0 }, analysis: { concurrency: 1, maxQueued: 0 }
    });
    try {
      const ids: string[] = [];
      // A few at a time, so timing-sensitive suites running alongside keep their cores.
      for (let i = 0; i < 48; i += 4) {
        ids.push(...await Promise.all([0, 1, 2, 3].map((k) => app.inject({
          method: "POST", url: "/api/matches",
          payload: { strategyIds: ["builtin-phantom-dodger", "builtin-target-dummy"], seed: 100 + i + k, maxTicks: 2400 }
        }).then((res: { json: () => { summary: { id: string } } }) => res.json().summary.id))));
      }

      // Analysis hydrates every replay; in a worker that must not stall this thread for long.
      const delay = monitorEventLoopDelay({ resolution: 10 });
      delay.enable();
      const started = performance.now();
      const analysis = await app.inject("/api/strategies/builtin-target-dummy/analysis");
      const analysisMs = performance.now() - started;
      delay.disable();
      expect(analysis.statusCode).toBe(200);
      expect(analysis.json().analysis.scope.matchesAnalyzed).toBe(48);
      expect(delay.max / 1e6).toBeLessThan(analysisMs / 2);

      // A second strategy waits for the one worker and is refused; a repeat of the first shares its run.
      const analyses = await Promise.all(["builtin-target-dummy", "builtin-phantom-dodger", "builtin-target-dummy"]
        .map((id) => app.inject(`/api/strategies/${id}/analysis`)));
      expect(analyses.map((res: { statusCode: number }) => res.statusCode)).toEqual([200, 503, 200]);
      expect(analyses[1].headers["retry-after"]).toMatch(/^\d+$/);
      expect(analyses[1].json()).toMatchObject({ error: expect.stringMatching(/busy analyzing/), retryAfterSec: expect.any(Number) });

      const renders = await Promise.all(ids.slice(0, 3).map((id) => app.inject({ url: `/api/matches/${id}` })));
      const refused = renders.filter((res: { statusCode: number }) => res.statusCode === 503);
      expect(refused.length).toBeGreaterThan(0);
      expect(refused[0].headers["retry-after"]).toMatch(/^\d+$/);
      const served = renders.find((res: { statusCode: number }) => res.statusCode === 200);
      expect(served.json().replay.frames.length).toBeGreaterThan(1);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
