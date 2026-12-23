import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";
import { ArenaDatabase } from "../src/server/db.js";
import { createServer } from "../src/server/index.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import type { StrategyRecord } from "../src/shared/types.js";

const consoleToken = "c".repeat(64);
const workerSecret = "protected-worker-secret".padEnd(32, "-");
const admin = { "x-eval-console-token": consoleToken };
const importUrl = (envId: string, token = consoleToken) => `/api/console/${token}/env/${envId}/strategies/import`;
const MARKER = "PROTECTED-SOURCE-MARKER";
const secretCode = (n: number) => `// ${MARKER}-${n}\n${STARTER_TEMPLATE_CODE}`;

describe("protected strategies", () => {
  let app: FastifyInstance;
  let sourceEnv: string;
  let r1: StrategyRecord;
  let r2: StrategyRecord;
  let copy: StrategyRecord;

  const submit = async (envId: string, name: string, code: string, extra: Record<string, unknown> = {}, headers = {}) =>
    app.inject({
      method: "POST", url: `/api/env/${envId}/strategies`, headers,
      payload: { name, model: "gpt-test", promptVersion: "manual", agentHarness: "codex", code, ...extra }
    });

  beforeAll(async () => {
    vi.stubEnv("EVAL_CONSOLE_TOKEN", consoleToken);
    vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
    try {
      app = await createServer(":memory:");
    } finally {
      vi.unstubAllEnvs();
    }
    // A blind private environment stands in for an Auto Eval experiment's.
    sourceEnv = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json().environment.id;
    r1 = (await submit(sourceEnv, "Codex-Test-R1", secretCode(1))).json().strategy;
    const r2Res = await submit(sourceEnv, "Codex-Test-R2", secretCode(2), {
      parentStrategyId: r1.id, iterationNotes: "Dodges bank shots", description: "R2 of the lineage"
    });
    expect(r2Res.statusCode).toBe(201);
    r2 = r2Res.json().strategy;
    expect(r2.iterationRound).toBe(2);
    // Two validations; under the full suite's load they outlast the default 10 s hook timeout.
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  it("imports a protected copy without lineage, records provenance and returns the full record to the admin", async () => {
    expect((await app.inject({ method: "POST", url: importUrl("public", "d".repeat(64)), payload: { items: [] } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: importUrl("public"), payload: { items: [] } })).statusCode).toBe(400);

    const res = await app.inject({
      method: "POST", url: importUrl("public"),
      payload: { items: [{ sourceStrategyId: r2.id, name: "Benchmark-Codex", author: "Arena" }], protect: true }
    });
    expect(res.statusCode).toBe(201);
    const [item] = res.json().items;
    expect(item.created).toBe(true);
    copy = item.strategy;
    expect(copy.id).not.toBe(r2.id);
    expect(copy).toMatchObject({
      envId: "public", gameVariant: "classic", name: "Benchmark-Codex", author: "Arena", model: "gpt-test",
      agentHarness: "codex", promptVersion: "manual", version: r2.version, codeHash: r2.codeHash,
      code: secretCode(2), description: "R2 of the lineage",
      parentStrategyId: null, basedOnTournamentId: null, iterationRound: 1, seatId: null,
      codeProtected: true, sourceStrategyId: r2.id, sourceEnvId: sourceEnv
    });
    expect(copy.validation).toEqual(r2.validation);
    // Notes can describe or quote the hidden code.
    expect(copy.iterationNotes ?? "").toBe("");
  });

  it("returns the existing copy on a rerun instead of creating a duplicate", async () => {
    const again = await app.inject({
      method: "POST", url: importUrl("public"),
      payload: { items: [{ sourceStrategyId: r2.id, name: "Benchmark-Codex" }], protect: true }
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().items).toEqual([expect.objectContaining({ created: false, strategy: expect.objectContaining({ id: copy.id }) })]);
    const named = (await app.inject({ url: "/api/strategies", headers: admin })).json().strategies
      .filter((s: StrategyRecord) => s.sourceStrategyId === r2.id);
    expect(named).toHaveLength(1);
  });

  it("refuses built-ins, missing sources and taken names, creating nothing from a refused batch", async () => {
    const run = (items: unknown[]) => app.inject({ method: "POST", url: importUrl("public"), payload: { items, protect: true } });
    expect((await run([{ sourceStrategyId: "builtin-chaser-bot" }])).statusCode).toBe(400);
    expect((await run([{ sourceStrategyId: "strat-missing" }])).statusCode).toBe(404);
    // r1's name is free, but the batch fails on its second item, so r1 is not copied either.
    expect((await run([{ sourceStrategyId: r1.id }, { sourceStrategyId: "strat-missing" }])).statusCode).toBe(404);
    expect((await run([{ sourceStrategyId: r1.id, name: "benchmark-codex" }])).statusCode).toBe(409);
    expect((await run([{ sourceStrategyId: r1.id, name: "chaserbot" }])).statusCode).toBe(409);
    expect((await run([{ sourceStrategyId: r1.id, name: "x".repeat(49) }])).statusCode).toBe(400);
    const listed = (await app.inject({ url: "/api/strategies", headers: admin })).json().strategies;
    expect(listed.some((s: StrategyRecord) => s.sourceStrategyId === r1.id)).toBe(false);
  });

  it("never gives protected code or provenance to a non-admin, on any read path, but does to an admin", async () => {
    const hidden = (s: StrategyRecord) => {
      expect(s).toMatchObject({ id: copy.id, code: "", codeProtected: true });
      expect(s).not.toHaveProperty("sourceEnvId");
      expect(s).not.toHaveProperty("sourceStrategyId");
    };
    const find = (list: StrategyRecord[]) => list.find((s) => s.id === copy.id)!;
    for (const url of [
      "/api/strategies?includeCode=1", "/api/env/public/strategies?includeCode=true",
      "/api/env/public/games/classic/strategies?includeCode=1"
    ]) {
      hidden(find((await app.inject(url)).json().strategies));
      expect(find((await app.inject({ url, headers: admin })).json().strategies)).toMatchObject({
        code: secretCode(2), sourceEnvId: sourceEnv
      });
    }
    hidden((await app.inject(`/api/strategies/${copy.id}?includeCode=1`)).json().strategy);
    expect((await app.inject({ url: `/api/env/public/strategies/${copy.id}?includeCode=1`, headers: admin })).json().strategy)
      .toMatchObject({ code: secretCode(2), sourceStrategyId: r2.id });
    // Without includeCode nobody gets code, admin included, as before.
    expect((await app.inject({ url: `/api/strategies/${copy.id}`, headers: admin })).json().strategy.code).toBe("");

    const analysis = await app.inject(`/api/strategies/${copy.id}/analysis`);
    expect(analysis.statusCode).toBe(200);
    expect(analysis.json().analysis.code).toBe("");
    expect(analysis.body).not.toContain(MARKER);
    expect((await app.inject({ url: `/api/strategies/${copy.id}/analysis`, headers: admin })).json().analysis.code)
      .toBe(secretCode(2));
    // An unprotected public strategy keeps today's behaviour: code on request and in its analysis.
    const open = (await submit("public", "Open-Entry", STARTER_TEMPLATE_CODE)).json().strategy;
    expect(open.code).toBe(STARTER_TEMPLATE_CODE);
    expect((await app.inject(`/api/strategies/${open.id}?includeCode=1`)).json().strategy.code).toBe(STARTER_TEMPLATE_CODE);
    expect((await app.inject(`/api/strategies/${open.id}/analysis`)).json().analysis.code).toBe(STARTER_TEMPLATE_CODE);
  });

  it("hides protected code and provenance in an experiment's status listing", async () => {
    const created = await app.inject({
      method: "POST", url: `/api/console/${consoleToken}/experiments`,
      payload: { competitors: [{ cli: "pi", model: "model-a" }, { cli: "pi", model: "model-b" }] }
    });
    expect(created.statusCode).toBe(201);
    const { envId } = created.json().experiment;
    const imported = await app.inject({
      method: "POST", url: importUrl(envId), payload: { items: [{ sourceStrategyId: r1.id }] }
    });
    expect(imported.statusCode).toBe(201);
    const seeded = imported.json().items[0].strategy as StrategyRecord;
    expect(seeded).toMatchObject({ codeProtected: true, name: r1.name });
    const listed = (await app.inject(`/api/env/${envId}/eval`)).json().strategies.find((s: StrategyRecord) => s.id === seeded.id);
    expect(listed).toMatchObject({ code: "", codeProtected: true });
    expect(listed).not.toHaveProperty("sourceEnvId");
    const forAdmin = (await app.inject({ url: `/api/env/${envId}/eval`, headers: admin })).json().strategies
      .find((s: StrategyRecord) => s.id === seeded.id);
    expect(forAdmin).toMatchObject({ code: "", sourceEnvId: sourceEnv });
    await app.inject({ method: "POST", url: `/api/console/${consoleToken}/env/${envId}/cancel` });
  });

  it("refuses PATCH, DELETE and a reused name to non-admins, and allows admins", async () => {
    const patch = (headers = {}) => app.inject({
      method: "PATCH", url: `/api/strategies/${copy.id}`, headers, payload: { description: "edited" }
    });
    expect((await patch()).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/api/strategies/${copy.id}` })).statusCode).toBe(403);
    // Another entry cannot take the benchmark's name, by submission or rename.
    expect((await submit("public", "benchmark-CODEX", STARTER_TEMPLATE_CODE)).statusCode).toBe(409);
    const other = (await submit("public", "Other-Entry", STARTER_TEMPLATE_CODE)).json().strategy;
    expect((await app.inject({
      method: "PATCH", url: `/api/strategies/${other.id}`, payload: { name: "Benchmark-Codex" }
    })).statusCode).toBe(409);

    const edited = await patch(admin);
    expect(edited.statusCode).toBe(200);
    expect(edited.json().strategy).toMatchObject({ description: "edited", code: secretCode(2) });
    expect((await app.inject(`/api/strategies/${copy.id}?includeCode=1`)).json().strategy.code).toBe("");
  });

  it("plays protected strategies in matches and tournaments without leaking their code", async () => {
    const match = await app.inject({
      method: "POST", url: "/api/matches", payload: { strategyIds: [copy.id, "builtin-target-dummy"], seed: 7, maxTicks: 200 }
    });
    expect(match.statusCode).toBe(201);
    expect(match.body).not.toContain(MARKER);

    const tour = await app.inject({
      method: "POST", url: "/api/tournaments",
      payload: { name: "Benchmark Cup", strategyIds: [copy.id, "builtin-chaser-bot"], seedCount: 1, baseSeed: 900, swapSeats: false }
    });
    expect(tour.statusCode).toBe(202);
    const tourId = tour.json().tournament.id;
    let detail;
    for (let i = 0; i < 200; i++) {
      detail = await app.inject(`/api/tournaments/${tourId}`);
      if (["completed", "failed"].includes(detail.json().tournament.status)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(detail!.json().tournament.status).toBe("completed");
    expect(detail!.json().matches).toHaveLength(1);
    expect(detail!.body).not.toContain(MARKER);
    const replay = await app.inject(`/api/matches/${detail!.json().matches[0].id}`);
    expect(replay.statusCode).toBe(200);
    expect(replay.body).not.toContain(MARKER);
    const board = await app.inject("/api/leaderboard?games=all");
    expect(board.json().standings.some((r: { strategyId: string }) => r.strategyId === copy.id)).toBe(true);
    expect(board.body).not.toContain(MARKER);

    // Sparring against it runs on the server too, and reports no code.
    const spar = await app.inject({
      method: "POST", url: "/api/strategies/sparring",
      payload: { code: STARTER_TEMPLATE_CODE, opponentIds: [copy.id], seeds: [11], swapSeats: false, maxTicks: 200 }
    });
    expect(spar.statusCode).toBe(200);
    expect(spar.body).not.toContain(MARKER);

    expect((await app.inject({ method: "DELETE", url: `/api/strategies/${copy.id}`, headers: admin })).statusCode).toBe(200);
  });
});

describe("protected strategy storage", () => {
  it("adds the columns to a database that lacks them and keeps its rows unprotected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arena-protected-"));
    const file = join(dir, "arena.db");
    try {
      const validation = await validateStrategyCode(STARTER_TEMPLATE_CODE);
      const before = new ArenaDatabase(file);
      const { record } = before.createStrategy({
        name: "Legacy", model: "m", author: "a", agentHarness: "api", promptVersion: "manual",
        description: "", code: STARTER_TEMPLATE_CODE, validation
      });
      before.close();

      const legacy = new DatabaseSync(file);
      for (const column of ["code_protected", "source_strategy_id", "source_env_id"]) {
        legacy.exec(`ALTER TABLE strategies DROP COLUMN ${column}`);
      }
      legacy.close();

      const db = new ArenaDatabase(file);
      try {
        expect(db.getStrategy(record.id)).toMatchObject({ id: record.id, codeProtected: false });
        expect(db.getStrategy(record.id)).not.toHaveProperty("sourceEnvId");
        const res = db.importStrategies("public", [{ sourceStrategyId: record.id, name: "Legacy-Copy" }], true);
        expect("items" in res && res.items[0].strategy).toMatchObject({ codeProtected: true, sourceStrategyId: record.id });
        const copyId = "items" in res ? res.items[0].strategy.id : "";
        // Only an explicit admin flag deletes a protected row.
        expect(db.deleteStrategy(copyId)).toMatchObject({ deleted: false });
        expect(db.getStrategy(copyId)).not.toBeNull();
        expect(db.deleteStrategy(copyId, undefined, { allowProtected: true })).toEqual({ deleted: true });
        expect(db.deleteStrategy(record.id)).toEqual({ deleted: true });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
