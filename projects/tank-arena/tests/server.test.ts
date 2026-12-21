import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../src/server/index.js";
import { BUILTIN_STRATEGIES, STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";
import { ANALYSIS_REPLAY_LIMIT, buildStrategyAnalysis } from "../src/server/analysis.js";
import { ArenaDatabase } from "../src/server/db.js";
import { computeRatings } from "../src/server/rating.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { executeTacticalMatchInProcess } from "../src/sandbox/tacticalRunner.js";
import { compactReplayForStorage } from "../src/engine/hydrateReplay.js";
import { extractMatchHighlights, sanitizeHighlights } from "../src/engine/matchHighlights.js";
import { startHighlightBackfill } from "../src/server/highlightBackfill.js";
import type { GameVariant, StrategyRecord, TournamentSummary } from "../src/shared/types.js";

const VERSION_REGEX = /^\d{8}-\d{6}$/;

describe("Tank Arena REST API", () => {
  let app: FastifyInstance;
  let activePromptVersion = "";

  beforeAll(async () => {
    app = await createServer(":memory:");
  });

  afterAll(async () => {
    await app.close();
  });

  it("reuses a tournament when the client retries a committed request", async () => {
    const run = (name = "Cup") => app.inject({
      method: "POST", url: "/api/tournaments",
      headers: { "idempotency-key": "round-2" },
      payload: { name, strategyIds: ["builtin-target-dummy", "builtin-chaser-bot"], seedCount: 1, swapSeats: false }
    });
    const first = await run();
    expect(first.statusCode).toBe(202);
    expect((await run()).json().tournament.id).toBe(first.json().tournament.id);
    expect((await run("Different cup")).statusCode).toBe(409);
  });

  it("draws server seeds below 2^31 that the environment has not used, and folds a named seed into that range", async () => {
    const env = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json().environment;
    const prefix = `/api/env/${env.id}`;
    const ids = ["builtin-target-dummy", "builtin-chaser-bot"];
    const match = (seed?: number) => app.inject({ method: "POST", url: `${prefix}/matches`, payload: { strategyIds: ids, seed, maxTicks: 100 } });
    const cup = (baseSeed?: number) => app.inject({
      method: "POST", url: `${prefix}/tournaments`, payload: { strategyIds: ids, seedCount: 2, baseSeed, swapSeats: false }
    });
    expect((await match(2 ** 31 + 5)).json().summary.seed).toBe(5);
    expect((await cup(-(2 ** 31 + 40))).json().tournament.seeds).toEqual([40, 57]);
    // Each draw first offers seeds the environment used, in the manual match and the tournament.
    const queued = [5, 40, 77, 57, 5, 300, 301];
    const draw = vi.spyOn(crypto, "randomInt").mockImplementation((() => queued.shift()) as typeof crypto.randomInt);
    try {
      expect((await match()).json().summary.seed).toBe(77);
      expect((await cup()).json().tournament).toMatchObject({ seeds: [300, 301], name: "Arena Cup #300" });
      expect(draw).toHaveBeenCalledWith(0, 2 ** 31);
    } finally {
      draw.mockRestore();
    }
  });

  it("isolates shared benchmark analysis, iteration guidance, and prompt versions by scope", async () => {
    const env = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json().environment;
    const prefix = `/api/env/${env.id}`;
    const response = await app.inject({
      method: "POST", url: `${prefix}/matches`,
      payload: { strategyIds: ["builtin-target-dummy", "builtin-chaser-bot"], seed: 101, maxTicks: 100 }
    });
    const { analysis } = (await app.inject(`${prefix}/strategies/builtin-target-dummy/analysis`)).json();
    expect(analysis.scope.matchesAnalyzed).toBe(1);
    expect(analysis.sampleLossesAndDraws[0].matchId).toBe(response.json().summary.id);
    expect(analysis.sampleLossesAndDraws[0].replayApiUrl).toContain(`${prefix}/matches/`);
    const guide = (await app.inject(`${prefix}/prompts/latest?kind=iterate&variant=tactical-fog`)).json();
    expect(guide.bootstrapPrompt).toContain(`${prefix}/games/tactical-fog/llms-iterate.txt`);
    expect(guide.bootstrapPrompt).not.toContain("confirm with me");
    const wrong = await app.inject({
      method: "POST", url: `${prefix}/strategies`,
      payload: { name: "Classic", model: "test", code: STARTER_TEMPLATE_CODE, promptVersion: guide.prompt.version }
    });
    expect(wrong.statusCode).toBe(400);
  });

  it("does not let a mirror match or a deleted entrant appear in the global standings", async () => {
    const mirror = await app.inject({
      method: "POST", url: "/api/matches",
      payload: { strategyIds: ["builtin-target-dummy", "builtin-target-dummy"], maxTicks: 100 }
    });
    expect(mirror.statusCode).toBe(400);
    const { strategy } = (await app.inject({
      method: "POST", url: "/api/strategies",
      payload: { name: "Retired", model: "test", promptVersion: "manual", code: STARTER_TEMPLATE_CODE }
    })).json();
    const { summary } = (await app.inject({
      method: "POST", url: "/api/matches",
      payload: { strategyIds: ["builtin-target-dummy", strategy.id], maxTicks: 100 }
    })).json();
    const del = await app.inject({ method: "DELETE", url: `/api/strategies/${strategy.id}` });
    expect(del.statusCode).toBe(200);
    const result = (await app.inject("/api/leaderboard")).json();
    expect(result.standings).not.toContainEqual(expect.objectContaining({ strategyId: strategy.id }));
    expect(result.matrix).not.toHaveProperty(strategy.id);
    expect((await app.inject(`/api/matches/${summary.id}`)).statusCode).toBe(200);
  });

  it("seeds built-in strategies, prompt registry, and serves /llms.txt", async () => {
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().strategies).toBe(4);
    expect(health.json().activePromptVersion).toMatch(VERSION_REGEX);
    activePromptVersion = health.json().activePromptVersion;

    const llms = await app.inject({ method: "GET", url: "/llms.txt" });
    expect(llms.statusCode).toBe(200);
    expect(llms.headers["content-type"]).toContain("text/plain");
    expect(llms.body).toContain(activePromptVersion);
    expect(llms.body).toContain("/api/env/public/strategies/sparring");

    const latest = await app.inject({ method: "GET", url: "/api/prompts/latest" });
    expect(latest.statusCode).toBe(200);
    expect(latest.json().prompt.version).toBe(activePromptVersion);
  });

  it("serves runnable Round 1 examples to Public and Auto Eval players", async () => {
    const { environment } = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json();
    for (const envId of ["public", environment.id]) {
      const api = `/api/env/${envId}`;
      for (const gameVariant of ["classic", "tactical-fog"]) {
        const guide = await app.inject(`${api}/games/${gameVariant}/llms.txt`);
        const code = guide.body.match(/```(?:js|javascript)\s+([\s\S]*?)```/)?.[1];
        expect(code).toBeTruthy();
        const result = await app.inject({
          method: "POST", url: `${api}/strategies/validate`, payload: { gameVariant, code }
        });
        const { report } = result.json();
        expect(report.valid, `${gameVariant}: ${JSON.stringify(report.stages)}`).toBe(true);
      }
    }
  });

  it("points first-time and returning players to the same rules: the game's spec and reference code", async () => {
    const { environment } = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json();
    for (const envId of ["public", environment.id]) {
      for (const variant of ["classic", "tactical-fog"]) {
        const game = `/api/env/${envId}/games/${variant}`;
        for (const file of ["llms.txt", "llms-iterate.txt"]) {
          const guide = (await app.inject(`${game}/${file}`)).body;
          expect(guide, `${variant}/${file}`).toContain(`${game}/spec`);
          expect(guide, `${variant}/${file}`).toContain(`${game}/reference`);
          expect(guide, `${variant}/${file}`).not.toContain("```json");
        }
      }
    }
  });

  it("publishes immutable YYYYMMDD-HHMMSS prompt versions and supports activation", async () => {
    const assigned = (await app.inject("/api/env/public/games/classic/llms.txt")).body;
    const created = await app.inject({
      method: "POST",
      url: "/api/prompts",
      payload: {
        title: "Improved Ricochet Prompt",
        changelog: "Added 2-bounce safety advice",
        content: "# Custom Prompt {{PROMPT_VERSION}} at {{BASE_URL}}\nDevelop locally, validate, spar, and submit.",
        activate: true
      }
    });
    expect(created.statusCode).toBe(201);
    const newVer = created.json().prompt.version;
    const pinned = await app.inject(`/api/env/public/prompts/${activePromptVersion}?format=text`);
    expect(pinned.body).toBe(assigned);
    expect(newVer).toMatch(VERSION_REGEX);
    expect(newVer).not.toBe(activePromptVersion);

    // Re-activate original prompt cleanly
    const reactivated = await app.inject({
      method: "POST",
      url: `/api/prompts/${activePromptVersion}/activate`
    });
    expect(reactivated.statusCode).toBe(200);
    expect(reactivated.json().prompt.isActive).toBe(true);
  });

  it("enforces model & promptVersion, validates strategies, supports PATCH & DELETE", async () => {
    // Missing model/promptVersion rejected with 400
    const missingMeta = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: { name: "NoMetaBot", code: STARTER_TEMPLATE_CODE }
    });
    expect(missingMeta.statusCode).toBe(400);

    // Unknown promptVersion rejected with 400
    const badPrompt = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "BadPromptBot",
        model: "claude-opus-4-6",
        promptVersion: "99999999-000000",
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(badPrompt.statusCode).toBe(400);

    // Invalid strategy code rejected with 422
    const badCode = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "BadBot",
        model: "gpt-5.4",
        promptVersion: activePromptVersion,
        code: `function decide() { return { drive: NaN, turn: 0, fire: false }; }`
      }
    });
    expect(badCode.statusCode).toBe(422);
    expect(badCode.json().report.valid).toBe(false);

    // Valid strategy submission returns YYYYMMDD-HHMMSS version and receipt
    const ok1 = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        model: "claude-opus-4-6",
        author: "Tester",
        agentHarness: "claude-code",
        promptVersion: activePromptVersion,
        description: "First version",
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(ok1.statusCode).toBe(201);
    const body1 = ok1.json();
    expect(body1.strategy.version).toMatch(VERSION_REGEX);
    expect(body1.strategy.model).toBe("claude-opus-4-6");
    expect(body1.strategy.promptVersion).toBe(activePromptVersion);
    expect(body1.receipt.viewUrl).toContain(`/submit?strategy=${body1.strategy.id}`);

    // Exact duplicate code and provenance returns 200 with duplicate=true
    const dup = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        model: "claude-opus-4-6",
        agentHarness: "claude-code",
        promptVersion: activePromptVersion,
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);

    // Same code under a different model is a distinct record, so a mislabeled receipt never absorbs a corrected one
    const relabeled = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        model: "gpt-5.4",
        agentHarness: "claude-code",
        promptVersion: activePromptVersion,
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(relabeled.statusCode).toBe(201);
    expect(relabeled.json().strategy.id).not.toBe(body1.strategy.id);
    expect(relabeled.json().strategy.model).toBe("gpt-5.4");

    // Updated code gets a distinct YYYYMMDD-HHMMSS version
    const ok2 = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        model: "claude-opus-4-6",
        promptVersion: activePromptVersion,
        code: STARTER_TEMPLATE_CODE + "\n// v2 tweak\n"
      }
    });
    expect(ok2.statusCode).toBe(201);
    expect(ok2.json().strategy.version).toMatch(VERSION_REGEX);
    expect(ok2.json().strategy.version).not.toBe(body1.strategy.version);

    // PATCH metadata updates name/model without altering immutable code
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/strategies/${ok2.json().strategy.id}`,
      payload: { name: "RenamedBot", model: "gemini-2.5-pro" }
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().strategy.name).toBe("RenamedBot");
    expect(patched.json().strategy.model).toBe("gemini-2.5-pro");

    // Bodyless DELETE succeeds
    const del = await app.inject({
      method: "DELETE",
      url: `/api/strategies/${ok2.json().strategy.id}`
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().ok).toBe(true);
  });

  it("runs ephemeral sparring without polluting the match database", async () => {
    const beforeMatches = (await app.inject({ method: "GET", url: "/api/matches" })).json().matches.length;

    const spar = await app.inject({
      method: "POST",
      url: "/api/strategies/sparring",
      payload: {
        code: STARTER_TEMPLATE_CODE,
        opponentIds: ["builtin-target-dummy"],
        seeds: [101],
        swapSeats: true,
        maxTicks: 200
      }
    });
    expect(spar.statusCode).toBe(200);
    const report = spar.json().report;
    expect(report.totalGames).toBe(2);
    expect(report.matches.length).toBe(2);
    expect(report.byOpponent[0].opponentName).toBe("TargetDummy");

    const afterMatches = (await app.inject({ method: "GET", url: "/api/matches" })).json().matches.length;
    expect(afterMatches).toBe(beforeMatches);
  });

  it("keeps public tournaments at 10 entries and 2,000 games, even with operator access", async () => {
    // No console token or passcode is configured here, so every request has operator access.
    const reply = await app.inject({
      method: "POST", url: "/api/tournaments", payload: { strategyIds: Array.from({ length: 11 }, (_, i) => `s${i}`) }
    });
    expect(reply.statusCode).toBe(400);
    expect(reply.json()).toEqual({ error: "Public tournaments accept 2 to 10 unique strategies." });
    const spec = (await app.inject("/api/env/public/games/classic/spec")).json();
    expect(spec.tournamentLimits).toEqual({ maxStrategies: 10, maxGames: 2000 });
  });

  it("runs matches, tournaments, and prompt-filtered leaderboard", async () => {
    const matchRes = await app.inject({
      method: "POST",
      url: "/api/matches",
      payload: {
        strategyIds: ["builtin-ricochet-sniper", "builtin-target-dummy"],
        seed: 1234,
        maxTicks: 300
      }
    });
    expect(matchRes.statusCode).toBe(201);

    const tourRes = await app.inject({
      method: "POST",
      url: "/api/tournaments",
      payload: {
        name: "Test Cup",
        strategyIds: ["builtin-ricochet-sniper", "builtin-chaser-bot"],
        mode: "1v1",
        seedCount: 1,
        baseSeed: 500,
        swapSeats: true
      }
    });
    expect(tourRes.statusCode).toBe(202);
    const tourId = tourRes.json().tournament.id;
    expect(tourRes.json().tournament.computeTarget).toBe("local");

    // Poll until async tournament completes
    let completed = false;
    let matchesCount = 0;
    let matchIds: string[] = [];
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const detail = await app.inject({ method: "GET", url: `/api/tournaments/${tourId}` });
      expect(detail.statusCode).toBe(200);
      if (detail.json().tournament.status === "completed") {
        completed = true;
        matchesCount = detail.json().matches.length;
        matchIds = detail.json().tournament.matchIds;
        break;
      }
    }
    expect(completed).toBe(true);
    expect(matchesCount).toBe(2);
    expect(matchIds).toHaveLength(2);
    // Summary polls and lists leave out per-game data, which grows with entries squared.
    const summary = (await app.inject(`/api/tournaments/${tourId}?matches=0`)).json();
    expect(Object.keys(summary)).toEqual(["tournament"]);
    expect(summary.tournament).toMatchObject({ id: tourId, status: "completed", completedMatches: 2, totalMatches: 2 });
    expect(summary.tournament).not.toHaveProperty("matchIds");
    const listed = (await app.inject("/api/tournaments")).json().tournaments.find((t: { id: string }) => t.id === tourId);
    expect(listed).toMatchObject({ id: tourId, completedMatches: 2, standings: summary.tournament.standings });
    expect(listed).not.toHaveProperty("matchIds");
    const analysisPath = `/api/env/public/strategies/builtin-chaser-bot/analysis?tournamentId=${tourId}`;
    const scoped = (await app.inject(analysisPath)).json().iterateBootstrapPrompt;
    expect(scoped).toContain(analysisPath);
    expect(scoped).toContain(`basedOnTournamentId="${tourId}"`);

    const lb = await app.inject({
      method: "GET",
      url: `/api/leaderboard?promptVersion=${encodeURIComponent(activePromptVersion)}`
    });
    expect(lb.statusCode).toBe(200);
    expect(lb.json().promptVersion).toBe(activePromptVersion);
    expect(lb.json().availablePromptVersions).toContain(activePromptVersion);
  });

  it("supports Round 2+ iterative prompts, strategy analysis post-mortem, and R1->R2 lineage", async () => {
    const llmsIter = await app.inject({ method: "GET", url: "/llms-iterate.txt" });
    expect(llmsIter.statusCode).toBe(200);
    expect(llmsIter.body).toContain("parentStrategyId");
    expect(llmsIter.body).toContain("/analysis");

    const iterPromptRes = await app.inject({ method: "GET", url: "/api/prompts/latest?kind=iterate" });
    expect(iterPromptRes.statusCode).toBe(200);
    const iterPv = iterPromptRes.json().prompt.version;
    expect(iterPromptRes.json().prompt.kind).toBe("iterate");

    // Submit R1 parent strategy
    const r1 = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "EvolveBot",
        model: "claude-opus-5-5",
        promptVersion: activePromptVersion,
        code: STARTER_TEMPLATE_CODE + "\n// r1\n"
      }
    });
    expect(r1.statusCode).toBe(201);
    const r1Id = r1.json().strategy.id;
    expect(r1.json().strategy.iterationRound).toBe(1);

    // Run a match so analysis has real telemetry
    await app.inject({
      method: "POST",
      url: "/api/matches",
      payload: { strategyIds: [r1Id, "builtin-ricochet-sniper"], seed: 901, maxTicks: 250 }
    });

    // Competitor source code is hidden from default GET /api/strategies & GET /api/strategies/:id,
    // while built-ins remain readable and ?includeCode=1 + /analysis return full code.
    const listRes = await app.inject({ method: "GET", url: "/api/strategies" });
    expect(listRes.statusCode).toBe(200);
    const listedAll = listRes.json().strategies as Array<{ id: string; isBuiltin: boolean; code: string }>;
    expect(listedAll.find((s) => s.id === "builtin-ricochet-sniper")?.code.length).toBeGreaterThan(50);
    expect(listedAll.find((s) => s.id === r1Id)?.code).toBe("");

    const hiddenSingle = await app.inject({ method: "GET", url: `/api/strategies/${r1Id}` });
    expect(hiddenSingle.json().strategy.code).toBe("");
    const fullSingle = await app.inject({ method: "GET", url: `/api/strategies/${r1Id}?includeCode=1` });
    expect(fullSingle.json().strategy.code).toContain("function decide");

    const analysisRes = await app.inject({ method: "GET", url: `/api/strategies/${r1Id}/analysis` });
    expect(analysisRes.statusCode).toBe(200);
    const analysisBody = analysisRes.json();
    expect(analysisBody.analysis.code).toContain("function decide");
    expect(analysisBody.analysis.scope.matchesAnalyzed).toBe(1);
    expect(analysisBody.analysis.byOpponent.length).toBe(1);
    const links = analysisBody.iterateBootstrapPrompt.match(/https?:\/\/\S+/g).map((url: string) => new URL(url));
    const analysisLink = links.find((url: URL) => url.pathname === `/api/env/public/strategies/${r1Id}/analysis`);
    expect(analysisLink?.search).toBe("");
    expect(analysisBody.iterateBootstrapPrompt).toContain(`parentStrategyId="${r1Id}"`);
    expect(analysisBody.iterateBootstrapPrompt).not.toContain("basedOnTournamentId=");

    // Submit R2 child strategy linked to R1
    const r2 = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "EvolveBot",
        model: "claude-opus-5-5",
        promptVersion: iterPv,
        parentStrategyId: r1Id,
        iterationNotes: "Improved ricochet dodge after R1 analysis",
        code: STARTER_TEMPLATE_CODE + "\n// r2 improved\n"
      }
    });
    expect(r2.statusCode).toBe(201);
    expect(r2.json().strategy.iterationRound).toBe(2);
    expect(r2.json().strategy.parentStrategyId).toBe(r1Id);

    // Leaderboard round filter separates initial vs iterated
    const lbIter = await app.inject({ method: "GET", url: "/api/leaderboard?round=iterated" });
    expect(lbIter.statusCode).toBe(200);
    const iterIds = lbIter.json().standings.map((s: { strategyId: string }) => s.strategyId);
    expect(iterIds).toContain(r2.json().strategy.id);
    expect(iterIds).not.toContain(r1Id);
  });
});

describe("Strategy analysis", () => {
  const stubValidation = (codeHash: string) => ({
    valid: true, codeHash, byteLength: 1, stages: [],
    metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] }
  });
  const register = (db: ArenaDatabase, name: string, code: string, gameVariant: GameVariant = "classic") =>
    db.createStrategy({
      gameVariant, name, code, model: "m", author: "a", agentHarness: "h", promptVersion: "p", description: "",
      validation: stubValidation(`${name}-${code.length}`)
    }).record;
  const analyze = (db: ArenaDatabase, s: StrategyRecord, tournamentId?: string) =>
    buildStrategyAnalysis(db, s, "http://x", "public", tournamentId);

  it("gives a strategy no tournament placement before its first game there", () => {
    const db = new ArenaDatabase(":memory:");
    const [a, b] = ["A", "B"].map((name) => register(db, name, `function decide() { return {}; } // ${name}`));
    const { standings, matrix } = computeRatings([a, b], []);
    db.saveTournament({
      id: "tour-queued", envId: "public", gameVariant: "classic", name: "Queued", status: "queued", mode: "1v1",
      strategyIds: [a.id, b.id], seeds: [1], swapSeats: false, standings, matrix, totalMatches: 2, completedMatches: 0,
      matchIds: [], computeTarget: "local", createdAt: new Date().toISOString()
    } as TournamentSummary);
    expect(analyze(db, a).tournaments).toEqual([]);
    db.close();
  });

  it("separates Tactical zone and collision deaths from direct fire, per tank", () => {
    const db = new ArenaDatabase(":memory:");
    const squads = ["Idle A", "Idle B"].map((name) =>
      register(db, name, `function decideSquad() { return {}; } // ${name}`, "tactical-fog"));
    db.saveMatch({ mode: "casual", replay: executeTacticalMatchInProcess(squads, 101).replay, durationMs: 1 });
    for (const s of squads) {
      const { summary } = analyze(db, s);
      expect(summary.tankDeathsByCause).toEqual({ directFire: 0, ricochet: 0, zone: 2, collision: 0, selfHit: 0, friendlyFire: 0 });
      expect(summary.deathsByDirect).toBe(0);
    }
    db.close();
  });

  it("does not record losses between non-winners of a free-for-all", () => {
    const db = new ArenaDatabase(":memory:");
    const bots = ["builtin-ricochet-sniper", "builtin-phantom-dodger", "builtin-chaser-bot"].map((id) => {
      const spec = BUILTIN_STRATEGIES.find((b) => b.id === id)!;
      return register(db, spec.name, spec.code);
    });
    // A fixed CPU clock keeps thinking stalls, and so the outcome, deterministic.
    let cpuUs = 0;
    const clock = vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: (cpuUs += 100), system: 0 }));
    const { replay } = executeMatchInProcess(bots, 101);
    clock.mockRestore();
    expect(replay.outcome).toBe("win");
    db.saveMatch({ mode: "casual", replay, durationMs: 1 });
    const { matrix } = computeRatings(bots, db.listMatchSummariesForStrategy(bots[0].id));
    for (const s of bots.filter((b) => b.id !== replay.winnerStrategyId)) {
      const { byOpponent, summary } = analyze(db, s);
      expect(summary.losses).toBe(1);
      expect(byOpponent.map((o) => [o.opponentId, o.wins, o.draws, o.losses])).toEqual([[replay.winnerStrategyId, 0, 0, 1]]);
      expect(Object.keys(matrix[s.id])).toEqual([replay.winnerStrategyId]);
    }
    db.close();
  });

  it("totals every eligible match and reports the bounded replay window", () => {
    const db = new ArenaDatabase(":memory:");
    const [a, b] = ["A", "B"].map((n) => register(db, n, `function decide() { return { drive: 0, turn: 0, fire: false }; } // ${n}`));
    const { replay } = executeMatchInProcess([a, b], 101, 5);
    for (let i = 0; i < ANALYSIS_REPLAY_LIMIT + 1; i++) db.saveMatch({ mode: "casual", replay, durationMs: 1 });
    db.saveMatch({ mode: "tournament", tournamentId: "cup", replay, durationMs: 1 });

    const all = analyze(db, a);
    expect(all.scope).toEqual({ tournamentId: null, eligibleMatches: 202, matchesAnalyzed: 200, truncated: true, excludedMatches: 0 });
    expect(all.summary.draws).toBe(202);
    expect(all.byOpponent[0].games).toBe(202);

    const cup = analyze(db, a, "cup");
    expect(cup.scope).toEqual({ tournamentId: "cup", eligibleMatches: 1, matchesAnalyzed: 1, truncated: false, excludedMatches: 0 });
    db.close();
  });

  it("stores producer highlights, defers compact replays to the backfill and pages older matches", async () => {
    const db = new ArenaDatabase(":memory:");
    const squads = ["Idle A", "Idle B"].map((name) =>
      register(db, name, `function decideSquad() { return {}; } // ${name}`, "tactical-fog"));
    const { replay } = executeTacticalMatchInProcess(squads, 101);
    const expected = extractMatchHighlights(replay);
    let missing = 0;
    db.onHighlightsMissing = () => { missing++; };

    const full = db.saveMatch({ mode: "casual", replay, durationMs: 1 });
    expect(full.highlights).toEqual(expected);
    const sent = db.saveMatch({ mode: "casual", replay: compactReplayForStorage(replay), durationMs: 1, highlights: expected });
    expect(sent.highlights).toEqual(expected);
    // Without producer highlights a compact replay is not re-simulated on the request path.
    const compact = db.saveMatch({ mode: "casual", replay: compactReplayForStorage(replay), durationMs: 1 });
    expect(compact.highlights).toBeUndefined();
    expect(missing).toBe(1);
    expect(db.listMatchIdsMissingHighlights(10)).toEqual([compact.id]);

    const backfill = startHighlightBackfill(db, ":memory:");
    backfill.kick();
    await vi.waitFor(() => expect(db.listMatchIdsMissingHighlights(10)).toEqual([]));
    await backfill.stop();
    expect(db.getMatch(compact.id)?.summary.highlights).toEqual(expected);

    // Matches saved in the same millisecond still page without gaps: id breaks the tie.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-19T00:00:00.000Z"));
      for (let i = 0; i < 3; i++) db.saveMatch({ mode: "casual", replay, durationMs: 1, highlights: expected });
    } finally {
      vi.useRealTimers();
    }
    const all = db.listMatches(10, "tactical-fog");
    expect(all).toHaveLength(6);
    const paged = [];
    for (let before; ;) {
      const page = db.listMatches(2, "tactical-fog", "public", before);
      if (!page.length) break;
      paged.push(...page);
      before = { createdAt: page.at(-1)!.createdAt, id: page.at(-1)!.id };
    }
    expect(paged.map((m) => m.id)).toEqual(all.map((m) => m.id));
    db.close();
  });

  it("gives up on a replay that keeps failing and still fills the rest of its batch", async () => {
    const db = new ArenaDatabase(":memory:");
    const squads = ["Idle A", "Idle B"].map((name) =>
      register(db, name, `function decideSquad() { return {}; } // ${name}`, "tactical-fog"));
    const { replay } = executeTacticalMatchInProcess(squads, 101);
    const [bad, good] = [0, 1].map(() => db.saveMatch({ mode: "casual", replay: compactReplayForStorage(replay), durationMs: 1 }));
    const real = db.computeMatchHighlights.bind(db);
    vi.spyOn(db, "computeMatchHighlights").mockImplementation((id) => {
      if (id === bad.id) throw new Error("worker crashed");
      return real(id);
    });
    const backfill = startHighlightBackfill(db, ":memory:");
    backfill.kick();
    await vi.waitFor(() => expect(db.listMatchIdsMissingHighlights(10)).toEqual([]));
    await backfill.stop();
    expect(db.getMatch(bad.id)?.summary.highlights).toBeUndefined();
    expect(db.getMatch(good.id)?.summary.highlights).toEqual(extractMatchHighlights(replay));
    db.close();
  });

  it("accepts producer highlights only when every count is a non-negative integer", () => {
    const counts = { ricochetKills: 1, selfKills: 0, zoneKills: 0, bounces: 3, shots: 9 };
    expect(sanitizeHighlights(counts, "classic")).toEqual(counts);
    expect(sanitizeHighlights({ ...counts, shots: -1 }, "classic")).toBeNull();
    expect(sanitizeHighlights({ ...counts, bounces: 1.5 }, "classic")).toBeNull();
    expect(sanitizeHighlights(counts, "tactical-fog")).toBeNull();
    const tactical = { ...counts, rearHits: 0, ramHits: 1, resupplies: 2, ricochetHits: 0 };
    expect(sanitizeHighlights({ ...tactical, extra: "x" }, "tactical-fog")).toEqual(tactical);
  });

  it("excludes same-strategy matches from analysis like ratings, but keeps them replayable", () => {
    const db = new ArenaDatabase(":memory:");
    const s = register(db, "Mirror", "function decide() { return { drive: 1, turn: 0, fire: true }; }");
    const { replay } = executeMatchInProcess([s, s], 101, 200);
    const saved = db.saveMatch({ mode: "casual", replay, durationMs: 1 });

    const report = analyze(db, s);
    expect(report.scope).toMatchObject({ eligibleMatches: 0, matchesAnalyzed: 0, excludedMatches: 1 });
    expect([report.summary.wins, report.summary.draws, report.summary.losses, report.summary.winRate]).toEqual([0, 0, 0, 0]);
    expect(report.byOpponent).toEqual([]);
    expect(computeRatings([s], db.listMatchSummariesForStrategy(s.id)).standings[0].games).toBe(0);
    expect(db.getMatch(saved.id)?.replay.participants).toHaveLength(2);
    db.close();
  });
});
