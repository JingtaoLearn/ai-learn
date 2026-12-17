import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../src/server/index.js";
import { STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";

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

  it("gives first-time and returning players the same rules as their game spec", async () => {
    const { environment } = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json();
    for (const envId of ["public", environment.id]) {
      for (const variant of ["classic", "tactical-fog"]) {
        const game = `/api/env/${envId}/games/${variant}`;
        const spec = (await app.inject(`${game}/spec`)).json();
        for (const file of ["llms.txt", "llms-iterate.txt"]) {
          const guide = (await app.inject(`${game}/${file}`)).body;
          const rules = guide.match(/```json\s+([\s\S]*?)```/)?.[1];
          expect(JSON.parse(rules ?? "null"), `${variant}/${file}`).toEqual(spec.rules);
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

    // Exact duplicate code returns 200 with duplicate=true
    const dup = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        model: "claude-opus-4-6",
        promptVersion: activePromptVersion,
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);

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
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const detail = await app.inject({ method: "GET", url: `/api/tournaments/${tourId}` });
      expect(detail.statusCode).toBe(200);
      if (detail.json().tournament.status === "completed") {
        completed = true;
        matchesCount = detail.json().matches.length;
        break;
      }
    }
    expect(completed).toBe(true);
    expect(matchesCount).toBe(2);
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
