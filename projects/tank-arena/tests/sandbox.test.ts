import { describe, expect, it } from "vitest";
import { BUILTIN_STRATEGIES, STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";

describe("Unified Strategy Validator & Sandbox", () => {
  it("accepts starter template and all built-in benchmark strategies", async () => {
    const tmpl = await validateStrategyCode(STARTER_TEMPLATE_CODE);
    expect(tmpl.valid).toBe(true);
    expect(tmpl.metrics.ticksSimulated).toBeGreaterThanOrEqual(10);

    for (const spec of BUILTIN_STRATEGIES) {
      const report = await validateStrategyCode(spec.code);
      expect(report.valid, `${spec.name} should validate cleanly`).toBe(true);
      expect(report.stages.every((s) => s.passed)).toBe(true);
    }
  });

  it("rejects forbidden security APIs in static check", async () => {
    const evil = `
      const fs = require("node:fs");
      function decide(state) { return { drive: 0, turn: 0, fire: false }; }
    `;
    const report = await validateStrategyCode(evil);
    expect(report.valid).toBe(false);
    expect(report.stages[0].passed).toBe(false);
    expect(report.stages[0].message).toContain("require");
  });

  it("rejects missing decide() interface", async () => {
    const noDecide = `function moveTank(state) { return { drive: 1, turn: 0, fire: false }; }`;
    const report = await validateStrategyCode(noDecide);
    expect(report.valid).toBe(false);
    expect(report.stages[0].passed).toBe(true);
    expect(report.stages[1].passed).toBe(false);
  });

  it("rejects invalid action contract types during smoke simulation", async () => {
    const badAction = `function decide(state) { return { drive: "fast", turn: 0, fire: "yes" }; }`;
    const report = await validateStrategyCode(badAction);
    expect(report.valid).toBe(false);
    expect(report.stages[2].passed).toBe(false);
    expect(report.stages[2].message).toContain("drive");
  });

  it("terminates infinite-loop strategy safely without hanging", async () => {
    const looper = `function decide(state) { while (true) {} }`;
    const report = await validateStrategyCode(looper);
    expect(report.valid).toBe(false);
    expect(report.stages[2].passed).toBe(false);
  });

  it("blocks constructor.constructor vm escape attempts even with string obfuscation", async () => {
    const escapeCode = `
      function decide(state) {
        const k = "const" + "ructor";
        const fn = Math[k][k]("return pro" + "cess");
        fn();
        return { drive: 0, turn: 0, fire: false };
      }
    `;
    const report = await validateStrategyCode(escapeCode);
    expect(report.valid).toBe(false);
    expect(report.stages[2].passed).toBe(false);
  });

  it("exposes documented classic state.rules fields (tankRadius, shellRadius, maxActiveShells)", async () => {
    const rulesChecker = `
      function decide(state) {
        if (typeof state.rules.tankRadius !== "number") throw new Error("missing tankRadius");
        if (typeof state.rules.shellRadius !== "number") throw new Error("missing shellRadius");
        if (typeof state.rules.maxActiveShells !== "number") throw new Error("missing maxActiveShells");
        return { drive: 0.5, turn: 0, fire: false };
      }
    `;
    const report = await validateStrategyCode(rulesChecker);
    expect(report.valid).toBe(true);
  });

  it("allows heavy-thinking strategies (>25ms/tick) through validation in alignment with realistic thinking latency", async () => {
    const heavy = `
      function decide(state, memory) {
        let s = 0;
        for (let i = 0; i < 450000; i++) s += Math.sqrt(i + 1);
        memory.s = s;
        return { drive: 0.6, turn: 0.2, fire: true };
      }
    `;
    const report = await validateStrategyCode(heavy);
    expect(report.valid).toBe(true);
    expect(report.stages.find((s) => s.stage === "latency_budget")?.passed).toBe(true);
  });

  it("simulates realistic Option B thinking latency (inertial coasting) instead of instant 25ms DQ", () => {
    const heavyStrat = {
      id: "heavy-thinker",
      envId: "public",
      gameVariant: "classic" as const,
      name: "HeavyThinker",
      version: "1",
      model: "test",
      author: "test",
      agentHarness: "test",
      promptVersion: "v1",
      parentStrategyId: null,
      iterationRound: 1,
      basedOnTournamentId: null,
      iterationNotes: "",
      description: "Intentionally spends ~25ms CPU per decision",
      code: `
        function decide(state, memory) {
          let x = 0;
          for (let i = 0; i < 450000; i++) x += Math.sqrt(i + 1);
          memory.last = x;
          return { drive: 0.8, turn: 0.1, fire: true };
        }
      `,
      codeHash: "heavy-hash-1",
      isBuiltin: false,
      validation: { valid: true, codeHash: "heavy-hash-1", byteLength: 200, stages: [], metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] } },
      createdAt: new Date().toISOString()
    };
    const fastStrat = {
      ...heavyStrat,
      id: "fast-thinker",
      name: "FastThinker",
      code: `function decide() { return { drive: 0.5, turn: -0.2, fire: false }; }`,
      codeHash: "fast-hash-1"
    };

    const { replay } = executeMatchInProcess([heavyStrat, fastStrat], 101, 40);
    const heavyPart = replay.participants[0];
    // Must NOT be DQ'd for taking ~25ms — instead it incurs realistic stalledTicks!
    expect(heavyPart.disqualifiedReason).toBeUndefined();
    expect(heavyPart.faults).toBe(0);
    expect(heavyPart.stalledTicks ?? 0).toBeGreaterThan(0);
    // And actionTape must hydrate identically with zero data loss
    expect(replay.actionTape?.ticks.length).toBeGreaterThan(10);
  });
});
