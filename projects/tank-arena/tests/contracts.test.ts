import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildDefaultPromptContent } from "../src/builtins/prompts.js";
import { DEFAULT_RULES, TACTICAL_RULES } from "../src/engine/index.js";
import { actorDecisionBudgetMs, CLASSIC_THINKING_CONFIG, INIT_TIMEOUT_MS, TACTICAL_THINKING_CONFIG, setCpuNormalizationScaleForTest } from "../src/sandbox/genericDriver.js";
import { MAX_STRATEGY_BYTES, VALIDATION_DECISION_BUDGET_MS, validateStrategyCode } from "../src/sandbox/validator.js";
import { validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { runSparring } from "../src/sandbox/sparring.js";
import { createServer } from "../src/server/index.js";
import type { GameVariant, StrategyRecord } from "../src/shared/types.js";
import { GAME_VARIANTS } from "../src/shared/variants.js";
import { profileValidationLatency } from "../src/sandbox/latencyProfile.js";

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
  setCpuNormalizationScaleForTest(1);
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
    setCpuNormalizationScaleForTest(null);
  }
});

it("isolates module-level state across seats and teams during multi-seat validation", async () => {
  // Legitimate strategy caching team tank IDs at module top-level (works in matches where each game gets a fresh Realm)
  const moduleScopedSquad = `
    let cachedIds = null;
    function decideSquad(state) {
      if (!cachedIds) cachedIds = state.allies.map(a => a.id);
      const out = {};
      for (const id of cachedIds) out[id] = { drive: 0.4, turn: 0.1, turretTurn: 0, fire: false };
      return out;
    }
  `;
  const report = await validateTacticalStrategyCode(moduleScopedSquad);
  expect(report.valid, JSON.stringify(report.stages)).toBe(true);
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

it("reports how many sparring games were requested and why a request stopped early", async () => {
  const code = "function decide(){return {drive:0,turn:0,fire:false}}";
  const idle = { id: "idle", name: "idle", code, codeHash: "idle", gameVariant: "classic" } as StrategyRecord;
  const options = { seeds: [101, 202, 303], swapSeats: true, maxTicks: 120 };

  const late = await runSparring(code, [idle], { ...options, deadlineMs: Date.now() - 1 });
  expect(late.ok && late.report).toMatchObject({ totalGames: 0, requestedGames: 6, truncated: true, stopReason: "time_budget" });

  const caller = new AbortController();
  caller.abort();
  const gone = await runSparring(code, [idle], { ...options, signal: caller.signal });
  expect(gone.ok && gone.report).toMatchObject({ totalGames: 0, truncated: true, stopReason: "client_closed" });

  const full = await runSparring(code, [idle], options);
  expect(full.ok && full.report).toMatchObject({ totalGames: 6, requestedGames: 6, truncated: false });
  expect(full.ok && "stopReason" in full.report).toBe(false);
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
        matchDecisionCpuBudgetMs: actorDecisionBudgetMs((variant === "tactical-fog" ? TACTICAL_RULES : DEFAULT_RULES).maxTicks, cfg),
        validationDecisionBudgetMs: VALIDATION_DECISION_BUDGET_MS,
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
      expect(num(/Match CPU budget ([\d.]+) s/), label).toBe(actorDecisionBudgetMs(rules.maxTicks, cfg) / 1000);
      expect(num(/more than ([\d.]+) s in total/), label).toBe(VALIDATION_DECISION_BUDGET_MS / 1000);
      expect(num(/From tick (\d+)/), label).toBe(rules.shrinkStartTick);
      expect(num(/lasts up to (\d+) ticks/), label).toBe(rules.maxTicks);
      expect(text, label).not.toMatch(/\b25 ms|peak|any (hard )?timeout disqualif/i);
      expect(text, label).not.toMatch(/"<|_OR_EMPTY/);
      for (const block of text.match(/```[\s\S]*?```/g) ?? []) expect(block, label).not.toMatch(/<[A-Z_]+>/);
    }
  });

  it("states the competitive goal and sparring beyond the built-in floor", () => {
    for (const { variant, kind, headless, text } of guides) {
      const label = `${variant}/${kind}/${headless ? "headless" : "public"}`;
      expect(text, label).toMatch(/## Goal\nWin as many games as possible against the other/);
      expect(text, label).toMatch(/Bradley-Terry rating, where a draw is half a win/);
      expect(text, label).toMatch(/built-in benchmarks are only a floor/);
      expect(text, label).toMatch(/at most 6 per request/);
      expect(text, label).toMatch(/send one sparring request at a time\. A request starts no new game after 35 s/);
      expect(text.includes("Use only this environment's API"), label).toBe(headless);
      if (variant === "tactical-fog") expect(text, label).toContain("there is no `alive` field");
      expect(text.includes("public leaderboard"), label).toBe(!headless);
      expect(text.includes("against the other agents' new strategies plus every strategy submitted in the previous round, including your own parent, in this experiment's next round tournament"), label)
        .toBe(headless && kind === "iterate");
      expect(text, label).not.toMatch(/champion|plays rivals, not your parent/);
      expect(text, label).not.toContain("Rival runs:");
      expect(text, label).toMatch(/as `baselineCode`/);
      if (kind === "iterate") {
        expect(text, label).toMatch(/Beating your parent is evidence, not the goal/);
        expect(text, label).toMatch(/Rival model: .*copies the strongest rival's habits you saw in the replays.*most entries in the next tournament are rivals, not your parent\./);
        expect(text, label).toMatch(/remove code your changes make obsolete/);
        expect(text.includes("all recorded match replays"), label).toBe(!headless);
        expect(text.includes("previous round's tournament replays"), label).toBe(headless);
      }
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
          method: "POST", url: `/api/env/${envId}/strategies/sparring`, payload: { ...body, seeds: [101], maxTicks: 120 }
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

it("validates Tactical strategies as both teams", async () => {
  const hardCoded = await validateTacticalStrategyCode(`function decideSquad() {
    const a = { drive: 1, turn: 0, turretTurn: 0, fire: false };
    return { 0: a, 1: a };
  }`);
  expect(hardCoded.valid).toBe(false);
  expect(hardCoded.stages[2].message).toContain("team 1");

  for (const body of [
    "const out = {}; for (const a of state.allies) out[a.id] = { drive: 1, turn: 0, turretTurn: 0, fire: false }; return out;",
    "return { [state.allies[0].id]: { drive: 1, turn: 0, turretTurn: 0, fire: false } };",
    "return {};",
    "return [{ drive: 1, turn: 0, turretTurn: 0, fire: false }];"
  ]) {
    const report = await validateTacticalStrategyCode(`
      function init(meta, memory) { memory.team = meta.team; }
      function decideSquad(state, memory) {
        if (memory.team !== state.team || state.allies.some((a) => a.id < 2 !== (state.team === 0))) throw Error("Wrong seat metadata");
        ${body}
      }`);
    expect(report.valid, `${body}: ${JSON.stringify(report.stages)}`).toBe(true);
  }
});

it("validates Classic strategies from both seats", async () => {
  const seatZeroOnly = await validateStrategyCode(`function decide(state) {
    if (state.me.id !== 0) throw Error("Assumed seat 0");
    return { drive: 1, turn: 0, fire: false };
  }`);
  expect(seatZeroOnly.valid).toBe(false);
  expect(seatZeroOnly.stages[2].message).toContain("seat 1");

  const seatAware = await validateStrategyCode(`
    function init(meta, memory) { memory.seat = meta.seat; }
    function decide(state, memory) {
      if (memory.seat !== state.me.id) throw Error("Wrong seat metadata");
      return { drive: 1, turn: 0, fire: false };
    }`);
  expect(seatAware.valid, JSON.stringify(seatAware.stages)).toBe(true);
});

it("gives init() the same time limit in validation as in matches", async () => {
  // 135 ms fits the shared 150 ms limit; validation used to stop init at 120 ms.
  const slowInit = (entry: string) => `
    function init() { const end = Date.now() + 135; while (Date.now() < end) {} }
    ${entry}`;
  const classic = slowInit("function decide() { return { drive: 0, turn: 0, fire: false }; }");
  expect(INIT_TIMEOUT_MS).toBe(150);
  const report = await validateStrategyCode(classic);
  expect(report.valid, JSON.stringify(report.stages)).toBe(true);
  const tactical = await validateTacticalStrategyCode(slowInit("function decideSquad() { return {}; }"));
  expect(tactical.valid, JSON.stringify(tactical.stages)).toBe(true);
  const bots = ["a", "b"].map((id) => ({ id, name: id, codeHash: "slow-init", code: classic }) as StrategyRecord);
  expect(executeMatchInProcess(bots, 101, 3).replay.participants.map((p) => p.disqualifiedReason)).toEqual([undefined, undefined]);

  const tooSlow = await validateStrategyCode(classic.replace("135", "200"));
  expect(tooSlow.valid).toBe(false);
});

it("estimates per-decision match stalls instead of judging cadence by the average", () => {
  const p = profileValidationLatency([[10, 1, 30, 1], [1, 1]], CLASSIC_THINKING_CONFIG, "wall-clock");
  // First call of each run x0.35 (10 -> 3.5 ms: 1 tick); 30 ms -> ceil(30 / 8) = 4 ticks, 3 of them stalled.
  expect(p).toMatchObject({
    decisions: 6, peakMs: 30, stalledDecisions: 1, estimatedStalledTicks: 3,
    estimatedMatchTicks: 9, stallFraction: 0.333, maxThinkTicks: 4
  });
});

it("passes a single CPU spike under the hard cap but reports its stalls", async () => {
  const spin = "memory.n = (memory.n || 0) + 1; if (memory.n === 6) { const end = Date.now() + 150; while (Date.now() < end) {} }";
  const reports = [
    await validateStrategyCode(`function decide(state, memory) { ${spin} return { drive: 0, turn: 0, fire: false }; }`),
    await validateTacticalStrategyCode(`function decideSquad(state, memory) { ${spin} return {}; }`)
  ];
  for (const report of reports) {
    const latency = report.stages[3];
    expect(report.valid, JSON.stringify(report.stages)).toBe(true);
    expect(report.metrics.latency!.stalledDecisions).toBeGreaterThanOrEqual(4);
    expect(report.metrics.latency!.estimatedStalledTicks).toBeGreaterThanOrEqual(4 * 10);
    expect(report.metrics.latency!.stallFraction).toBeGreaterThan(0);
    expect(latency.message).toContain(`estimated stalled ticks ${report.metrics.latency!.estimatedStalledTicks} of`);
    expect(latency.message).not.toMatch(/cadence/);
  }
});
