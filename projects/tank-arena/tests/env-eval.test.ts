import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../src/server/index.js";
import { TACTICAL_STARTER_TEMPLATE_CODE } from "../src/builtins/tacticalStrategies.js";

describe("Environment-First Isolation (public vs 64-hex private) & Auto Eval API", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createServer(":memory:");
  });

  afterAll(async () => {
    await app.close();
  });

  it("isolates strategies, prompts, matches, and tournaments across environments and enforces blindMode", async () => {
    // 1. Create a 64-hex blind private environment
    const envRes = await app.inject({
      method: "POST",
      url: "/api/env",
      payload: { label: "Fairness Test Env", blindMode: true }
    });
    expect(envRes.statusCode).toBe(201);
    const envId: string = envRes.json().environment.id;
    expect(envId).toMatch(/^[0-9a-f]{64}$/);
    expect(envRes.json().environment.blindMode).toBe(true);

    // 2. Env-scoped llms.txt points strictly to /api/env/<envId> AND uses non-interactive headless Auto Eval instructions
    const llmsRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/games/tactical-fog/llms.txt`
    });
    expect(llmsRes.statusCode).toBe(200);
    expect(llmsRes.body).toContain(`/api/env/${envId}`);
    expect(llmsRes.body).toContain("decideSquad");
    expect(llmsRes.body).toContain("Autonomous Headless Execution");
    expect(llmsRes.body).toContain("Submit Directly (No User Confirmation)");
    expect(llmsRes.body).not.toContain("**Confirm** `name`");

    // Private R2+ iterate guide also strips interactive confirmation
    const llmsIterRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/games/tactical-fog/llms-iterate.txt`
    });
    expect(llmsIterRes.statusCode).toBe(200);
    expect(llmsIterRes.body).toContain("Submit Linked Child Directly (No User Confirmation)");
    expect(llmsIterRes.body).not.toContain("confirm with user");

    // Public env llms.txt keeps interactive confirmation guidance
    const pubLlmsRes = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/llms.txt"
    });
    expect(pubLlmsRes.statusCode).toBe(200);
    expect(pubLlmsRes.body).toContain("**Confirm** `name`");
    expect(pubLlmsRes.body).not.toContain("Autonomous Headless Execution");

    // 3. Submit a custom tactical strategy inside the private env
    const specRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/games/tactical-fog/spec`
    });
    const promptVersion = specRes.json().activePromptVersion;

    const subRes = await app.inject({
      method: "POST",
      url: `/api/env/${envId}/strategies`,
      payload: {
        gameVariant: "tactical-fog",
        name: "Pi-Gemini4Neon-01",
        model: "gemini-4-neon",
        author: "AutoEval",
        agentHarness: "pi",
        promptVersion,
        description: "Private env test strategy",
        code: TACTICAL_STARTER_TEMPLATE_CODE
      }
    });
    expect(subRes.statusCode).toBe(201);
    const privStratId: string = subRes.json().strategy.id;

    // 4. BlindMode MUST strip custom strategy source code even if ?includeCode=1 is passed!
    const peekRes = await app.inject({
      method: "GET",
      url: `/api/env/${envId}/strategies/${privStratId}?includeCode=1`
    });
    expect(peekRes.statusCode).toBe(200);
    expect(peekRes.json().strategy.code).toBe("");

    // 5. Public environment MUST NOT see private environment's strategy
    const pubList = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/strategies"
    });
    expect(pubList.statusCode).toBe(200);
    expect(pubList.json().strategies.some((s: { id: string }) => s.id === privStratId)).toBe(false);

    // 6. Env-scoped prompt publication must NOT alter public prompts
    const pubPromptsBefore = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/prompts"
    });
    const privPromptCreate = await app.inject({
      method: "POST",
      url: `/api/env/${envId}/prompts`,
      payload: {
        gameVariant: "tactical-fog",
        kind: "initial",
        title: "Custom Private Env Prompt",
        changelog: "Env isolation test",
        content: "Private env prompt content with enough length to pass validation check easily."
      }
    });
    expect(privPromptCreate.statusCode).toBe(201);
    const pubPromptsAfter = await app.inject({
      method: "GET",
      url: "/api/env/public/games/tactical-fog/prompts"
    });
    expect(pubPromptsAfter.json().activeInitialVersion).toBe(pubPromptsBefore.json().activeInitialVersion);
  });

  it("creates, claims, updates, and cancels an Automated Eval Experiment with a fresh 64-hex env", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/api/eval/experiments",
      payload: {
        name: "Pi vs Codex Top Models",
        gameVariant: "tactical-fog",
        totalRounds: 2,
        seedCount: 3,
        concurrency: 2,
        timeoutSec: 600,
        maxTotalCostUsd: 15,
        competitors: [
          { key: "pi-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
          { key: "codex-astra", cli: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" },
          { key: "agy-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" }
        ]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const { experiment, urls } = createRes.json();
    expect(experiment.envId).toMatch(/^[0-9a-f]{64}$/);
    expect(experiment.rounds.length).toBe(2);
    expect(experiment.rounds[0].tasks.length).toBe(3);
    expect(experiment.competitors.some((c: { cli: string }) => c.cli === "antigravity")).toBe(true);
    expect(urls.evalDashboard).toContain(`/env/${experiment.envId}/eval`);

    // Host runner claims the queued experiment
    const claimRes = await app.inject({
      method: "POST",
      url: "/api/eval/runner/claim",
      payload: { runnerId: "test-runner" }
    });
    expect(claimRes.statusCode).toBe(200);
    expect(claimRes.json().experiment.id).toBe(experiment.id);
    expect(claimRes.json().experiment.status).toBe("running");

    // Fetch live progress via 64-hex capability URL
    const viewRes = await app.inject({
      method: "GET",
      url: `/api/env/${experiment.envId}/eval`
    });
    expect(viewRes.statusCode).toBe(200);
    expect(viewRes.json().experiment.status).toBe("running");

    // Cancel experiment
    const cancelRes = await app.inject({
      method: "POST",
      url: `/api/env/${experiment.envId}/eval/cancel`
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().experiment.status).toBe("cancelled");
  });

  it("gates /api/console/:token/* strictly behind EVAL_CONSOLE_TOKEN when configured", async () => {
    const prevToken = process.env.EVAL_CONSOLE_TOKEN;
    const validToken = "a".repeat(64);
    const badToken = "b".repeat(64);
    process.env.EVAL_CONSOLE_TOKEN = validToken;
    const gatedApp = await createServer(":memory:");
    try {
      const denied = await gatedApp.inject({ method: "GET", url: `/api/console/${badToken}/status` });
      expect(denied.statusCode).toBe(404);

      const allowed = await gatedApp.inject({ method: "GET", url: `/api/console/${validToken}/status` });
      expect(allowed.statusCode).toBe(200);
      expect(Array.isArray(allowed.json().experiments)).toBe(true);

      const created = await gatedApp.inject({
        method: "POST",
        url: `/api/console/${validToken}/experiments`,
        payload: {
          name: "Console Token Run",
          gameVariant: "tactical-fog",
          totalRounds: 1,
          seedCount: 2,
          competitors: [
            { key: "pi-neon", cli: "pi", model: "gemini-4-neon" },
            { key: "agy-neon", cli: "antigravity", model: "gemini-4-neon" }
          ]
        }
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().experiment.competitors[1].cli).toBe("antigravity");

      // Reject incompatible CLI + model pair (antigravity with non-Gemini)
      const badCombo = await gatedApp.inject({
        method: "POST",
        url: `/api/console/${validToken}/experiments`,
        payload: {
          name: "Bad Combo",
          gameVariant: "tactical-fog",
          totalRounds: 1,
          seedCount: 2,
          competitors: [
            { key: "pi-neon", cli: "pi", model: "gemini-4-neon" },
            { key: "agy-gpt", cli: "antigravity", model: "gpt-6.3-astra" }
          ]
        }
      });
      expect(badCombo.statusCode).toBe(400);

      // Disambiguate strategyName when same cli+model uses different reasoning efforts
      const sameModel = await gatedApp.inject({
        method: "POST",
        url: `/api/console/${validToken}/experiments`,
        payload: {
          name: "Effort Matrix",
          gameVariant: "classic",
          totalRounds: 1,
          seedCount: 2,
          competitors: [
            { key: "pi-neon-low", cli: "pi", model: "gemini-4-neon", reasoningEffort: "low" },
            { key: "pi-neon-high", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" }
          ]
        }
      });
      expect(sameModel.statusCode).toBe(201);
      const taskNames = sameModel.json().experiment.rounds[0].tasks.map((t: { strategyName: string }) => t.strategyName);
      expect(new Set(taskNames).size).toBe(2);

      // Blind env blocks unauthenticated DELETE/PATCH on strategies
      const blindEnvId = created.json().experiment.envId;
      const stratList = await gatedApp.inject({
        method: "GET",
        url: `/api/env/${blindEnvId}/games/tactical-fog/strategies`
      });
      const firstId = stratList.json().strategies[0].id;
      const delDenied = await gatedApp.inject({
        method: "DELETE",
        url: `/api/env/${blindEnvId}/strategies/${firstId}`
      });
      expect(delDenied.statusCode).toBe(403);
    } finally {
      await gatedApp.close();
      if (prevToken === undefined) delete process.env.EVAL_CONSOLE_TOKEN;
      else process.env.EVAL_CONSOLE_TOKEN = prevToken;
    }
  });
});
