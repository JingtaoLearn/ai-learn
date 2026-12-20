import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

vi.mock("../src/sandbox/validator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sandbox/validator.js")>();
  return { ...actual, validateStrategyCode: vi.fn(actual.validateStrategyCode) };
});
// A budget shorter than one validation, so the deadline passes while the first one runs.
vi.mock("../src/sandbox/sparring.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/sandbox/sparring.js")>()),
  SPARRING_TIME_BUDGET_MS: 50
}));

const validator = await import("../src/sandbox/validator.js");
const { hostThreadBudget } = await import("../src/sandbox/threadBudget.js");
const { validateTacticalStrategyCode } = await import("../src/sandbox/tacticalRunner.js");
const { createServer } = await import("../src/server/index.js");

const idle = "function decide() { return { drive: 0, turn: 0, fire: false }; }";
const busy = (ms: number, entry = "decide", action = "{ drive: 0, turn: 0, fire: false }") =>
  `function ${entry}() { const t = Date.now(); while (Date.now() - t < ${ms}) {} return ${action}; }`;

describe("validation limits", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createServer(":memory:");
  });

  afterAll(async () => {
    await app.close();
  });

  it("runs at most two validations at once, each on a host thread, and queues the rest", async () => {
    let peak = 0;
    let peakThreads = 0;
    const runs = Array.from({ length: 5 }, () => validator.validateStrategyCode(busy(2)));
    let done = false;
    const all = Promise.all(runs).finally(() => (done = true));
    while (!done) {
      peak = Math.max(peak, validator.validationsRunning());
      peakThreads = Math.max(peakThreads, hostThreadBudget().status().running.validation);
      await new Promise((r) => setTimeout(r, 2));
    }
    expect((await all).every((r) => r.valid)).toBe(true);
    expect([peak, peakThreads]).toEqual([2, 2]);
    expect(hostThreadBudget().status().inUse).toBe(0);
  }, 60_000);

  it("fails a smoke test whose decisions exceed the total decision budget", async () => {
    const report = await validator.validateStrategyCode(busy(20), { decisionBudgetMs: 300 });
    expect(report.valid).toBe(false);
    const smoke = report.stages.find((s) => s.stage === "smoke_simulation");
    expect(smoke?.message).toMatch(/decision budget/);
    expect(report.metrics.ticksSimulated).toBeLessThan(40);
  });

  it("applies the decision budget to Tactical Fog validation too", async () => {
    const report = await validateTacticalStrategyCode(busy(20, "decideSquad", "{}"), { decisionBudgetMs: 300 });
    expect(report.valid).toBe(false);
    expect(report.stages.find((s) => s.stage === "smoke_simulation")?.message).toMatch(/decision budget/);
  });

  it("does not start a validation after the caller aborted", async () => {
    const caller = new AbortController();
    caller.abort();
    await expect(validator.validateStrategyCode(idle, { signal: caller.signal })).rejects.toMatchObject({ statusCode: 503 });
  });

  it("stops the sparring route at its deadline instead of validating the next source", async () => {
    vi.mocked(validator.validateStrategyCode).mockClear();
    const res = await app.inject({
      method: "POST",
      url: "/api/strategies/sparring",
      payload: { code: idle, baselineCode: idle.replace("drive: 0", "drive: 1"), selfPlay: true, seeds: [101], maxTicks: 120 }
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: expect.stringMatching(/busy/), retryAfterSec: 10 });
    expect(res.headers["retry-after"]).toBe("10");
    expect(vi.mocked(validator.validateStrategyCode)).toHaveBeenCalledTimes(1);
  });
});
