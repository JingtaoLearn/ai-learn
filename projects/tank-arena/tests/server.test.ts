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
    expect(llms.body).toContain("/api/strategies/sparring");

    const latest = await app.inject({ method: "GET", url: "/api/prompts/latest" });
    expect(latest.statusCode).toBe(200);
    expect(latest.json().prompt.version).toBe(activePromptVersion);
  });

  it("publishes immutable YYYYMMDD-HHMMSS prompt versions and supports activation", async () => {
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

    const lb = await app.inject({
      method: "GET",
      url: `/api/leaderboard?promptVersion=${encodeURIComponent(activePromptVersion)}`
    });
    expect(lb.statusCode).toBe(200);
    expect(lb.json().promptVersion).toBe(activePromptVersion);
    expect(lb.json().availablePromptVersions).toContain(activePromptVersion);
  });
});
