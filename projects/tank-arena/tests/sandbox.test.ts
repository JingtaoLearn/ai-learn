import { describe, expect, it } from "vitest";
import { BUILTIN_STRATEGIES, STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";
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
});
