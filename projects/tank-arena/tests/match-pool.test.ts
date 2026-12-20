import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compactReplayForStorage } from "../src/engine/hydrateReplay.js";
import type { MatchWorkerPool as Pool } from "../src/sandbox/matchPool.js";
import { executeTacticalMatchInProcess } from "../src/sandbox/tacticalRunner.js";
import { renderFullReplay } from "../src/server/replayRender.js";
import type { StrategyRecord } from "../src/shared/types.js";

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
    pool = new MatchWorkerPool(1);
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

  it("forfeits the seat whose strategy exhausts the worker heap and still records the match", async () => {
    const hog = hostile("heap-hog", "(memory.hog ||= []).push(new Array(4e6).fill(1.5));");
    const { replay } = await pool.runMatch([idle, hog], 101, 60);
    expect(replay.participants[1].disqualifiedReason).toMatch(/memory/);
    expect(replay.participants[0].disqualifiedReason).toBeUndefined();
    expect(replay.winnerSeat).toBe(0);
    const next = await pool.runMatch([idle, idle2], 202, 60);
    expect(next.replay.totalTicks).toBe(60);
  }, 90_000);

  it("renders a full replay in a worker byte-for-byte like the inline path", async () => {
    const squad = "function decideSquad(s) { const a = {}; for (const t of s.allies) a[t.id] = { drive: 0, turn: 0.2, turretTurn: 0.3, fire: false }; return a; }";
    const teams = [0, 1].map((i) => ({ ...strat(`squad-${i}`, squad), gameVariant: "tactical-fog" as const }));
    const { replay } = executeTacticalMatchInProcess(teams, 101, 600);
    const summary = { id: "m1", totalTicks: replay.totalTicks };
    const url = new URL(`../${outDir}/server/replayRender.js`, import.meta.url);
    const { createFullReplayRenderer } = await import(/* @vite-ignore */ url.href);
    const render = createFullReplayRenderer();
    for (const acceptsGzip of [false, true]) {
      const request = { summary, replay: compactReplayForStorage(replay), acceptsGzip };
      const viaWorker = await render(request);
      const inline = renderFullReplay(request);
      expect(viaWorker.gzip).toBe(inline.gzip);
      expect(Buffer.from(viaWorker.body).equals(Buffer.from(inline.body))).toBe(true);
    }
  }, 60_000);
});
