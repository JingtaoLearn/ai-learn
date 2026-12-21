import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildDefaultPromptContent, strategyLimits } from "../src/builtins/prompts.js";
import { DEFAULT_RULES, TACTICAL_RULES } from "../src/engine/index.js";
import { setCpuNormalizationScaleForTest } from "../src/sandbox/cpuCalibration.js";
import { actorDecisionBudgetMs, CLASSIC_THINKING_CONFIG, FIRST_CALL_CPU_WEIGHT, INIT_TIMEOUT_MS, TACTICAL_THINKING_CONFIG } from "../src/sandbox/genericDriver.js";
import {
  MAX_STRATEGY_BYTES,
  VALIDATION_DECISION_BUDGET_MS,
  VALIDATION_RUNS,
  VALIDATION_TICKS_PER_RUN,
  validateStrategyCode
} from "../src/sandbox/validator.js";
import { validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { executeMatchInProcess, executeTacticalMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { MAX_SPARRING_OPPONENTS, MAX_SPARRING_SEEDS, runSparring } from "../src/sandbox/sparring.js";
import { createServer } from "../src/server/index.js";
import { diskCondition } from "../scripts/eval-runner.mjs";
import {
  FINISHED_JOB_TTL_MS,
  FINISHED_JOBS_PER_PRINCIPAL,
  JOB_BUDGET_MS,
  JOBS_PER_PRINCIPAL,
  MAX_JOB_GAMES,
  MAX_JOB_OPPONENTS,
  MAX_JOB_SEEDS,
  MAX_JOB_WAIT_MS,
  SYNC_JOBS_PER_PRINCIPAL
} from "../src/server/sparringJobs.js";
import type { GameVariant, StrategyRecord } from "../src/shared/types.js";
import { GAME_VARIANTS } from "../src/shared/variants.js";
import { profileValidationLatency } from "../src/sandbox/latencyProfile.js";

it("gives init exactly the documented meta, without the seed or a name, and the documented state fields", async () => {
  const classicCode = `
    function init(meta, memory) { memory.meta = JSON.stringify(meta); }
    function decide(state, memory) {
      if (memory.meta !== JSON.stringify({ seat: state.me.id, totalTanks: state.enemies.length + 1 })) throw Error(memory.meta);
      if (state.safeZone.maxX !== state.arena.width || state.telemetry.unitCpuMs !== 8) throw Error("Invalid initial state");
      return { drive: 0, turn: 0, fire: false };
    }`;
  const tacticalCode = `
    function init(meta, memory) { memory.meta = JSON.stringify(meta); }
    function decideSquad(state, memory) {
      if (memory.meta !== JSON.stringify({ team: state.team, squadSize: 2, variant: "tactical-fog" })) throw Error(memory.meta);
      if (state.telemetry.unitCpuMs !== 12) throw Error("Missing squad telemetry");
      return state.allies.map(() => ({ drive: 0, turn: 0, turretTurn: 0, fire: false }));
    }`;
  const classic = await validateStrategyCode(classicCode);
  expect(classic.valid, JSON.stringify(classic.stages)).toBe(true);
  const tactical = await validateTacticalStrategyCode(tacticalCode);
  expect(tactical.valid, JSON.stringify(tactical.stages)).toBe(true);

  const bots = (code: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `m${i}`, codeHash: code, code }) as StrategyRecord);
  for (const { replay } of [
    executeMatchInProcess(bots(classicCode, 2), 101, 3),
    executeMatchInProcess(bots(classicCode, 3), 101, 3),
    executeTacticalMatchInProcess(bots(tacticalCode, 2), 101, 3)
  ]) {
    expect(replay.actionTape!.faults).toEqual([]);
  }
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
    // Replays mark exactly those ticks, so the viewer can show when each tank coasted.
    expect(replay.actionTape?.stalls?.filter(([seat]) => seat === 0)).toEqual([[0, 1, 1], [0, 3, 1]]);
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

  it("states the driver's numbers, cites limits by their limits.json names and uses no placeholder values in samples", () => {
    for (const { variant, kind, headless, text } of guides) {
      const label = `${variant}/${kind}/${headless ? "headless" : "public"}`;
      const limits = strategyLimits(variant);
      expect(text, label).toContain(`\`thinkingUnitMs\` is ${config(variant).unitCpuMs} ms`);
      expect(text, label).toContain(`\`ceil(ms / thinkingUnitMs)\` ticks`);
      expect(text, label).toContain(`a match's first decision counts ${FIRST_CALL_CPU_WEIGHT} of its time`);
      expect(text, label).toContain(`at most ${MAX_STRATEGY_BYTES} UTF-8 bytes`);
      expect(text, label).toContain(`a ${VALIDATION_RUNS.length * VALIDATION_TICKS_PER_RUN}-tick smoke test from both sides`);
      expect(text, label).toContain(`more than ${VALIDATION_DECISION_BUDGET_MS / 1000} s in total`);
      for (const name of ["thinkingUnitMs", "maxThinkingTicks", "decisionHardCapMs", "maxConsecutiveFaults", "matchDecisionCpuBudgetMs", "initTimeoutMs"]) {
        expect(text, `${label}: ${name}`).toContain(`\`${name}\``);
        expect(limits).toHaveProperty(name);
      }
      // The rules are the reference code: no restated constants or rule prose.
      expect(text, label).not.toMatch(/```json|shrinkStartTick|safe zone|\b25 ms|peak|any (hard )?timeout disqualif/i);
      expect(text, label).not.toMatch(/"<|_OR_EMPTY/);
      for (const block of text.match(/```[\s\S]*?```/g) ?? []) expect(block, label).not.toMatch(/<[A-Z_]+>/);
      expect(text.includes("Minimal valid shape"), label).toBe(kind === "initial");
    }
  });

  it("states the official objective, the seat's access and unrestricted testing, but no round and no method", () => {
    for (const { variant, kind, headless, text } of guides) {
      const label = `${variant}/${kind}/${headless ? "headless" : "public"}`;
      const iterate = kind === "iterate";
      if (headless) {
        expect(text, label).toContain(
          "Your strategy is scored by its average result (win 1, draw ½, loss 0) against every other strategy in this experiment — " +
          "all harnesses and all rounds, including stronger later-round strategies you will never see — " +
          (variant === "tactical-fog" ? "on hidden maps, playing each map as both teams. " : "in 1v1 games on hidden maps, playing both seats of each map. ") +
          "Maximise expected score against a broad, strong, unknown field; exploiting one particular opponent earns little."
        );
        expect(text, label).toContain("`./reference/src/server/scoring.ts` (`scoreFinalEvaluation`) computes the score");
        expect(text, label).toContain("a tournament seats that round's new strategies plus every strategy submitted in the round before it");
        expect(text, label).toContain("do not count toward the score");
        expect(text, label).toContain("are not in the field and do not count");
        expect(text, label).toContain("The sandbox has no internet.");
        expect(text, label).toContain("the built-ins' code is hidden");
        expect(text, label).toContain("Rival strategies cannot be sparred.");
        expect(text.includes("Your submission is scored like any other strategy, against that whole field."), label).toBe(iterate);
        expect(text.includes("the tournaments, matches and replays of this experiment's earlier rounds"), label).toBe(iterate);
        expect(text.includes("you learn about them only from feedback-tournament standings and replays"), label).toBe(iterate);
        expect(text, label).not.toMatch(/Environment:|public leaderboard|\*\*Confirm\*\*/);
        // The seat's identity, guide and lineage are stamped by the server, so the guide asks for none of them.
        const submit = text.slice(text.indexOf("Directly (No User Confirmation)**"));
        expect(submit, label).toContain(iterate
          ? "with `gameVariant: \"" + variant + "\"`, the complete `code`, a short `description` and `iterationNotes` (what you changed and why). " +
            "The server validates the code again, records this seat's assigned identity and lineage"
          : "with `gameVariant: \"" + variant + "\"`, the complete `code` and a short `description`. " +
            "The server validates the code again, records this seat's assigned identity");
        expect(text, label).not.toMatch(/`(?:name|model|agentHarness|author|promptVersion|parentStrategyId|basedOnTournamentId)`|PROMPT_VERSION\}\}"|missing, stop/);
      } else {
        expect(text, label).toMatch(/## Goal\nWin as many games as possible against the other strategies submitted to this environment\./);
        expect(text, label).toContain("Bradley-Terry rating (`./reference/src/server/rating.ts`), where a draw is half a win");
        expect(text, label).toContain("public leaderboard");
        expect(text, label).toContain("Environment: {{ENV_ID}}");
        expect(text, label).toContain("Pass only your own strategies' IDs in `opponentIds`, never rivals'.");
        expect(text, label).toContain("**Confirm** `name`, `model` and `agentHarness` with the user before submitting.");
        expect(text.includes("Your child is rated like any other strategy, against the whole field."), label).toBe(iterate);
        expect(text, label).not.toMatch(/no internet|Autonomous Headless/);
      }
      expect(text.includes("prev-strategy.js"), label).toBe(headless && iterate);
      expect(text, label).toContain(`Testing has no game quota: play as many local and online games as you like, but requests are capped per ${headless ? "seat" : "client"} (below).`);
      expect(text, label).toContain("It answers 422 with the validation `report` when `code` or `baselineCode` fails validation, and 503 when no game finished in time.");
      // Every name the scan rejects.
      for (const name of ["require", "child_process", "worker_threads", "`import(`", "`constructor.constructor`", "`__proto__`"]) expect(text, label).toContain(name);
      // The sandbox stops at the Runner's disk limits, which only Auto Eval guides state.
      const disk = diskCondition().match(/under \d+ GiB and [\d,]+ files, with no file over \d+ GiB/)![0];
      expect(text.includes(`must stay ${disk}. Past that the sandbox stops and no draft is registered`), label).toBe(headless);
      expect(text.includes("**Against your parent**: spar a candidate with"), label).toBe(iterate);
      expect(text.includes("from the [Iteration Context] of the Runner's prompt"), label).toBe(headless && iterate);
      expect(text, label).toContain("`--think-latency off` charges every decision exactly one tick");
      expect(text, label).toContain(`{{ENV_API_BASE}}/strategies/sparring/jobs/$JOB_ID?waitMs=${MAX_JOB_WAIT_MS}`);
      expect(text, label).toContain(
        "Any request, including replays and analyses, may answer HTTP 429 or 503 with `Retry-After`: wait that many seconds and retry the same request."
      );
      expect(text, label).toContain(`the first ${MAX_SPARRING_SEEDS} seeds and the first ${MAX_SPARRING_OPPONENTS} opponents by ID`);
      expect(text, label).toContain(`At most ${SYNC_JOBS_PER_PRINCIPAL} of your requests can be queued or running at once.`);
      expect(text, label).toContain(`up to ${MAX_JOB_SEEDS} seeds, ${MAX_JOB_OPPONENTS} opponents by ID and ${MAX_JOB_GAMES} games`);
      expect(text, label).toContain(`about ${JOB_BUDGET_MS / 60_000} min of match time. At most ${JOBS_PER_PRINCIPAL} of your jobs can be queued or running at once.`);
      expect(text, label).toContain(`your ${FINISHED_JOBS_PER_PRINCIPAL} most recent finished jobs stay readable for ${FINISHED_JOB_TTL_MS / 60_000} min`);
      expect(text, label).toMatch(/`DELETE \{\{ENV_API_BASE\}\}\/strategies\/sparring\/jobs\/\$JOB_ID` cancels it/);
      expect(text, label).not.toMatch(/\bR(?:ound\s*)?\d|Cold-Start|Black-Box|champion/i);
      expect(text, label).not.toMatch(/one (sparring )?request at a time|server is shared|rival model|Rival runs|separate requests|evidence, not the goal/i);
    }
  });

  it("runs the documented validation and sparring samples, and keeps the job sample within its limits", async () => {
    const { environment } = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json();
    const code = "function decide(s){return {drive:0.5,turn:0.1,fire:s.tick%7===0}}";
    const fakeRequire = () => ({ readFileSync: () => code });
    for (const envId of ["public", environment.id]) {
      const text = buildDefaultPromptContent("classic", "iterate", envId !== "public");
      const samples = new Map([...text.matchAll(/-X POST \{\{ENV_API_BASE\}\}(\/strategies\/[\w/]+) \\\n[\s\S]*?JSON\.stringify\((\{[\s\S]*?\})\)\)'/g)]
        .map(([, route, body]) => [route, new Function("require", `return (${body});`)(fakeRequire)]));
      expect([...samples.keys()]).toEqual(["/strategies/sparring", "/strategies/sparring/jobs", "/strategies/validate"]);
      const validation = await app.inject({ method: "POST", url: `/api/env/${envId}/strategies/validate`, payload: samples.get("/strategies/validate") });
      expect(validation.json().report.valid, validation.body).toBe(true);
      const sparring = await app.inject({
        method: "POST", url: `/api/env/${envId}/strategies/sparring`, payload: { ...samples.get("/strategies/sparring"), seeds: [101], maxTicks: 120 }
      });
      expect(sparring.statusCode, sparring.body).toBe(200);
      expect(sparring.json().report.byOpponent.map((o: { opponentId: string }) => o.opponentId)).toEqual(GAME_VARIANTS.classic.defaultSparringOpponents);
      const job = await app.inject({
        method: "POST", url: `/api/env/${envId}/strategies/sparring/jobs`, payload: { ...samples.get("/strategies/sparring/jobs"), maxTicks: 120 }
      });
      expect(job.statusCode, job.body).toBe(202);
      expect(new Set(job.json().job.seeds).size).toBe(MAX_JOB_SEEDS);
      expect(job.json().job.opponentIds).toEqual(GAME_VARIANTS.classic.defaultSparringOpponents);
      const cancelled = await app.inject({ method: "DELETE", url: `/api/env/${envId}/strategies/sparring/jobs/${job.json().job.id}` });
      expect(cancelled.statusCode, cancelled.body).toBe(200);
    }
  });

  it("writes the reference bundle with the documented command", () => {
    const files = [{ path: "README.md", content: "# Reference" }, { path: "src/engine/prng.ts", content: "export {};" }];
    const dir = mkdtempSync(join(tmpdir(), "tank-guide-reference-"));
    try {
      for (const { variant, kind, headless, text } of guides) {
        const script = text.match(/\/games\/[\w-]+\/reference \| node -e '([^']+)'/)?.[1];
        expect(script, `${variant}/${kind}/${headless}`).toBeTruthy();
        execFileSync(process.execPath, ["-e", script!], { cwd: dir, input: JSON.stringify({ variant, hash: "", files }) });
        for (const f of files) expect(readFileSync(join(dir, "reference", f.path), "utf8")).toBe(f.content);
        rmSync(join(dir, "reference"), { recursive: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
