import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import type { MatchSummary, StrategyRecord, TournamentSummary } from "../shared/types.js";
import { DEFAULT_RULES } from "../engine/index.js";
import { AI_PROMPT_SPEC, STARTER_TEMPLATE_CODE } from "../builtins/strategies.js";
import { validateStrategyCode } from "../sandbox/validator.js";
import { runMatch } from "../sandbox/runner.js";
import { ArenaDatabase } from "./db.js";
import { computeRatings } from "./rating.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), "data/tank-arena.db");
const PUBLIC_DIR = path.resolve(__dirname, "../public");

export async function createServer(dbPath = DB_PATH) {
  const db = new ArenaDatabase(dbPath);
  await db.seedBuiltins();

  const app = Fastify({
    logger: process.env.NODE_ENV !== "test",
    bodyLimit: 256 * 1024
  });

  app.get("/api/health", async () => ({
    status: "ok",
    strategies: db.listStrategies().length,
    timestamp: new Date().toISOString()
  }));

  app.get("/api/spec", async () => ({
    version: "v1",
    requiredFunction: "function decide(state, memory) -> { drive, turn, fire }",
    optionalFunction: "function init(meta, memory) -> void",
    limits: {
      maxCodeBytes: 65536,
      avgTickMs: 8,
      peakTickMs: 25,
      maxStrikes: 3
    },
    rules: DEFAULT_RULES,
    starterTemplate: STARTER_TEMPLATE_CODE,
    aiPrompt: AI_PROMPT_SPEC
  }));

  app.get("/api/strategies", async () => ({
    strategies: db.listStrategies()
  }));

  app.get<{ Params: { id: string } }>("/api/strategies/:id", async (req, reply) => {
    const strategy = db.getStrategy(req.params.id);
    if (!strategy) return reply.code(404).send({ error: "Strategy not found." });
    return { strategy };
  });

  app.post<{ Body: { code?: string } }>("/api/strategies/validate", async (req, reply) => {
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const report = await validateStrategyCode(code);
    return reply.code(200).send({ report });
  });

  app.post<{
    Body: { name?: string; author?: string; description?: string; code?: string };
  }>("/api/strategies", async (req, reply) => {
    const name = (req.body?.name || "").trim();
    const author = (req.body?.author || "Anonymous").trim();
    const description = (req.body?.description || "").trim();
    const code = typeof req.body?.code === "string" ? req.body.code : "";

    if (!name || name.length > 48) {
      return reply.code(400).send({ error: "Strategy name is required (1-48 characters)." });
    }

    const report = await validateStrategyCode(code);
    if (!report.valid) {
      return reply.code(422).send({
        error: "Strategy failed unified interface validation.",
        report
      });
    }

    const { record, duplicate } = db.createStrategy({
      name,
      author,
      description,
      code,
      validation: report
    });

    return reply.code(duplicate ? 200 : 201).send({
      strategy: record,
      duplicate,
      report
    });
  });

  app.delete<{ Params: { id: string } }>("/api/strategies/:id", async (req, reply) => {
    const res = db.deleteStrategy(req.params.id);
    if (!res.deleted) {
      return reply.code(400).send({ error: res.reason || "Cannot delete strategy." });
    }
    return { ok: true };
  });

  app.post<{
    Body: { strategyIds?: string[]; seed?: number; maxTicks?: number };
  }>("/api/matches", async (req, reply) => {
    const ids = Array.isArray(req.body?.strategyIds) ? req.body.strategyIds : [];
    if (ids.length < 2 || ids.length > 4) {
      return reply.code(400).send({ error: "Select between 2 and 4 strategies for a match." });
    }

    const strategies: StrategyRecord[] = [];
    for (const id of ids) {
      const s = db.getStrategy(id);
      if (!s) return reply.code(404).send({ error: `Strategy not found: ${id}` });
      strategies.push(s);
    }

    const seed =
      typeof req.body?.seed === "number" && Number.isFinite(req.body.seed)
        ? Math.floor(Math.abs(req.body.seed)) % 1000000
        : Math.floor(Math.random() * 900000) + 1000;
    const maxTicks =
      typeof req.body?.maxTicks === "number" && req.body.maxTicks >= 100 && req.body.maxTicks <= 2400
        ? Math.floor(req.body.maxTicks)
        : DEFAULT_RULES.maxTicks;

    const { replay, durationMs } = await runMatch(strategies, seed, maxTicks);
    const mode = strategies.length === 2 ? "1v1" : `ffa-${strategies.length}`;
    const summary = db.saveMatch({ mode, replay, durationMs });

    return reply.code(201).send({ summary, replay });
  });

  app.get<{ Querystring: { limit?: string } }>("/api/matches", async (req) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    return { matches: db.listMatches(limit) };
  });

  app.get<{ Params: { id: string } }>("/api/matches/:id", async (req, reply) => {
    const found = db.getMatch(req.params.id);
    if (!found) return reply.code(404).send({ error: "Match not found." });
    return found;
  });

  app.post<{
    Body: {
      name?: string;
      strategyIds?: string[];
      mode?: "1v1" | "ffa";
      seedCount?: number;
      baseSeed?: number;
      swapSeats?: boolean;
    };
  }>("/api/tournaments", async (req, reply) => {
    const rawIds = Array.isArray(req.body?.strategyIds) ? Array.from(new Set(req.body.strategyIds)) : [];
    const mode = req.body?.mode === "ffa" ? "ffa" : "1v1";
    if (rawIds.length < 2 || rawIds.length > 8) {
      return reply.code(400).send({ error: "Select between 2 and 8 unique strategies." });
    }
    if (mode === "ffa" && rawIds.length > 4) {
      return reply.code(400).send({ error: "Free-for-all mode supports up to 4 strategies per map." });
    }

    const strategies: StrategyRecord[] = [];
    for (const id of rawIds) {
      const s = db.getStrategy(id);
      if (!s) return reply.code(404).send({ error: `Strategy not found: ${id}` });
      strategies.push(s);
    }

    const seedCount = Math.min(10, Math.max(1, Math.floor(Number(req.body?.seedCount) || 3)));
    const baseSeed =
      typeof req.body?.baseSeed === "number" && Number.isFinite(req.body.baseSeed)
        ? Math.floor(Math.abs(req.body.baseSeed)) % 1000000
        : Math.floor(Math.random() * 50000) + 1000;
    const swapSeats = req.body?.swapSeats !== false;

    const seeds: number[] = [];
    for (let k = 0; k < seedCount; k++) {
      seeds.push(baseSeed + k * 17);
    }

    const tournamentId = `tour-${crypto.randomUUID().slice(0, 8)}`;
    const matchSummaries: MatchSummary[] = [];

    if (mode === "1v1") {
      // Round-robin pairs across all seeds, with optional seat swap to eliminate spawn bias
      for (let i = 0; i < strategies.length; i++) {
        for (let j = i + 1; j < strategies.length; j++) {
          for (const seed of seeds) {
            const first = await runMatch([strategies[i], strategies[j]], seed);
            matchSummaries.push(
              db.saveMatch({ tournamentId, mode: "1v1", replay: first.replay, durationMs: first.durationMs })
            );
            if (swapSeats) {
              const second = await runMatch([strategies[j], strategies[i]], seed);
              matchSummaries.push(
                db.saveMatch({ tournamentId, mode: "1v1", replay: second.replay, durationMs: second.durationMs })
              );
            }
          }
        }
      }
    } else {
      // Multi-player FFA with seat rotation per seed
      for (const seed of seeds) {
        const rotations = swapSeats ? strategies.length : 1;
        for (let rot = 0; rot < rotations; rot++) {
          const ordered = strategies.map((_, idx) => strategies[(idx + rot) % strategies.length]);
          const res = await runMatch(ordered, seed);
          matchSummaries.push(
            db.saveMatch({
              tournamentId,
              mode: `ffa-${strategies.length}`,
              replay: res.replay,
              durationMs: res.durationMs
            })
          );
        }
      }
    }

    const { standings, matrix } = computeRatings(strategies, matchSummaries);
    const summary: TournamentSummary = {
      id: tournamentId,
      name: (req.body?.name || "").trim() || `Arena Cup #${baseSeed}`,
      mode,
      strategyIds: rawIds,
      seeds,
      swapSeats,
      status: "completed",
      totalMatches: matchSummaries.length,
      standings,
      matrix,
      matchIds: matchSummaries.map((m) => m.id),
      createdAt: new Date().toISOString()
    };

    db.saveTournament(summary);
    return reply.code(201).send({ tournament: summary, matches: matchSummaries });
  });

  app.get("/api/tournaments", async () => ({
    tournaments: db.listTournaments(25)
  }));

  app.get<{ Params: { id: string } }>("/api/tournaments/:id", async (req, reply) => {
    const t = db.getTournament(req.params.id);
    if (!t) return reply.code(404).send({ error: "Tournament not found." });
    return { tournament: t };
  });

  app.get("/api/leaderboard", async () => {
    const strategies = db.listStrategies();
    const matches = db.listAllMatchesForRatings();
    const { standings, matrix } = computeRatings(strategies, matches);
    return { standings, matrix, totalMatches: matches.length };
  });

  // Serve built Vite SPA in production
  if (fs.existsSync(PUBLIC_DIR)) {
    await app.register(fastifyStatic, {
      root: PUBLIC_DIR,
      prefix: "/"
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) {
        return reply.code(404).send({ error: "API route not found." });
      }
      return reply.sendFile("index.html");
    });
  }

  app.addHook("onClose", async () => {
    db.close();
  });

  return app;
}

// Start HTTP server when executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createServer();
  await app.listen({ port: PORT, host: "0.0.0.0" });
  console.log(`Tank Arena server listening on http://0.0.0.0:${PORT}`);
}
