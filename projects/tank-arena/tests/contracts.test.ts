import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildDefaultPromptContent } from "../src/builtins/prompts.js";
import { DEFAULT_RULES, TACTICAL_RULES } from "../src/engine/index.js";
import { CLASSIC_THINKING_CONFIG, INIT_TIMEOUT_MS, TACTICAL_THINKING_CONFIG } from "../src/sandbox/genericDriver.js";
import { MAX_STRATEGY_BYTES, validateStrategyCode } from "../src/sandbox/validator.js";
import { validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { runSparring } from "../src/sandbox/sparring.js";
import { createServer } from "../src/server/index.js";
import type { GameVariant, StrategyRecord } from "../src/shared/types.js";
import { GAME_VARIANTS } from "../src/shared/variants.js";

it("accepts the documented init, safe zone and telemetry fields in both smoke simulations", async () => {
  const classic = await validateStrategyCode(`
    function init(meta, memory) { memory.name = meta.strategyName.trim(); }
    function decide(state, memory) {
      if (!memory.name || state.safeZone.maxX !== state.arena.width || state.telemetry.unitCpuMs !== 8)
        throw Error("Invalid initial state");
      return { drive: 0, turn: 0, fire: false };
    }`);
  expect(classic.valid, JSON.stringify(classic.stages)).toBe(true);
  const tactical = await validateTacticalStrategyCode(`
    function decideSquad(state) {
      if (state.telemetry.unitCpuMs !== 12) throw Error("Missing squad telemetry");
      return state.allies.map(() => ({ drive: 0, turn: 0, turretTurn: 0, fire: false }));
    }`);
  expect(tactical.valid, JSON.stringify(tactical.stages)).toBe(true);
});

it("does not silently convert a Classic action into a stationary squad", async () => {
  const report = await validateTacticalStrategyCode("function decide() {return {drive:1, turn:0, fire:false}}");
  expect(report.valid).toBe(false);
  expect(report.stages[2].message).toContain("ally");
});

it("counts only coasting ticks, not the ticks where delayed decisions execute", () => {
  let cpu = 0;
  const clock = vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: cpu += 12_000, system: 0 }));
  try {
    const bots = ["a", "b"].map(id => ({
      id, name: id, codeHash: "turn-check", code: "function decide(s){ return {drive:0,turn:s.tick/10,fire:false} }"
    } as StrategyRecord));
    const { replay } = executeMatchInProcess(bots, 101, 5);
    expect(replay.actionTape?.ticks.map(row => row[0]?.[1])).toEqual([0, 0, 0.1, 0.1, 0.3]);
    expect(replay.participants[0].stalledTicks).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

it("plays the late phase in a default benchmark and distinguishes zone exits from self kills", async () => {
  const code = "function decide(){return {drive:0,turn:0,fire:false}}";
  const idle = { id: "idle", name: "idle", code, codeHash: "idle", gameVariant: "classic" } as StrategyRecord;
  const result = await runSparring(code, [idle], { seeds: [101], swapSeats: false });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.report.matches[0].ticks).toBeGreaterThan(1500);
    expect(result.report.matches[0].summary).toContain("safe zone");
    expect(result.report.selfKills).toBe(0);
  }
});

describe("published limits and guides", () => {
  const variants = ["classic", "tactical-fog"] as const;
  const config = (variant: GameVariant) => variant === "tactical-fog" ? TACTICAL_THINKING_CONFIG : CLASSIC_THINKING_CONFIG;
  const guides = variants.flatMap((variant) => (["initial", "iterate"] as const).flatMap((kind) =>
    [false, true].map((headless) => ({ variant, kind, headless, text: buildDefaultPromptContent(variant, kind, headless) }))));
  let app: FastifyInstance;
  beforeAll(async () => { app = await createServer(":memory:"); });
  afterAll(async () => { await app.close(); });

  it("derives the spec limits from the match driver and marks retired fields", async () => {
    for (const variant of variants) {
      const cfg = config(variant);
      const { limits } = (await app.inject(`/api/env/public/games/${variant}/spec`)).json();
      expect(limits).toMatchObject({
        maxCodeBytes: MAX_STRATEGY_BYTES,
        thinkingUnitMs: cfg.unitCpuMs,
        decisionHardCapMs: cfg.hardTimeoutMs,
        maxThinkingTicks: cfg.maxStallTicks,
        maxConsecutiveFaults: cfg.maxConsecutiveFaults,
        initTimeoutMs: INIT_TIMEOUT_MS,
        avgTickMs: cfg.unitCpuMs,
        maxStrikes: cfg.maxConsecutiveFaults
      });
      expect(limits.deprecated.peakTickMs).toMatch(/not enforced/);
    }
  });

  it("states the driver and zone numbers and uses no placeholder values in samples", () => {
    for (const { variant, kind, headless, text } of guides) {
      const cfg = config(variant);
      const rules = variant === "tactical-fog" ? TACTICAL_RULES : DEFAULT_RULES;
      const num = (re: RegExp) => Number(text.match(re)?.[1]);
      const label = `${variant}/${kind}/${headless ? "headless" : "public"}`;
      expect(num(/Thinking unit (\d+) ms/), label).toBe(cfg.unitCpuMs);
      expect(num(/`ceil\(ms \/ (\d+)\)`/), label).toBe(cfg.unitCpuMs);
      expect(num(/at least 1 and at most (\d+)\./), label).toBe(cfg.maxStallTicks);
      expect(num(/Hard cap (\d+) ms/), label).toBe(cfg.hardTimeoutMs);
      expect(num(/(\d+) consecutive faults disqualify/), label).toBe(cfg.maxConsecutiveFaults);
      expect(num(/Init timeout (\d+) ms/), label).toBe(INIT_TIMEOUT_MS);
      expect(num(/From tick (\d+)/), label).toBe(rules.shrinkStartTick);
      expect(num(/lasts up to (\d+) ticks/), label).toBe(rules.maxTicks);
      expect(text, label).not.toMatch(/\b25 ms|peak|any (hard )?timeout disqualif/i);
      expect(text, label).not.toMatch(/"<|_OR_EMPTY/);
      for (const block of text.match(/```[\s\S]*?```/g) ?? []) expect(block, label).not.toMatch(/<[A-Z_]+>/);
    }
  });

  it("runs the documented benchmark and parent sparring samples against the intended opponents", async () => {
    const { environment } = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json();
    const parent = "function decide(){return {drive:0,turn:0,fire:false}}";
    const child = "function decide(s){return {drive:0.5,turn:0.1,fire:s.tick%7===0}}";
    const { strategy } = (await app.inject({
      method: "POST", url: "/api/strategies", payload: { name: "Parent", model: "test", promptVersion: "manual", code: parent }
    })).json();
    for (const envId of ["public", environment.id]) {
      const text = buildDefaultPromptContent("classic", "iterate", envId !== "public");
      const samples = [...text.matchAll(/strategies\/sparring[\s\S]*?JSON\.stringify\((\{[\s\S]*?\})\)\)'/g)].map((m) => m[1]);
      expect(samples).toHaveLength(2);
      const files: Record<string, string> = { "strategy.js": child, "prev-strategy.js": parent };
      const fakeRequire = () => ({ readFileSync: (file: string) => files[file] });
      const opponents: string[][] = [];
      for (const sample of samples) {
        const body = new Function("require", "process", `return (${sample});`)(fakeRequire, { env: { PARENT_ID: strategy.id } });
        const res = await app.inject({
          method: "POST", url: `/api/env/${envId}/strategies/sparring`, payload: { ...body, seeds: [101], maxTicks: 60 }
        });
        expect(res.statusCode, res.body).toBe(200);
        opponents.push(res.json().report.byOpponent.map((o: { opponentId: string }) => o.opponentId));
      }
      expect(opponents).toEqual([
        GAME_VARIANTS.classic.defaultSparringOpponents,
        [envId === "public" ? strategy.id : "sparring-baseline"]
      ]);
    }
  });
});
