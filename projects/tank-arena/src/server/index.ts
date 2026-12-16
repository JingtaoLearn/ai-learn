import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import type { GameVariant, MatchReplay, PromptKind, StrategyRecord } from "../shared/types.js";
import {
  GAME_VARIANT_LIST,
  getGameVariantMeta,
  isGameVariant,
  parseGameVariant
} from "../shared/variants.js";
import { DEFAULT_RULES, TACTICAL_RULES, hydrateMatchReplay } from "../engine/index.js";
import { STARTER_TEMPLATE_CODE } from "../builtins/strategies.js";
import { TACTICAL_STARTER_TEMPLATE_CODE } from "../builtins/tacticalStrategies.js";
import {
  buildBootstrapInstruction,
  buildIterateBootstrapInstruction,
  renderPromptContent
} from "../builtins/prompts.js";
import { validateStrategyCode } from "../sandbox/validator.js";
import { validateTacticalStrategyCode } from "../sandbox/tacticalRunner.js";
import { runMatch } from "../sandbox/runner.js";
import { shutdownSharedMatchPool } from "../sandbox/matchPool.js";
import { runSparring } from "../sandbox/sparring.js";
import { ArenaDatabase } from "./db.js";
import { buildStrategyAnalysis } from "./analysis.js";
import { TournamentCoordinator, type CoordinatorOptions } from "./compute.js";
import { computeRatings } from "./rating.js";

function parseVariant(raw?: string): GameVariant {
  return parseGameVariant(raw);
}

/**
 * Sends JSON with automatic gzip compression when the client advertises gzip support
 * and the payload is large (turns 3MB Tactical Fog replays into ~95KB over the wire).
 */
function sendJsonCompressed(req: FastifyRequest, reply: FastifyReply, payload: unknown) {
  const jsonStr = JSON.stringify(payload);
  const acceptEncoding = String(req.headers["accept-encoding"] || "");
  if (jsonStr.length >= 16384 && acceptEncoding.includes("gzip")) {
    const gz = zlib.gzipSync(jsonStr, { level: 6 });
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Content-Encoding", "gzip")
      .header("Vary", "Accept-Encoding")
      .send(gz);
  }
  return reply.type("application/json; charset=utf-8").send(jsonStr);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), "data/tank-arena.db");
const PUBLIC_DIR = path.resolve(__dirname, "../public");

function resolveBaseUrl(req: FastifyRequest): string {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  }
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || (String(host || "").includes("localhost") ? "http" : "https");
  if (host) {
    return `${Array.isArray(proto) ? proto[0] : proto}://${Array.isArray(host) ? host[0] : host}`;
  }
  return "https://tank.ai.jingtao.fun";
}

export async function createServer(dbPath = DB_PATH, coordinatorOpts?: CoordinatorOptions) {
  const db = new ArenaDatabase(dbPath);
  await db.seedBuiltins();
  const coordinator = new TournamentCoordinator(db, coordinatorOpts);
  coordinator.recoverInterruptedJobs();

  const workerToken = (process.env.COMPUTE_WORKER_TOKEN || "").trim();
  const verifyWorkerAuth = (req: FastifyRequest): boolean => {
    if (!workerToken) return true;
    const auth = req.headers.authorization || "";
    return auth === `Bearer ${workerToken}`;
  };

  const app = Fastify({
    logger: process.env.NODE_ENV !== "test",
    bodyLimit: 8 * 1024 * 1024
  });

  app.get("/api/health", async () => {
    const activeInitial = db.getActivePrompt("initial", "classic");
    const activeIterate = db.getActivePrompt("iterate", "classic");
    const compute = coordinator.getComputeStatus();
    const classicCount = db.listStrategies({ gameVariant: "classic" }).length;
    const tacticalCount = db.listStrategies({ gameVariant: "tactical-fog" }).length;
    return {
      status: "ok",
      strategies: classicCount,
      tacticalStrategies: tacticalCount,
      totalStrategies: classicCount + tacticalCount,
      activePromptVersion: activeInitial.version,
      activeIteratePromptVersion: activeIterate.version,
      remoteComputeOnline: compute.remoteOnline,
      heavyThreshold: compute.heavyThreshold,
      timestamp: new Date().toISOString()
    };
  });

  // Authoritative registry of available game variants & path-scoped agent guides
  app.get("/api/games", async () => ({
    variants: GAME_VARIANT_LIST
  }));

  app.get<{ Params: { variant: string } }>("/api/games/:variant/llms.txt", async (req, reply) => {
    if (!isGameVariant(req.params.variant)) {
      return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
    }
    const active = db.getActivePrompt("initial", req.params.variant);
    const rendered = renderPromptContent(active.content, resolveBaseUrl(req), active.version);
    return reply.type("text/plain; charset=utf-8").send(rendered);
  });

  app.get<{ Params: { variant: string } }>("/api/games/:variant/llms-iterate.txt", async (req, reply) => {
    if (!isGameVariant(req.params.variant)) {
      return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
    }
    const active = db.getActivePrompt("iterate", req.params.variant);
    const rendered = renderPromptContent(active.content, resolveBaseUrl(req), active.version);
    return reply.type("text/plain; charset=utf-8").send(rendered);
  });

  // Agent-friendly plain-text prompt entry points (initial & iterative)
  app.get<{ Querystring: { mode?: string } }>("/llms.txt", async (req, reply) => {
    const kind: PromptKind = req.query.mode === "iterate" ? "iterate" : "initial";
    const active = db.getActivePrompt(kind);
    const baseUrl = resolveBaseUrl(req);
    const rendered = renderPromptContent(active.content, baseUrl, active.version);
    return reply.type("text/plain; charset=utf-8").send(rendered);
  });

  app.get("/llms-iterate.txt", async (req, reply) => {
    const active = db.getActivePrompt("iterate", "classic");
    const baseUrl = resolveBaseUrl(req);
    const rendered = renderPromptContent(active.content, baseUrl, active.version);
    return reply.type("text/plain; charset=utf-8").send(rendered);
  });

  app.get("/llms-tactical.txt", async (req, reply) => {
    const active = db.getActivePrompt("initial", "tactical-fog");
    const baseUrl = resolveBaseUrl(req);
    const rendered = renderPromptContent(active.content, baseUrl, active.version);
    return reply.type("text/plain; charset=utf-8").send(rendered);
  });

  app.get("/llms-tactical-iterate.txt", async (req, reply) => {
    const active = db.getActivePrompt("iterate", "tactical-fog");
    const baseUrl = resolveBaseUrl(req);
    const rendered = renderPromptContent(active.content, baseUrl, active.version);
    return reply.type("text/plain; charset=utf-8").send(rendered);
  });

  app.get<{ Querystring: { variant?: string } }>("/api/spec", async (req) => {
    const variant = parseVariant(req.query.variant);
    const active = db.getActivePrompt("initial", variant);
    const activeIterate = db.getActivePrompt("iterate", variant);
    const baseUrl = resolveBaseUrl(req);
    const isTactical = variant === "tactical-fog";
    return {
      version: "v1",
      gameVariant: variant,
      versionFormat: "YYYYMMDD-HHMMSS",
      activePromptVersion: active.version,
      activeIteratePromptVersion: activeIterate.version,
      llmsTxtUrl: `${baseUrl}/${isTactical ? "llms-tactical.txt" : "llms.txt"}`,
      llmsIterateTxtUrl: `${baseUrl}/${isTactical ? "llms-tactical-iterate.txt" : "llms-iterate.txt"}`,
      bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant),
      requiredFunction: isTactical
        ? "function decideSquad(state, memory) -> { [allyId]: { drive, turn, turretTurn, fire } }"
        : "function decide(state, memory) -> { drive, turn, fire }",
      optionalFunction: "function init(meta, memory) -> void",
      limits: {
        maxCodeBytes: 65536,
        avgTickMs: isTactical ? 12 : 8,
        peakTickMs: isTactical ? 30 : 25,
        maxStrikes: 3
      },
      rules: isTactical ? TACTICAL_RULES : DEFAULT_RULES,
      starterTemplate: isTactical ? TACTICAL_STARTER_TEMPLATE_CODE : STARTER_TEMPLATE_CODE,
      aiPrompt: renderPromptContent(active.content, baseUrl, active.version)
    };
  });

  // ---- Prompt Version Registry ----

  app.get<{ Querystring: { kind?: string; variant?: string } }>("/api/prompts", async (req) => {
    const baseUrl = resolveBaseUrl(req);
    const variant = parseVariant(req.query.variant);
    const isTactical = variant === "tactical-fog";
    const kindFilter: PromptKind | undefined =
      req.query.kind === "initial" || req.query.kind === "iterate" ? req.query.kind : undefined;
    const prompts = db.listPrompts(kindFilter, variant);
    const activeInitial = db.getActivePrompt("initial", variant);
    const activeIterate = db.getActivePrompt("iterate", variant);
    return {
      gameVariant: variant,
      activeVersion: activeInitial.version,
      activeInitialVersion: activeInitial.version,
      activeIterateVersion: activeIterate.version,
      llmsTxtUrl: `${baseUrl}/${isTactical ? "llms-tactical.txt" : "llms.txt"}`,
      llmsIterateTxtUrl: `${baseUrl}/${isTactical ? "llms-tactical-iterate.txt" : "llms-iterate.txt"}`,
      bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant),
      prompts
    };
  });

  app.get<{ Querystring: { format?: string; kind?: string; variant?: string } }>(
    "/api/prompts/latest",
    async (req, reply) => {
      const variant = parseVariant(req.query.variant);
      const isTactical = variant === "tactical-fog";
      const kind: PromptKind = req.query.kind === "iterate" ? "iterate" : "initial";
      const active = db.getActivePrompt(kind, variant);
      const baseUrl = resolveBaseUrl(req);
      const renderedContent = renderPromptContent(active.content, baseUrl, active.version);
      if (req.query.format === "text") {
        return reply.type("text/plain; charset=utf-8").send(renderedContent);
      }
      const llmsPath = isTactical
        ? kind === "iterate"
          ? "llms-tactical-iterate.txt"
          : "llms-tactical.txt"
        : kind === "iterate"
          ? "llms-iterate.txt"
          : "llms.txt";
      return {
        prompt: active,
        renderedContent,
        llmsTxtUrl: `${baseUrl}/${llmsPath}`,
        bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant)
      };
    }
  );

  app.get<{ Params: { version: string }; Querystring: { format?: string } }>(
    "/api/prompts/:version",
    async (req, reply) => {
      const found = db.getPrompt(req.params.version);
      if (!found) return reply.code(404).send({ error: `Prompt version not found: ${req.params.version}` });
      const baseUrl = resolveBaseUrl(req);
      const renderedContent = renderPromptContent(found.content, baseUrl, found.version);
      if (req.query.format === "text") {
        return reply.type("text/plain; charset=utf-8").send(renderedContent);
      }
      return { prompt: found, renderedContent };
    }
  );

  app.post<{
    Body: {
      gameVariant?: GameVariant;
      kind?: PromptKind;
      title?: string;
      changelog?: string;
      content?: string;
      activate?: boolean;
    };
  }>("/api/prompts", async (req, reply) => {
    const gameVariant = parseVariant(req.body?.gameVariant);
    const kind: PromptKind = req.body?.kind === "iterate" ? "iterate" : "initial";
    const title = (req.body?.title || "").trim();
    const changelog = (req.body?.changelog || "").trim();
    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";

    if (!title || title.length > 100) {
      return reply.code(400).send({ error: "Prompt title is required (1-100 characters)." });
    }
    if (!content || content.length < 40) {
      return reply.code(400).send({ error: "Prompt content must be at least 40 characters." });
    }

    const prompt = db.createPrompt({
      gameVariant,
      kind,
      title,
      changelog: changelog || "Prompt update",
      content,
      activate: req.body?.activate !== false
    });
    return reply.code(201).send({ prompt });
  });

  app.post<{ Params: { version: string } }>("/api/prompts/:version/activate", async (req, reply) => {
    const prompt = db.activatePrompt(req.params.version);
    if (!prompt) return reply.code(404).send({ error: `Prompt version not found: ${req.params.version}` });
    return { prompt };
  });

  // ---- Strategies: Validate, Sparring, CRUD ----

  app.get<{
    Querystring: { variant?: string; promptVersion?: string; model?: string; includeCode?: string };
  }>("/api/strategies", async (req) => {
    const includeCode = req.query.includeCode === "1" || req.query.includeCode === "true";
    const variant = req.query.variant ? parseVariant(req.query.variant) : "classic";
    const rows = db.listStrategies({
      gameVariant: variant,
      promptVersion: req.query.promptVersion?.trim() || undefined,
      model: req.query.model?.trim() || undefined
    });
    const strategies = includeCode ? rows : rows.map((s) => (s.isBuiltin ? s : { ...s, code: "" }));
    return { strategies };
  });

  app.get<{ Params: { id: string }; Querystring: { includeCode?: string } }>(
    "/api/strategies/:id",
    async (req, reply) => {
      const strategy = db.getStrategy(req.params.id);
      if (!strategy) return reply.code(404).send({ error: "Strategy not found." });
      const includeCode = req.query.includeCode === "1" || req.query.includeCode === "true";
      return {
        strategy: strategy.isBuiltin || includeCode ? strategy : { ...strategy, code: "" }
      };
    }
  );

  app.get<{ Params: { id: string }; Querystring: { tournamentId?: string } }>(
    "/api/strategies/:id/analysis",
    async (req, reply) => {
      const strategy = db.getStrategy(req.params.id);
      if (!strategy) return reply.code(404).send({ error: "Strategy not found." });
      const baseUrl = resolveBaseUrl(req);
      const tournamentId = req.query.tournamentId?.trim() || undefined;
      const tournamentRecord = tournamentId ? db.getTournament(tournamentId) : null;
      const analysis = buildStrategyAnalysis(db, strategy, baseUrl, tournamentId);
      return {
        analysis,
        iterateBootstrapPrompt: buildIterateBootstrapInstruction(
          baseUrl,
          {
            id: strategy.id,
            gameVariant: strategy.gameVariant,
            name: strategy.name,
            version: strategy.version,
            iterationRound: strategy.iterationRound,
            model: strategy.model,
            author: strategy.author
          },
          tournamentRecord
            ? {
                id: tournamentRecord.id,
                name: tournamentRecord.name,
                matchCount: analysis.scope.matchesAnalyzed
              }
            : tournamentId
              ? { id: tournamentId, name: tournamentId }
              : null
        )
      };
    }
  );

  app.post<{ Body: { code?: string; gameVariant?: GameVariant } }>(
    "/api/strategies/validate",
    async (req, reply) => {
      const code = typeof req.body?.code === "string" ? req.body.code : "";
      const variant = parseVariant(req.body?.gameVariant);
      const report =
        variant === "tactical-fog"
          ? await validateTacticalStrategyCode(code)
          : await validateStrategyCode(code);
      return reply.code(200).send({ report });
    }
  );

  app.post<{
    Body: {
      gameVariant?: GameVariant;
      code?: string;
      opponentIds?: string[];
      seeds?: number[];
      swapSeats?: boolean;
      maxTicks?: number;
    };
  }>("/api/strategies/sparring", async (req, reply) => {
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const variant = parseVariant(req.body?.gameVariant);

    const defaultOpps = getGameVariantMeta(variant).defaultSparringOpponents;

    const requestedIds =
      Array.isArray(req.body?.opponentIds) && req.body.opponentIds.length > 0
        ? req.body.opponentIds.slice(0, 4)
        : defaultOpps;

    const opponents: StrategyRecord[] = [];
    for (const id of requestedIds) {
      const s = db.getStrategy(id);
      if (!s) return reply.code(404).send({ error: `Opponent strategy not found: ${id}` });
      if (s.gameVariant !== variant) {
        return reply.code(400).send({
          error: `Opponent strategy '${s.name}' belongs to variant '${s.gameVariant}', not '${variant}'.`
        });
      }
      opponents.push(s);
    }

    const res = await runSparring(code, opponents, {
      variant,
      seeds: Array.isArray(req.body?.seeds) ? req.body.seeds : undefined,
      swapSeats: req.body?.swapSeats,
      maxTicks: req.body?.maxTicks
    });

    if (!res.ok) {
      return reply.code(422).send({
        error: "Strategy failed validation before sparring.",
        report: res.validation
      });
    }

    return reply.code(200).send({ report: res.report });
  });

  app.post<{
    Body: {
      gameVariant?: GameVariant;
      name?: string;
      model?: string;
      author?: string;
      agentHarness?: string;
      promptVersion?: string;
      parentStrategyId?: string;
      basedOnTournamentId?: string;
      iterationNotes?: string;
      description?: string;
      code?: string;
    };
  }>("/api/strategies", async (req, reply) => {
    const gameVariant = parseVariant(req.body?.gameVariant);
    const name = (req.body?.name || "").trim();
    const model = (req.body?.model || "").trim();
    const author = (req.body?.author || "Anonymous").trim();
    const agentHarness = (req.body?.agentHarness || "api").trim();
    const promptVersion = (req.body?.promptVersion || "").trim();
    const parentStrategyId = (req.body?.parentStrategyId || "").trim() || null;
    const basedOnTournamentId = (req.body?.basedOnTournamentId || "").trim() || null;
    const iterationNotes = (req.body?.iterationNotes || "").trim();
    const description = (req.body?.description || "").trim();
    const code = typeof req.body?.code === "string" ? req.body.code : "";

    if (!name || name.length > 48) {
      return reply.code(400).send({ error: "Strategy name is required (1-48 characters)." });
    }
    if (!model || model.length > 64) {
      return reply
        .code(400)
        .send({ error: "Field 'model' is required (e.g. 'claude-opus-4-6', 'gpt-5.4', or 'human')." });
    }
    if (!promptVersion) {
      return reply.code(400).send({
        error:
          "Field 'promptVersion' is required (use the active YYYYMMDD-HHMMSS version from /api/prompts/latest, or 'manual' for hand-written code)."
      });
    }
    if (promptVersion !== "manual" && !db.getPrompt(promptVersion)) {
      return reply.code(400).send({
        error: `Unknown promptVersion '${promptVersion}'. Fetch valid versions from GET /api/prompts or use 'manual'.`
      });
    }
    if (parentStrategyId) {
      const parent = db.getStrategy(parentStrategyId);
      if (!parent) {
        return reply.code(400).send({
          error: `Unknown parentStrategyId '${parentStrategyId}'.`
        });
      }
      if (parent.gameVariant !== gameVariant) {
        return reply.code(400).send({
          error: `Parent strategy '${parent.name}' belongs to '${parent.gameVariant}', cannot iterate under '${gameVariant}'.`
        });
      }
    }

    const report =
      gameVariant === "tactical-fog"
        ? await validateTacticalStrategyCode(code)
        : await validateStrategyCode(code);
    if (!report.valid) {
      return reply.code(422).send({
        error: "Strategy failed unified interface validation.",
        report
      });
    }

    const { record, duplicate } = db.createStrategy({
      gameVariant,
      name,
      model,
      author,
      agentHarness,
      promptVersion,
      parentStrategyId,
      basedOnTournamentId,
      iterationNotes,
      description,
      code,
      validation: report
    });

    const baseUrl = resolveBaseUrl(req);
    return reply.code(duplicate ? 200 : 201).send({
      strategy: record,
      duplicate,
      report,
      receipt: {
        id: record.id,
        gameVariant: record.gameVariant,
        name: record.name,
        version: record.version,
        iterationRound: record.iterationRound,
        parentStrategyId: record.parentStrategyId,
        basedOnTournamentId: record.basedOnTournamentId,
        model: record.model,
        author: record.author,
        agentHarness: record.agentHarness,
        promptVersion: record.promptVersion,
        avgTickMs: report.metrics.avgTickMs,
        maxTickMs: report.metrics.maxTickMs,
        viewUrl: `${baseUrl}/games/${record.gameVariant}/submit?strategy=${record.id}`
      }
    });
  });

  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      model?: string;
      author?: string;
      agentHarness?: string;
      description?: string;
      iterationNotes?: string;
    };
  }>("/api/strategies/:id", async (req, reply) => {
    const res = db.updateStrategyMetadata(req.params.id, {
      name: req.body?.name,
      model: req.body?.model,
      author: req.body?.author,
      agentHarness: req.body?.agentHarness,
      description: req.body?.description,
      iterationNotes: req.body?.iterationNotes
    });
    if (!res.record) {
      return reply.code(res.error?.includes("not found") ? 404 : 400).send({ error: res.error });
    }
    return { strategy: res.record };
  });

  app.delete<{ Params: { id: string } }>("/api/strategies/:id", async (req, reply) => {
    const res = db.deleteStrategy(req.params.id);
    if (!res.deleted) {
      return reply.code(400).send({ error: res.reason || "Cannot delete strategy." });
    }
    return { ok: true };
  });

  // ---- Matches & Tournaments ----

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

    const variant = strategies[0].gameVariant;
    if (strategies.some((s) => s.gameVariant !== variant)) {
      return reply.code(400).send({ error: "All strategies in a match must belong to the same game variant." });
    }
    if (variant === "tactical-fog" && strategies.length !== 2) {
      return reply.code(400).send({ error: "Tactical Fog 2v2 matches require exactly 2 squad strategies." });
    }

    const seed =
      typeof req.body?.seed === "number" && Number.isFinite(req.body.seed)
        ? Math.floor(Math.abs(req.body.seed)) % 1000000
        : Math.floor(Math.random() * 900000) + 1000;
    const maxTicks =
      typeof req.body?.maxTicks === "number" && req.body.maxTicks >= 100 && req.body.maxTicks <= 4800
        ? Math.floor(req.body.maxTicks)
        : variant === "tactical-fog"
          ? TACTICAL_RULES.maxTicks
          : DEFAULT_RULES.maxTicks;

    const { replay, durationMs } = await runMatch(strategies, seed, maxTicks);
    const mode = variant === "tactical-fog" ? "2v2-fog" : strategies.length === 2 ? "1v1" : `ffa-${strategies.length}`;
    const summary = db.saveMatch({ gameVariant: variant, mode, replay, durationMs });

    return reply.code(201).send({ summary, replay });
  });

  app.get<{ Querystring: { limit?: string; variant?: string } }>("/api/matches", async (req) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const variant = req.query.variant ? parseVariant(req.query.variant) : undefined;
    return { matches: db.listMatches(limit, variant) };
  });

  app.get<{ Params: { id: string }; Querystring: { compact?: string } }>(
    "/api/matches/:id",
    async (req, reply) => {
      const found = db.getMatch(req.params.id);
      if (!found) return reply.code(404).send({ error: "Match not found." });
      const wantCompact = req.query.compact === "1" || req.query.compact === "true";
      const replay = wantCompact ? found.replay : hydrateMatchReplay(found.replay);
      return sendJsonCompressed(req, reply, { summary: found.summary, replay });
    }
  );

  // Path-scoped Game Variant REST aliases (/api/games/:variant/...)
  app.get<{ Params: { variant: string } }>("/api/games/:variant/spec", async (req, reply) => {
    if (!isGameVariant(req.params.variant)) {
      return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
    }
    const variant = req.params.variant;
    const meta = getGameVariantMeta(variant);
    const active = db.getActivePrompt("initial", variant);
    const activeIterate = db.getActivePrompt("iterate", variant);
    const baseUrl = resolveBaseUrl(req);
    const isTactical = variant === "tactical-fog";
    return {
      version: "v1",
      gameVariant: variant,
      versionFormat: "YYYYMMDD-HHMMSS",
      activePromptVersion: active.version,
      activeIteratePromptVersion: activeIterate.version,
      llmsTxtUrl: `${baseUrl}${meta.llmsPath}`,
      llmsIterateTxtUrl: `${baseUrl}${meta.llmsIteratePath}`,
      bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant),
      requiredFunction: isTactical
        ? "function decideSquad(state, memory) -> { [allyId]: { drive, turn, turretTurn, fire } }"
        : "function decide(state, memory) -> { drive, turn, fire }",
      optionalFunction: "function init(meta, memory) -> void",
      limits: meta.limits,
      rules: isTactical ? TACTICAL_RULES : DEFAULT_RULES,
      starterTemplate: isTactical ? TACTICAL_STARTER_TEMPLATE_CODE : STARTER_TEMPLATE_CODE,
      aiPrompt: renderPromptContent(active.content, baseUrl, active.version)
    };
  });

  app.get<{ Params: { variant: string }; Querystring: { kind?: string } }>(
    "/api/games/:variant/prompts",
    async (req, reply) => {
      if (!isGameVariant(req.params.variant)) {
        return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
      }
      const variant = req.params.variant;
      const meta = getGameVariantMeta(variant);
      const baseUrl = resolveBaseUrl(req);
      const kindFilter: PromptKind | undefined =
        req.query.kind === "initial" || req.query.kind === "iterate" ? req.query.kind : undefined;
      const prompts = db.listPrompts(kindFilter, variant);
      const activeInitial = db.getActivePrompt("initial", variant);
      const activeIterate = db.getActivePrompt("iterate", variant);
      return {
        gameVariant: variant,
        activeVersion: activeInitial.version,
        activeInitialVersion: activeInitial.version,
        activeIterateVersion: activeIterate.version,
        llmsTxtUrl: `${baseUrl}${meta.llmsPath}`,
        llmsIterateTxtUrl: `${baseUrl}${meta.llmsIteratePath}`,
        bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant),
        prompts
      };
    }
  );

  app.get<{
    Params: { variant: string };
    Querystring: { promptVersion?: string; model?: string; includeCode?: string };
  }>("/api/games/:variant/strategies", async (req, reply) => {
    if (!isGameVariant(req.params.variant)) {
      return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
    }
    const includeCode = req.query.includeCode === "1" || req.query.includeCode === "true";
    const rows = db.listStrategies({
      gameVariant: req.params.variant,
      promptVersion: req.query.promptVersion?.trim() || undefined,
      model: req.query.model?.trim() || undefined
    });
    return { strategies: includeCode ? rows : rows.map((s) => (s.isBuiltin ? s : { ...s, code: "" })) };
  });

  app.get<{ Params: { variant: string }; Querystring: { limit?: string } }>(
    "/api/games/:variant/matches",
    async (req, reply) => {
      if (!isGameVariant(req.params.variant)) {
        return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
      }
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
      return { matches: db.listMatches(limit, req.params.variant) };
    }
  );

  app.get<{ Params: { variant: string } }>("/api/games/:variant/tournaments", async (req, reply) => {
    if (!isGameVariant(req.params.variant)) {
      return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
    }
    return { tournaments: db.listTournaments(25, req.params.variant) };
  });

  app.get<{
    Params: { variant: string };
    Querystring: { promptVersion?: string; round?: string };
  }>("/api/games/:variant/leaderboard", async (req, reply) => {
    if (!isGameVariant(req.params.variant)) {
      return reply.code(404).send({ error: `Unknown game variant: ${req.params.variant}` });
    }
    const variant = req.params.variant;
    const allStrategies = db.listStrategies({ gameVariant: variant });
    const allMatches = db.listAllMatchesForRatings(variant);
    const { standings: fullStandings, matrix } = computeRatings(allStrategies, allMatches);
    const filterPv = req.query.promptVersion?.trim() || "";
    const filterRound = req.query.round?.trim() || "all";

    let standings = fullStandings;
    if (filterPv) {
      standings = standings.filter((r) => r.promptVersion === filterPv || r.isBuiltin);
    }
    if (filterRound === "initial") {
      standings = standings.filter((r) => r.iterationRound <= 1 || r.isBuiltin);
    } else if (filterRound === "iterated") {
      standings = standings.filter((r) => r.iterationRound >= 2 || r.isBuiltin);
    }

    const availablePromptVersions = Array.from(
      new Set(allStrategies.map((s) => s.promptVersion).filter((v) => v && v !== "builtin"))
    ).sort((a, b) => b.localeCompare(a));

    return {
      gameVariant: variant,
      standings,
      matrix,
      totalMatches: allMatches.length,
      promptVersion: filterPv || null,
      round: filterRound,
      availablePromptVersions
    };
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

    const variant = strategies[0].gameVariant;
    if (strategies.some((s) => s.gameVariant !== variant)) {
      return reply.code(400).send({ error: "All strategies in a tournament must belong to the same game variant." });
    }
    const effectiveMode = variant === "tactical-fog" ? "1v1" : mode;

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
    const summary = coordinator.enqueueTournament({
      id: tournamentId,
      gameVariant: variant,
      name: (req.body?.name || "").trim() || `${variant === "tactical-fog" ? "Tactical Cup" : "Arena Cup"} #${baseSeed}`,
      mode: effectiveMode,
      strategies,
      seeds,
      swapSeats
    });

    return reply.code(202).send({ tournament: summary, matches: [] });
  });

  // ---- Elastic Remote Compute Worker API (feng-learn) ----

  app.get("/api/compute/status", async () => coordinator.getComputeStatus());

  app.post<{
    Body: {
      workerId?: string;
      hostname?: string;
      cores?: number;
      memoryMb?: number;
      freeMemMb?: number;
      loadAvg1m?: number;
      busy?: boolean;
      activeJobId?: string | null;
    };
  }>("/api/compute/heartbeat", async (req, reply) => {
    if (!verifyWorkerAuth(req)) return reply.code(401).send({ error: "Unauthorized worker token." });
    const worker = coordinator.recordHeartbeat({
      workerId: req.body?.workerId || "feng-learn",
      hostname: req.body?.hostname || "feng-learn",
      cores: Number(req.body?.cores || 2),
      memoryMb: Number(req.body?.memoryMb || 4096),
      freeMemMb: req.body?.freeMemMb !== undefined ? Number(req.body.freeMemMb) : undefined,
      loadAvg1m: req.body?.loadAvg1m !== undefined ? Number(req.body.loadAvg1m) : undefined,
      busy: Boolean(req.body?.busy),
      activeJobId: req.body?.activeJobId ?? null
    });
    return { ok: true, worker };
  });

  app.post<{ Body: { workerId?: string } }>("/api/compute/claim", async (req, reply) => {
    if (!verifyWorkerAuth(req)) return reply.code(401).send({ error: "Unauthorized worker token." });
    const workerId = (req.body?.workerId || "feng-learn").trim();
    return coordinator.claimRemoteJob(workerId);
  });

  app.post<{
    Params: { id: string };
    Body: {
      workerId?: string;
      planIndex?: number;
      mode?: string;
      replay?: MatchReplay;
      durationMs?: number;
    };
  }>("/api/compute/jobs/:id/match", async (req, reply) => {
    if (!verifyWorkerAuth(req)) return reply.code(401).send({ error: "Unauthorized worker token." });
    if (typeof req.body?.planIndex !== "number" || !req.body?.replay) {
      return reply.code(400).send({ error: "Fields planIndex and replay are required." });
    }
    const res = coordinator.recordRemoteMatch(req.params.id, {
      workerId: (req.body.workerId || "feng-learn").trim(),
      planIndex: req.body.planIndex,
      mode: req.body.mode || "1v1",
      replay: req.body.replay,
      durationMs: Number(req.body.durationMs || 0)
    });
    if (!res.ok) return reply.code(404).send({ error: res.error });
    return res;
  });

  app.post<{
    Params: { id: string };
    Body: { workerId?: string; errorMessage?: string };
  }>("/api/compute/jobs/:id/complete", async (req, reply) => {
    if (!verifyWorkerAuth(req)) return reply.code(401).send({ error: "Unauthorized worker token." });
    const tournament = coordinator.completeRemoteJob(req.params.id, req.body?.errorMessage);
    if (!tournament) return reply.code(404).send({ error: "Tournament not found." });
    return { ok: true, tournament };
  });

  app.get<{ Querystring: { variant?: string } }>("/api/tournaments", async (req) => {
    const variant = req.query.variant ? parseVariant(req.query.variant) : undefined;
    return { tournaments: db.listTournaments(25, variant) };
  });

  app.get<{ Params: { id: string } }>("/api/tournaments/:id", async (req, reply) => {
    const t = db.getTournament(req.params.id);
    if (!t) return reply.code(404).send({ error: "Tournament not found." });
    const matches = db.listMatchesByTournament(t.id);
    return { tournament: t, matches };
  });

  app.get<{ Querystring: { variant?: string; promptVersion?: string; round?: string } }>(
    "/api/leaderboard",
    async (req) => {
      const variant = parseVariant(req.query.variant);
      const allStrategies = db.listStrategies({ gameVariant: variant });
      const allMatches = db.listAllMatchesForRatings(variant);
      const { standings: fullStandings, matrix } = computeRatings(allStrategies, allMatches);

    const filterPv = req.query.promptVersion?.trim() || "";
    const filterRound = req.query.round?.trim() || "all";

    let standings = fullStandings;
    if (filterPv) {
      standings = standings.filter((r) => r.promptVersion === filterPv || r.isBuiltin);
    }
    if (filterRound === "initial") {
      standings = standings.filter((r) => r.iterationRound <= 1 || r.isBuiltin);
    } else if (filterRound === "iterated") {
      standings = standings.filter((r) => r.iterationRound >= 2 || r.isBuiltin);
    }

    const availablePromptVersions = Array.from(
      new Set(allStrategies.map((s) => s.promptVersion).filter((v) => v && v !== "builtin"))
    ).sort((a, b) => b.localeCompare(a));

    return {
      standings,
      matrix,
      totalMatches: allMatches.length,
      promptVersion: filterPv || null,
      round: filterRound,
      availablePromptVersions
    };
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
    coordinator.close();
    await shutdownSharedMatchPool();
    db.close();
  });

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createServer();
  await app.listen({ port: PORT, host: "0.0.0.0" });
  console.log(`Tank Arena server listening on http://0.0.0.0:${PORT}`);
}
