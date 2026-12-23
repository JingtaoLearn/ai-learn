import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import type {
  EvalCli,
  EvalCompetitorInput,
  EvalCompetitorSpec,
  EvalExperimentRecord,
  EvalPiCatalog,
  EvalRunnerMemory,
  EvalSeat,
  EvalSkillInfo,
  EvalSkillPin,
  EvalTarget,
  GameVariant,
  LeaderboardScope,
  MatchReplay,
  PromptKind,
  StrategyRecord,
  StrategyTelemetry,
  TournamentSummary
} from "../shared/types.js";
import {
  ENV_ID_PUBLIC,
  GAME_VARIANT_LIST,
  getGameVariantMeta,
  isGameVariant,
  isValidEnvId,
  parseGameVariant
} from "../shared/variants.js";
import {
  DEFAULT_FEEDBACK_GAMES_PER_STRATEGY, DEFAULT_FINAL_GAMES_PER_STRATEGY, DEFAULT_SANDBOX_CPUS, EVAL_COMPETITOR_KEY_RE,
  allowedPiProfiles, evalFinalMatches, evalProvidersReady, evalTopUp, feedbackSeedCount, finalEvalSizeIssue, finalSeedsPerPair,
  canonicalPiProfiles, EVAL_SKILL_ID_RE, isEvalModelCompatible, maxEvalCompetitors, MAX_EVAL_BUDGET_USD, MAX_EVAL_SKILLS,
  MAX_FEEDBACK_GAMES_PER_STRATEGY, MAX_FINAL_GAMES_PER_STRATEGY, MIN_FEEDBACK_GAMES_PER_STRATEGY, MIN_FINAL_GAMES_PER_STRATEGY,
  SANDBOX_CPU_OPTIONS, tournamentGames, tournamentLimits
} from "../shared/evaluation.js";
import {
  DEFAULT_EVAL_CLAIM_GRACE_MS, DEFAULT_SANDBOX_MEMORY_GB, MAX_EVAL_TIME_LIMIT_SEC, MIN_EVAL_TIME_LIMIT_SEC, SANDBOX_MEMORY_GB_OPTIONS
} from "../shared/evaluation.js";
import { DEFAULT_RULES, TACTICAL_RULES } from "../engine/index.js";
import { STARTER_TEMPLATE_CODE } from "../builtins/strategies.js";
import { TACTICAL_STARTER_TEMPLATE_CODE } from "../builtins/tacticalStrategies.js";
import { buildBootstrapInstruction, buildIterateBootstrapInstruction } from "../builtins/bootstrap.js";
import { renderPromptContent, strategyLimits } from "../builtins/prompts.js";
import { SeatHostFaultError } from "../sandbox/seatProcess.js";
import { MAX_STRATEGY_BYTES, validateStrategyCode, ValidationQueueFullError } from "../sandbox/validator.js";
import { validateTacticalStrategyCode } from "../sandbox/tacticalRunner.js";
import { runMatch } from "../sandbox/runner.js";
import { shutdownSharedMatchPool } from "../sandbox/matchPool.js";
import { freshSeeds, normalizeSeed, SEED_LIMIT } from "../sandbox/seeds.js";
import { hostThreadBudget } from "../sandbox/threadBudget.js";
import { cpuCalibration } from "../sandbox/cpuCalibration.js";
import {
  MAX_SPARRING_OPPONENTS, MAX_SPARRING_SEEDS, normalizeSparringSeeds, SPARRING_TIME_BUDGET_MS, sparringMaxTicks,
  validateSparringCode
} from "../sandbox/sparring.js";
import { ArenaDatabase, serverOwnedEvalFields } from "./db.js";
import { createAnalysisReader, type AnalysisReaderOptions } from "./analysis.js";
import { startHighlightBackfill } from "./highlightBackfill.js";
import { createFullReplayRenderer, renderJsonText, type RenderedJson, type ReplayRendererOptions } from "./replayRender.js";
import { sanitizeHighlights } from "../engine/matchHighlights.js";
import { LOCAL_WORKER_ID, TournamentCoordinator, type CoordinatorOptions } from "./compute.js";
import { SparringRelay } from "./sparringRelay.js";
import {
  MAX_JOB_GAMES, MAX_JOB_OPPONENTS, MAX_JOB_SEEDS, MAX_JOB_WAIT_MS, SparringScheduler,
  type SparringJobInput, type SparringSchedulerOptions
} from "./sparringJobs.js";
import { ServerBusyError } from "./workQueue.js";
import { redactReplay, redactSummary } from "./redact.js";
import { computeRatings, LEADERBOARD_MIN_GAMES } from "./rating.js";
import {
  denySeat, registerSeatAuth, registerSeatRoutes, requestPrincipal, seatKeyRefusal, seatKeyStillValid, seatPrincipal, seatSafePrompt,
  seatSeesTournament
} from "./seats.js";
import { createRecoveryGate } from "./recoveryGate.js";
import { completedFinalTournaments, createFinalEvaluator, evalRole, finalEvaluationIssue, finalStages } from "./finalEvaluation.js";

function parseVariant(raw?: string): GameVariant {
  return parseGameVariant(raw);
}

function requestKey(req: FastifyRequest): string | undefined {
  const key = req.headers["idempotency-key"];
  return typeof key === "string" ? key.trim() || undefined : undefined;
}

function acceptsGzip(req: FastifyRequest): boolean {
  return String(req.headers["accept-encoding"] || "").includes("gzip");
}

function sendRenderedJson(reply: FastifyReply, rendered: RenderedJson) {
  const { body } = rendered;
  // A worker's bytes arrive as a plain Uint8Array, which Fastify would serialize rather than send.
  const payload = typeof body === "string" ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (rendered.gzip) {
    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Content-Encoding", "gzip")
      .header("Vary", "Accept-Encoding")
      .send(payload);
  }
  return reply.type("application/json; charset=utf-8").send(payload);
}

async function sendJsonCompressed(req: FastifyRequest, reply: FastifyReply, payload: unknown) {
  return sendRenderedJson(reply, await renderJsonText(JSON.stringify(payload), acceptsGzip(req)));
}

function sendBusy(reply: FastifyReply, err: ServerBusyError | ValidationQueueFullError | SeatHostFaultError) {
  return reply.code(err.statusCode).header("Retry-After", String(err.retryAfterSec)).send({ error: err.message, retryAfterSec: err.retryAfterSec });
}

/** Aborts when the client disconnects before its response is written. */
function clientGone(reply: FastifyReply): AbortSignal {
  const gone = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) gone.abort();
  });
  return gone.signal;
}

/** Fairness key for validations: an Auto Eval competitor across its seats, otherwise one client address in one environment. */
function validationPrincipal(req: FastifyRequest): string {
  if (req.seat) return `competitor:${req.seat.experimentId}:${req.seat.competitorKey}`;
  const envId = (req.params as { envId?: unknown } | undefined)?.envId;
  return `anon:${typeof envId === "string" ? envId.toLowerCase() : ENV_ID_PUBLIC}:${req.ip}`;
}

/** Fairness key for sparring, replays and analyses: the request's seat, otherwise one client address in one environment. */
function sparringPrincipal(req: FastifyRequest): string {
  if (req.seat) return requestPrincipal(req);
  const envId = (req.params as { envId?: unknown } | undefined)?.envId;
  return `anon:${typeof envId === "string" ? envId.toLowerCase() : ENV_ID_PUBLIC}:${req.ip}`;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** A replay-list cursor from the last match of the previous page; ignored when malformed. */
function parseBefore(createdAt: string | undefined, id: string | undefined): { createdAt: string; id: string } | undefined {
  if (!createdAt || !id || id.length > 200 || !Number.isFinite(Date.parse(createdAt))) return undefined;
  // Stored createdAt values are ISO strings and are compared as text.
  return { createdAt: new Date(createdAt).toISOString(), id };
}
const PORT = Number(process.env.PORT || 3000);
const MIN_TOKEN_LENGTH = 32;
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), "data/tank-arena.db");
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const references = new Map<string, unknown>();

/** A manifest from scripts/reference/build.mjs, or null before it is built. */
function readReference(variant: GameVariant): unknown {
  const file = path.join(process.env.REFERENCE_DIR || path.resolve(__dirname, "../reference"), `${variant}.json`);
  if (!references.has(file)) {
    if (!fs.existsSync(file)) return null;
    references.set(file, JSON.parse(fs.readFileSync(file, "utf8")));
  }
  return references.get(file);
}

interface EvalSkillManifest extends Omit<EvalSkillInfo, "fileCount"> {
  files: Array<{ path: string; content: string }>;
}

const evalSkillSets = new Map<string, Map<string, EvalSkillManifest>>();

/** Manifests from scripts/eval-skills/build.mjs by id; empty before they are built. */
function readEvalSkills(): Map<string, EvalSkillManifest> {
  const dir = process.env.EVAL_SKILLS_DIR || path.resolve(__dirname, "../eval-skills");
  if (!evalSkillSets.has(dir)) {
    if (!fs.existsSync(dir)) return new Map();
    const skills = new Map<string, EvalSkillManifest>();
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as EvalSkillManifest;
      if (`${manifest.id}.json` === name && EVAL_SKILL_ID_RE.test(manifest.id)) skills.set(manifest.id, manifest);
    }
    evalSkillSets.set(dir, skills);
  }
  return evalSkillSets.get(dir)!;
}

const skillInfo = ({ files, ...info }: EvalSkillManifest): EvalSkillInfo => ({ ...info, fileCount: files.length });

const EVAL_CLIS: EvalCli[] = ["claude", "codex", "copilot", "pi", "antigravity", "grok"];

/** Harnesses a Runner reports skill support for; none from an older Runner. */
const reportedSkillClis = (value: unknown): EvalCli[] =>
  Array.isArray(value) ? EVAL_CLIS.filter((cli) => value.includes(cli)) : [];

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

// Gigabytes from a Runner heartbeat, rounded for display; anything else is dropped.
function heartbeatGb(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 << 20
    ? Math.round(value * 10) / 10 : undefined;
}

function runnerMemory(
  raw: { totalGb?: unknown; availableGb?: unknown; reserveGb?: unknown } | undefined
): EvalRunnerMemory | undefined {
  const totalGb = heartbeatGb(raw?.totalGb);
  if (!totalGb) return undefined;
  const availableGb = heartbeatGb(raw?.availableGb);
  const reserveGb = heartbeatGb(raw?.reserveGb);
  return { totalGb, ...(availableGb !== undefined && { availableGb }), ...(reserveGb !== undefined && { reserveGb }) };
}

interface EvalRunnerHeartbeat {
  runnerId: string;
  catalogAt?: number;
  memory?: EvalRunnerMemory;
  hostname: string;
  models: string[];
  clis: string[];
  modelClis?: Record<string, EvalCli[]>;
  piCatalog?: EvalPiCatalog;
  /** Harnesses whose images can mount eval skills. */
  skillClis?: EvalCli[];
  busy: boolean;
  activeEvalId: string | null;
  lastSeenMs: number;
}

function reportedPiCatalog(catalog?: EvalPiCatalog): EvalPiCatalog | undefined {
  const version = /^\d+\.\d+\.\d+$/;
  if (!catalog || typeof catalog.imageId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(catalog.imageId) ||
      typeof catalog.piVersion !== "string" || !version.test(catalog.piVersion) ||
      typeof catalog.magicVersion !== "string" || !version.test(catalog.magicVersion) ||
      !Array.isArray(catalog.profiles)) return;
  const profiles = canonicalPiProfiles(catalog.profiles);
  if (!profiles.length || profiles.length !== catalog.profiles.length) return;
  return { imageId: catalog.imageId, piVersion: catalog.piVersion, magicVersion: catalog.magicVersion, profiles };
}

export interface ServerOptions {
  sparring?: SparringSchedulerOptions;
  replays?: ReplayRendererOptions;
  analysis?: AnalysisReaderOptions;
  finalEvaluation?: Parameters<typeof createFinalEvaluator>[2];
}

export async function createServer(dbPath = DB_PATH, coordinatorOpts?: CoordinatorOptions, options: ServerOptions = {}) {
  const db = new ArenaDatabase(dbPath);
  await db.seedBuiltins();
  const analyze = createAnalysisReader(db, dbPath, options.analysis);
  const renderFullReplay = createFullReplayRenderer(options.replays);
  const highlightBackfill = startHighlightBackfill(db, dbPath);
  db.onHighlightsMissing = highlightBackfill.kick;
  highlightBackfill.kick();
  // LOCAL_MATCH_ASSIST=0 keeps the server from lending its idle slots to remote tournaments, as on a low-memory host.
  const coordinator = new TournamentCoordinator(db, {
    ...coordinatorOpts,
    localAssist: coordinatorOpts?.localAssist ?? process.env.LOCAL_MATCH_ASSIST !== "0"
  });
  coordinator.recoverInterruptedJobs();
  // After recovery resumes interrupted tournaments, so a final evaluation reruns only one that failed.
  const finalEval = createFinalEvaluator(db, coordinator, { ...options.finalEvaluation, dbPath });
  const sparringRelay = new SparringRelay({ workerBusy: (id) => coordinator.isRunningRemoteJob(id) });
  const sparring = new SparringScheduler(sparringRelay, options.sparring);
  coordinator.onSlotsFreed = () => sparring.kick();
  // Background chunks wait while sparring has a batch a remote worker could take.
  coordinator.foregroundDemand = () => sparring.hasRemoteBacklog();
  // A revoked seat's agent is gone; its jobs would otherwise hold slots for up to their whole budget.
  db.onSeatsRevoked = (seatIds) => seatIds.forEach((id) => sparring.cancelPrincipal(seatPrincipal(id)));
  // Tournament help from the server stays out of the thread budget's share that sparring keeps for itself.
  coordinator.localAssistSlots = () => Math.max(0, hostThreadBudget().size - sparring.localSlots);

  const workerToken = (process.env.COMPUTE_WORKER_TOKEN || "").trim();
  const evalTriggerPasscode = (process.env.EVAL_TRIGGER_PASSCODE || "").trim();
  const evalConsoleToken = (process.env.EVAL_CONSOLE_TOKEN || "").trim().toLowerCase();
  const localToken = (process.env.EVAL_LOCAL_RUNNER_TOKEN || "").trim();
  const localId = (process.env.EVAL_LOCAL_RUNNER_ID || "local").trim();
  // Short secrets are guessable: refuse to start rather than run with one.
  for (const [name, value] of Object.entries({
    COMPUTE_WORKER_TOKEN: workerToken, EVAL_CONSOLE_TOKEN: evalConsoleToken, EVAL_LOCAL_RUNNER_TOKEN: localToken
  })) {
    if (value && value.length < MIN_TOKEN_LENGTH) throw new Error(`${name} must be at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  if (localToken && (!workerToken || !evalConsoleToken || !/^[\w.-]{1,64}$/.test(localId) ||
      localToken.toLowerCase() === evalConsoleToken || [workerToken, evalTriggerPasscode].includes(localToken))) {
    throw new Error("Local evaluation requires a dedicated token, a runner ID and protected worker and console access.");
  }
  // Runner and worker routes have no open mode: without the token Auto Eval and remote compute are off.
  const evalRunnerConfigIssue = workerToken
    ? null
    : "Auto Eval is disabled: set the same COMPUTE_WORKER_TOKEN on the server and the eval Runner.";
  // Creating an experiment spends money, so it always needs an operator credential.
  const evalTriggerConfigIssue = evalConsoleToken || evalTriggerPasscode
    ? null
    : "Auto Eval is disabled: set EVAL_CONSOLE_TOKEN or EVAL_TRIGGER_PASSCODE to create experiments.";

  const timingSafeEq = (a: string, b: string): boolean => {
    if (!a || !b) return false;
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  };

  const verifyWorkerAuth = (req: FastifyRequest): boolean =>
    Boolean(workerToken) && timingSafeEq(req.headers.authorization || "", `Bearer ${workerToken}`);

  const verifyConsoleToken = (rawToken: string | undefined): boolean => {
    const clean = (rawToken || "").trim().toLowerCase();
    if (!evalConsoleToken) return false;
    return timingSafeEq(clean, evalConsoleToken);
  };

  const verifyEvalTriggerAuth = (req: FastifyRequest): boolean => {
    if (workerToken && timingSafeEq(req.headers.authorization || "", `Bearer ${workerToken}`)) {
      return true;
    }
    const headerConsole = String(req.headers["x-eval-console-token"] || "").trim().toLowerCase();
    if (evalConsoleToken && timingSafeEq(headerConsole, evalConsoleToken)) {
      return true;
    }
    if (evalTriggerPasscode) {
      const supplied = String(req.headers["x-eval-passcode"] || "").trim();
      if (timingSafeEq(supplied, evalTriggerPasscode)) return true;
    }
    return false;
  };
  /** The seat's own competitor's strategies, whose fault text it may read whole. */
  const ownStrategies = (seat: EvalSeat) => {
    const mine = db.competitorStrategyIds(seat.experimentId, seat.competitorKey);
    return (strategyId: string) => mine.has(strategyId);
  };
  const canManageEnvironment = (req: FastifyRequest, envId: string) =>
    db.getEvalExperimentByEnv(envId)?.executionTarget === "local"
      ? verifyConsoleToken(String(req.headers["x-eval-console-token"] || ""))
      : verifyEvalTriggerAuth(req);
  /**
   * The one rule for what of a strategy `req` may read. Code, when asked for: built-ins always; in a blind environment
   * only a seat's own parent; a protected strategy only to an admin. Provenance: admins only.
   */
  const strategyViewer = (req: FastifyRequest, envId: string) => {
    const blind = db.isBlindEnvironment(envId);
    let admin: boolean | undefined;
    const isAdmin = () => (admin ??= !req.seat && canManageEnvironment(req, envId));
    return (s: StrategyRecord, wantCode: boolean): StrategyRecord => {
      if (s.isBuiltin) return s;
      const hidden = s.codeProtected && !isAdmin();
      let view = s;
      if (s.sourceEnvId !== undefined && !isAdmin()) {
        const { sourceStrategyId: _id, sourceEnvId: _env, ...rest } = s;
        view = rest;
      }
      const seatParent = s.id === req.seat?.stamp.parentStrategyId;
      return wantCode && !hidden && (!blind || seatParent) ? view : { ...view, code: "" };
    };
  };

  const RUNNER_TTL_MS = 30_000;
  // A Runner keeps its sandboxes through an outage, so a running claim outlives a missed heartbeat by far.
  const claimGraceMs = Math.max(60_000, Number(process.env.EVAL_CLAIM_GRACE_MS) || DEFAULT_EVAL_CLAIM_GRACE_MS);
  const recoveryGate = createRecoveryGate(claimGraceMs);
  const liveness = setInterval(recoveryGate.markAlive, 5_000);
  liveness.unref();
  const recoverStale = (localOnly = false) =>
    recoveryGate.open() ? db.recoverInterruptedEvalExperiments(claimGraceMs, localOnly) : 0;
  // Only the server queues an experiment or runs its final evaluation.
  const RUNNER_STATUSES = new Set<EvalExperimentRecord["status"]>([
    "running", "pausing", "paused", "awaiting_budget", "awaiting_provider", "completed", "failed", "cancelled"
  ]);
  const authorizeRunner = (req: FastifyRequest, reply: FastifyReply, runnerId?: string): EvalTarget | null => {
    if (evalRunnerConfigIssue) {
      reply.code(409).send({ error: evalRunnerConfigIssue });
      return null;
    }
    const isLocal = localToken && timingSafeEq(req.headers.authorization || "", `Bearer ${localToken}`);
    if (!isLocal && !verifyWorkerAuth(req)) {
      reply.code(401).send({ error: "Unauthorized runner token." });
      return null;
    }
    if (localToken && runnerId !== undefined && isLocal !== (runnerId === localId)) {
      reply.code(403).send({ error: "Runner identity does not match its credentials." });
      return null;
    }
    // Expire synchronously before reading or renewing a Local claim, even between timer sweeps.
    if (isLocal) recoverStale(true);
    return isLocal ? "local" : "cloud";
  };
  const assigned = (exp: EvalExperimentRecord, target: EvalTarget) =>
    (exp.executionTarget ?? "cloud") === target && (target === "cloud" || exp.targetRunnerId === localId);
  const runners: Partial<Record<EvalTarget, EvalRunnerHeartbeat>> = {};
  let lastLocalCatalog: { sample: number; observedAt: number } | undefined;
  function liveRunnerFor(target: EvalTarget) {
    const state = runners[target];
    return state && Date.now() - state.lastSeenMs <= RUNNER_TTL_MS ? state : null;
  }
  // Host memory is for the private Console only.
  function runnerView(target: EvalTarget, withMemory = false) {
    const state = runners[target];
    if (!state) return { online: false, runner: null };
    const { lastSeenMs, memory, ...info } = state;
    return {
      online: Boolean(liveRunnerFor(target)),
      runner: { ...info, ...(withMemory && memory && { memory }), lastSeenAt: new Date(lastSeenMs).toISOString() }
    };
  }
  function experimentRunner(exp: EvalExperimentRecord) {
    const live = liveRunnerFor(exp.executionTarget ?? "cloud");
    return exp.executionTarget === "local" && live?.runnerId !== exp.targetRunnerId ? null : live;
  }
  function canUseStrategy(req: FastifyRequest, target: EvalTarget, strategy: StrategyRecord) {
    const owner = db.getEvalExperimentByEnv(strategy.envId);
    if (target === "cloud") return owner?.executionTarget !== "local";
    if (!owner || !assigned(owner, target) || owner.runnerId !== localId ||
        !["running", "pausing"].includes(owner.status) || req.headers["x-eval-claim"] !== `${owner.id}:${owner.claimGeneration}`) {
      return false;
    }
    return owner.rounds.some(r => r.tasks.some(t =>
      req.method === "GET" ? t.strategyId === strategy.id :
        t.strategyName.toLowerCase() === strategy.name.toLowerCase() &&
          t.cli === strategy.agentHarness && t.model === strategy.model
    ));
  }
  const evalRecovery = setInterval(() => recoverStale(), RUNNER_TTL_MS);
  evalRecovery.unref();

  const app = Fastify({
    // Console and experiment URLs carry private capabilities. Log the route template, not the URL.
    logger: process.env.NODE_ENV === "test" ? false : {
      serializers: { req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions?.url }) }
    },
    bodyLimit: 8 * 1024 * 1024,
    // One nginx-proxy hop: req.ip is the address it saw, never an X-Forwarded-For entry a client wrote.
    trustProxy: (_address: string, hop: number) => hop === 0
  });
  registerSeatAuth(app, db);

  // Helper: validate envId & confirm environment exists
  const resolveEnvOr404 = (rawEnvId: string | undefined, reply: FastifyReply): string | null => {
    if (!rawEnvId) return ENV_ID_PUBLIC;
    const lower = rawEnvId.trim().toLowerCase();
    if (!isValidEnvId(lower)) {
      reply.code(404).send({ error: "Invalid environment ID." });
      return null;
    }
    const env = db.getEnvironment(lower);
    if (!env) {
      reply.code(404).send({ error: "Environment not found." });
      return null;
    }
    return env.id;
  };

  // ---- Health & Global Registries ----

  app.get("/api/health", async () => {
    const activeInitial = db.getActivePrompt("initial", "classic", ENV_ID_PUBLIC);
    const activeIterate = db.getActivePrompt("iterate", "classic", ENV_ID_PUBLIC);
    const compute = coordinator.getComputeStatus();
    const classicCount = db.listStrategies({ envId: ENV_ID_PUBLIC, gameVariant: "classic" }).length;
    const tacticalCount = db.listStrategies({ envId: ENV_ID_PUBLIC, gameVariant: "tactical-fog" }).length;
    const evalRunnerOnline = Boolean(liveRunnerFor("cloud"));
    return {
      status: "ok",
      strategies: classicCount,
      tacticalStrategies: tacticalCount,
      totalStrategies: classicCount + tacticalCount,
      activePromptVersion: activeInitial.version,
      activeIteratePromptVersion: activeIterate.version,
      remoteComputeOnline: compute.remoteOnline,
      evalRunnerOnline,
      heavyThreshold: compute.heavyThreshold,
      timestamp: new Date().toISOString()
    };
  });

  app.get("/api/games", async () => ({
    variants: GAME_VARIANT_LIST
  }));

  // ---- Environment Metadata & Creation ----

  app.post<{ Body: { label?: string; blindMode?: boolean } }>("/api/env", async (req, reply) => {
    const env = db.createEnvironment({
      label: req.body?.label,
      blindMode: req.body?.blindMode ?? true
    });
    const baseUrl = resolveBaseUrl(req);
    return reply.code(201).send({
      environment: env,
      urls: {
        classic: `${baseUrl}/env/${env.id}/games/classic/arena`,
        tacticalFog: `${baseUrl}/env/${env.id}/games/tactical-fog/arena`
      }
    });
  });

  app.get<{ Params: { envId: string } }>("/api/env/:envId", async (req, reply) => {
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    const env = db.getEnvironment(envId)!;
    const experiment = db.getEvalExperimentByEnv(envId);
    return { environment: env, experiment };
  });

  const withEvalRoles = (envId: string, tournaments: TournamentSummary[]): TournamentSummary[] => {
    const exp = db.getEvalExperimentByEnv(envId);
    return tournaments.map((t) => {
      const role = evalRole(t, exp);
      return role ? { ...t, evalRole: role } : t;
    });
  };

  // Matches are only ever added, so their count and the rated fields of every strategy identify a result.
  const ratingCache = new Map<string, { version: string; result: ReturnType<typeof computeRatings> }>();
  /**
   * `tournamentIds` rates only those tournaments' games: a final evaluation, where every pair plays alike, so like a
   * tournament it ranks every entry that played. Otherwise schedules differ and only established entries rank.
   */
  const leaderboardMinGames = (tournamentIds?: string[]) => (tournamentIds ? 1 : LEADERBOARD_MIN_GAMES);
  const leaderboardRatings = (envId: string, variant: GameVariant, strategies: StrategyRecord[], tournamentIds?: string[]) => {
    const key = `${envId}:${variant}:${tournamentIds ? "final" : "all"}`;
    const version = crypto.createHash("sha256").update(JSON.stringify([
      db.countMatches(variant, envId, tournamentIds),
      tournamentIds ?? null,
      strategies.map((s) => [s.id, s.name, s.version, s.model, s.promptVersion, s.iterationRound, s.parentStrategyId, s.isBuiltin])
    ])).digest("hex");
    const hit = ratingCache.get(key);
    if (hit?.version === version) return hit.result;
    const result = computeRatings(strategies, db.listAllMatchesForRatings(variant, envId, tournamentIds), {
      minRankedGames: leaderboardMinGames(tournamentIds)
    });
    ratingCache.delete(key);
    ratingCache.set(key, { version, result });
    if (ratingCache.size > 32) ratingCache.delete(ratingCache.keys().next().value!);
    return result;
  };

  // Shared by the env route and the claim-scoped runner route; `authorized` gates blind rival execution.
  // `feedbackGames` sizes an experiment's round tournament on the server, whatever seed count the Runner sends.
  const createTournament = async (
    req: FastifyRequest, reply: FastifyReply, envId: string, authorized: () => boolean,
    pausingExperiment?: EvalExperimentRecord, feedbackGames?: number
  ) => {
    const body = (req.body || {}) as {
      name?: string;
      strategyIds?: string[];
      mode?: "1v1" | "ffa";
      seedCount?: number;
      baseSeed?: number;
      swapSeats?: boolean;
    };
    const rawIds = Array.isArray(body.strategyIds) ? Array.from(new Set(body.strategyIds)) : [];
    const mode = body.mode === "ffa" ? "ffa" : "1v1";
    const allowed = authorized();
    const { maxStrategies, maxGames } = tournamentLimits(envId, allowed);
    const scope = envId === ENV_ID_PUBLIC ? "Public tournaments" : maxGames ? "Tournaments without operator access" : "Tournaments";
    if (rawIds.length < 2 || rawIds.length > maxStrategies || rawIds.length !== body.strategyIds?.length) {
      return reply.code(400).send({ error: `${scope} accept 2 to ${maxStrategies} unique strategies.` });
    }
    if (mode === "ffa" && rawIds.length > 4) {
      return reply.code(400).send({ error: "Free-for-all mode supports up to 4 strategies per map." });
    }

    const key = requestKey(req);
    const tournamentId = key
      ? `tour-${crypto.createHash("sha256").update(JSON.stringify([envId, key])).digest("hex")}`
      : `tour-${crypto.randomUUID()}`;
    const previous = key ? db.getTournament(tournamentId, envId) : null;
    const seedCount = feedbackGames !== undefined
      ? feedbackSeedCount(feedbackGames, rawIds.length)
      : Math.min(10, Math.max(1, Math.floor(Number(body.seedCount) || 3)));
    const baseSeed = typeof body.baseSeed === "number" && Number.isFinite(body.baseSeed) ? normalizeSeed(body.baseSeed) : null;
    const seeds = baseSeed !== null
      ? Array.from({ length: seedCount }, (_, k) => (baseSeed + k * 17) % SEED_LIMIT)
      : previous?.seeds ?? freshSeeds(seedCount, db.listUsedSeeds(envId));
    const swapSeats = body.swapSeats !== false;
    const games = tournamentGames(rawIds.length, seedCount, swapSeats, mode);
    if (maxGames !== null && games > maxGames) {
      return reply.code(400).send({ error: `${scope} allow at most ${maxGames} games; this one would play ${games}.` });
    }
    const cupName = (variant: GameVariant) =>
      body.name?.trim() || `${variant === "tactical-fog" ? "Tactical Cup" : "Arena Cup"} #${seeds[0]}`;
    if (previous) {
      if (previous.name !== cupName(previous.gameVariant) || previous.seeds.length !== seedCount ||
          previous.seeds[0] !== seeds[0] || previous.swapSeats !== swapSeats ||
          previous.mode !== (previous.gameVariant === "tactical-fog" ? "1v1" : mode) ||
          JSON.stringify(previous.strategyIds) !== JSON.stringify(rawIds)) {
        return reply.code(409).send({ error: "Idempotency key already used for a different tournament." });
      }
      return reply.code(202).send({ tournament: previous, matches: db.listMatchesByTournament(previous.id, envId) });
    }
    // A retry can still recover an accepted tournament, but a pause blocks new ones.
    if (pausingExperiment) return { experiment: pausingExperiment };

    const strategies: StrategyRecord[] = [];
    for (const id of rawIds) {
      const s = db.getStrategy(id, envId);
      if (!s) return reply.code(404).send({ error: `Strategy not found in this environment: ${id}` });
      strategies.push(s);
    }
    if (db.isBlindEnvironment(envId) && strategies.some((s) => !s.isBuiltin) && !allowed) {
      return reply.code(403).send({
        error: "Creating tournaments with non-builtin strategies in a blind environment requires console/runner auth."
      });
    }

    const variant = strategies[0].gameVariant;
    if (strategies.some((s) => s.gameVariant !== variant)) {
      return reply.code(400).send({ error: "All strategies in a tournament must belong to the same game variant." });
    }
    const effectiveMode = variant === "tactical-fog" ? "1v1" : mode;

    const summary = coordinator.enqueueTournament({
      id: tournamentId,
      envId,
      gameVariant: variant,
      name: cupName(variant),
      mode: effectiveMode,
      strategies,
      seeds,
      swapSeats
    });

    return reply.code(202).send({ tournament: summary, matches: [] });
  };

  // Shared by the env route and the Runner's seat fallback. `refusal` re-checks the seat or claim after validation.
  const registerStrategy = async (
    req: FastifyRequest, reply: FastifyReply, envId: string, seat: EvalSeat | null,
    refusal: () => { status: number; error: string } | null = () => null
  ) => {
    const body = (req.body || {}) as {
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
      telemetry?: StrategyTelemetry;
    };

    // A seat's identity, guide and lineage come from its server record, never from the request.
    const stamp = seat?.stamp;
    const gameVariant = stamp ? stamp.gameVariant : parseVariant(body.gameVariant);
    const name = stamp ? stamp.name : (body.name || "").trim();
    const model = stamp ? stamp.model : (body.model || "").trim();
    const author = stamp ? "AutoEval" : (body.author || "Anonymous").trim();
    const agentHarness = stamp ? stamp.agentHarness : (body.agentHarness || "api").trim();
    const promptVersion = stamp ? stamp.promptVersion : (body.promptVersion || "").trim();
    const parentStrategyId = stamp ? stamp.parentStrategyId : (body.parentStrategyId || "").trim() || null;
    const basedOnTournamentId = stamp ? stamp.basedOnTournamentId : (body.basedOnTournamentId || "").trim() || null;
    const iterationNotes = (body.iterationNotes || "").trim();
    const description = (body.description || "").trim();
    const code = typeof body.code === "string" ? body.code : "";

    if (!name || name.length > 48) {
      return reply.code(400).send({ error: "Strategy name is required (1-48 characters)." });
    }
    // A copy under a benchmark's name would pass for it on the leaderboard.
    if (db.protectedNameTaken(envId, gameVariant, name) && !canManageEnvironment(req, envId)) {
      return reply.code(409).send({ error: `'${name}' is the name of a protected benchmark strategy; choose another name.` });
    }
    if (!model || model.length > 64) {
      return reply
        .code(400)
        .send({ error: "Field 'model' is required (e.g. 'gemini-4-neon', 'gpt-6.3-astra', or 'human')." });
    }
    if (!promptVersion) {
      return reply.code(400).send({
        error:
          "Field 'promptVersion' is required (use the active YYYYMMDD-HHMMSS version from llms.txt, or 'manual')."
      });
    }
    if (promptVersion !== "manual" && db.getPrompt(promptVersion, envId)?.gameVariant !== gameVariant) {
      return reply.code(400).send({
        error: `Unknown promptVersion '${promptVersion}' for ${gameVariant} in this environment.`
      });
    }
    if (basedOnTournamentId) {
      const tour = db.getTournament(basedOnTournamentId, envId);
      if (!tour || tour.gameVariant !== gameVariant || !parentStrategyId || !tour.strategyIds.includes(parentStrategyId)) {
        return reply.code(400).send({ error: "The parent must have entered the specified tournament." });
      }
    }
    if (parentStrategyId) {
      const parent = db.getStrategy(parentStrategyId, envId);
      if (!parent) {
        return reply.code(400).send({
          error: `Unknown parentStrategyId '${parentStrategyId}' in environment '${envId}'.`
        });
      }
      if (parent.gameVariant !== gameVariant) {
        return reply.code(400).send({
          error: `Parent strategy '${parent.name}' belongs to '${parent.gameVariant}', cannot iterate under '${gameVariant}'.`
        });
      }
    }

    // A submission is a write the caller meant to make, so a disconnect does not cancel it.
    const options = { principal: validationPrincipal(req) };
    let report;
    try {
      report = gameVariant === "tactical-fog"
        ? await validateTacticalStrategyCode(code, options)
        : await validateStrategyCode(code, options);
    } catch (err) {
      if (err instanceof ValidationQueueFullError || err instanceof SeatHostFaultError) return sendBusy(reply, err);
      throw err;
    }
    if (!report.valid) {
      return reply.code(422).send({
        error: "Strategy failed unified interface validation.",
        report
      });
    }
    // No await from here to the write, so a revocation or claim change during validation still applies.
    const refused = refusal();
    if (refused) return reply.code(refused.status).send({ error: refused.error });

    const { record, duplicate } = db.createStrategy({
      envId,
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
      validation: report,
      telemetry: seat ? null : body.telemetry ?? null,
      seatId: seat?.id ?? null,
      iterationRound: stamp?.iterationRound
    });

    const baseUrl = resolveBaseUrl(req);
    return reply.code(duplicate ? 200 : 201).send({
      strategy: strategyViewer(req, envId)(record, true),
      duplicate,
      report,
      receipt: {
        id: record.id,
        envId: record.envId,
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
        viewUrl: `${baseUrl}/env/${record.envId}/games/${record.gameVariant}/submit?strategy=${record.id}`
      }
    });
  };

  // ---- Register unified Env-Scoped APIs under BOTH `/api/env/:envId` AND legacy `/api` (env=public) ----

  function registerEnvScopedRoutes(prefix: string, fixedEnvId?: string) {
    const getEnv = (req: FastifyRequest, reply: FastifyReply): string | null => {
      if (fixedEnvId) return fixedEnvId;
      const p = req.params as { envId?: string };
      return resolveEnvOr404(p.envId, reply);
    };

    // Env-scoped variant guides
    app.get(`${prefix}/games/:variant/llms.txt`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      const active = db.getActivePrompt("initial", variant, envId);
      const rendered = renderPromptContent(active.content, resolveBaseUrl(req), active.version, envId);
      return reply.type("text/plain; charset=utf-8").send(rendered);
    });

    app.get(`${prefix}/games/:variant/llms-iterate.txt`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      const active = db.getActivePrompt("iterate", variant, envId);
      const rendered = renderPromptContent(active.content, resolveBaseUrl(req), active.version, envId);
      return reply.type("text/plain; charset=utf-8").send(rendered);
    });

    const specLimits = (variant: GameVariant) => {
      const limits = strategyLimits(variant);
      return {
        ...limits,
        // Pre-20261218 field names, kept for old clients.
        avgTickMs: limits.thinkingUnitMs,
        peakTickMs: getGameVariantMeta(variant).legacyLimits.peakTickMs,
        maxStrikes: limits.maxConsecutiveFaults,
        deprecated: {
          avgTickMs: "Alias of thinkingUnitMs: a one-tick target, not a limit.",
          peakTickMs: "Retired and not enforced; only decisionHardCapMs faults a slow decision.",
          maxStrikes: "Alias of maxConsecutiveFaults."
        }
      };
    };

    // Spec (both /games/:variant/spec and legacy /spec?variant=)
    const handleSpec = async (req: FastifyRequest, reply: FastifyReply, variant: GameVariant) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const active = db.getActivePrompt("initial", variant, envId);
      const activeIterate = db.getActivePrompt("iterate", variant, envId);
      const baseUrl = resolveBaseUrl(req);
      const isTactical = variant === "tactical-fog";
      return {
        version: "v1",
        envId,
        blindMode: db.isBlindEnvironment(envId),
        gameVariant: variant,
        versionFormat: "YYYYMMDD-HHMMSS",
        activePromptVersion: active.version,
        activeIteratePromptVersion: activeIterate.version,
        llmsTxtUrl: `${baseUrl}/api/env/${envId}/games/${variant}/llms.txt`,
        llmsIterateTxtUrl: `${baseUrl}/api/env/${envId}/games/${variant}/llms-iterate.txt`,
        bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant, envId),
        requiredFunction: isTactical
          ? "function decideSquad(state, memory) -> { [allyId]: { drive, turn, turretTurn, fire } }"
          : "function decide(state, memory) -> { drive, turn, fire }",
        optionalFunction: "function init(meta, memory) -> void",
        limits: specLimits(variant),
        // Tells the tournament page this requester's field size; tournament creation checks the same auth.
        tournamentLimits: tournamentLimits(envId, canManageEnvironment(req, envId)),
        rules: isTactical ? TACTICAL_RULES : DEFAULT_RULES,
        starterTemplate: isTactical ? TACTICAL_STARTER_TEMPLATE_CODE : STARTER_TEMPLATE_CODE,
        aiPrompt: renderPromptContent(active.content, baseUrl, active.version, envId)
      };
    };

    app.get(`${prefix}/games/:variant/spec`, async (req, reply) => {
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      return handleSpec(req, reply, variant);
    });

    app.get(`${prefix}/spec`, async (req, reply) => {
      const q = req.query as { variant?: string };
      return handleSpec(req, reply, parseVariant(q.variant));
    });

    // The engine reference is the same in every environment: it holds no strategy code.
    app.get(`${prefix}/games/:variant/reference`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      const manifest = readReference(variant);
      if (!manifest) return reply.code(404).send({ error: "Engine reference not built (npm run build:reference)." });
      return sendJsonCompressed(req, reply, manifest);
    });

    // Prompts
    const handleListPrompts = async (req: FastifyRequest, reply: FastifyReply, variant: GameVariant) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const baseUrl = resolveBaseUrl(req);
      const q = req.query as { kind?: string };
      const kindFilter: PromptKind | undefined =
        q.kind === "initial" || q.kind === "iterate" ? q.kind : undefined;
      const prompts = db.listPrompts(kindFilter, variant, envId);
      const activeInitial = db.getActivePrompt("initial", variant, envId);
      const activeIterate = db.getActivePrompt("iterate", variant, envId);
      return {
        envId,
        gameVariant: variant,
        activeVersion: activeInitial.version,
        activeInitialVersion: activeInitial.version,
        activeIterateVersion: activeIterate.version,
        llmsTxtUrl: `${baseUrl}/api/env/${envId}/games/${variant}/llms.txt`,
        llmsIterateTxtUrl: `${baseUrl}/api/env/${envId}/games/${variant}/llms-iterate.txt`,
        bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant, envId, kindFilter),
        prompts: prompts.map(prompt => seatSafePrompt(req, prompt))
      };
    };

    app.get(`${prefix}/games/:variant/prompts`, async (req, reply) => {
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      return handleListPrompts(req, reply, variant);
    });

    app.get(`${prefix}/prompts`, async (req, reply) => {
      const q = req.query as { variant?: string };
      return handleListPrompts(req, reply, parseVariant(q.variant));
    });

    app.get(`${prefix}/prompts/latest`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const q = req.query as { format?: string; kind?: string; variant?: string };
      const variant = parseVariant(q.variant);
      const kind: PromptKind = q.kind === "iterate" ? "iterate" : "initial";
      const active = db.getActivePrompt(kind, variant, envId);
      const baseUrl = resolveBaseUrl(req);
      const renderedContent = renderPromptContent(active.content, baseUrl, active.version, envId);
      if (q.format === "text") {
        return reply.type("text/plain; charset=utf-8").send(renderedContent);
      }
      return {
        prompt: seatSafePrompt(req, active),
        renderedContent,
        llmsTxtUrl: `${baseUrl}/api/env/${envId}/games/${variant}/${kind === "iterate" ? "llms-iterate.txt" : "llms.txt"}`,
        bootstrapPrompt: buildBootstrapInstruction(baseUrl, variant, envId, kind)
      };
    });

    app.get(`${prefix}/prompts/:version`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const version = (req.params as { version: string }).version;
      const q = req.query as { format?: string };
      const found = db.getPrompt(version, envId);
      if (!found) return reply.code(404).send({ error: `Prompt version not found: ${version}` });
      const renderedContent = renderPromptContent(found.content, resolveBaseUrl(req), found.version, envId);
      if (q.format === "text") {
        return reply.type("text/plain; charset=utf-8").send(renderedContent);
      }
      return { prompt: seatSafePrompt(req, found), renderedContent };
    });

    app.post(`${prefix}/prompts`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const body = (req.body || {}) as {
        gameVariant?: GameVariant;
        kind?: PromptKind;
        title?: string;
        changelog?: string;
        content?: string;
        activate?: boolean;
      };
      const gameVariant = parseVariant(body.gameVariant);
      const kind: PromptKind = body.kind === "iterate" ? "iterate" : "initial";
      const title = (body.title || "").trim();
      const changelog = (body.changelog || "").trim();
      const content = typeof body.content === "string" ? body.content.trim() : "";

      if (!title || title.length > 100) {
        return reply.code(400).send({ error: "Prompt title is required (1-100 characters)." });
      }
      if (!content || content.length < 40) {
        return reply.code(400).send({ error: "Prompt content must be at least 40 characters." });
      }

      const prompt = db.createPrompt({
        envId,
        gameVariant,
        kind,
        title,
        changelog: changelog || "Prompt update",
        content,
        activate: body.activate !== false
      });
      return reply.code(201).send({ prompt });
    });

    app.post(`${prefix}/prompts/:version/activate`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const version = (req.params as { version: string }).version;
      const prompt = db.activatePrompt(version, envId);
      if (!prompt) return reply.code(404).send({ error: `Prompt version not found: ${version}` });
      return { prompt };
    });

    // Strategies (with strict blindMode source protection!)
    const handleListStrategies = async (req: FastifyRequest, reply: FastifyReply, variant: GameVariant) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const q = req.query as { promptVersion?: string; model?: string; includeCode?: string };
      const includeCode = q.includeCode === "1" || q.includeCode === "true";
      const view = strategyViewer(req, envId);
      const rows = db.listStrategies({
        envId,
        gameVariant: variant,
        promptVersion: q.promptVersion?.trim() || undefined,
        model: q.model?.trim() || undefined
      });
      return { strategies: rows.map((s) => view(s, includeCode)) };
    };

    app.get(`${prefix}/games/:variant/strategies`, async (req, reply) => {
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      return handleListStrategies(req, reply, variant);
    });

    app.get(`${prefix}/strategies`, async (req, reply) => {
      const q = req.query as { variant?: string };
      return handleListStrategies(req, reply, parseVariant(q.variant));
    });

    app.get(`${prefix}/strategies/:id`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const id = (req.params as { id: string }).id;
      const q = req.query as { includeCode?: string };
      // A seat reads only its own parent, with code.
      if (req.seat && id !== req.seat.stamp.parentStrategyId) return denySeat(reply);
      const strategy = db.getStrategy(id, envId);
      if (!strategy) return reply.code(404).send({ error: "Strategy not found." });
      const wantCode = Boolean(req.seat) || q.includeCode === "1" || q.includeCode === "true";
      return { strategy: strategyViewer(req, envId)(strategy, wantCode) };
    });

    app.get(`${prefix}/strategies/:id/analysis`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const id = (req.params as { id: string }).id;
      const q = req.query as { tournamentId?: string };
      const seat = req.seat;
      // A seat analyzes only its parent, by default in the tournament it iterates on.
      const tournamentId = q.tournamentId?.trim() || seat?.stamp.basedOnTournamentId || undefined;
      if (seat && (id !== seat.stamp.parentStrategyId || !seatSeesTournament(seat, tournamentId))) return denySeat(reply);
      const strategy = db.getStrategy(id, envId);
      if (!strategy) return reply.code(404).send({ error: "Strategy not found." });
      const baseUrl = resolveBaseUrl(req);
      const tournamentRecord = tournamentId ? db.getTournament(tournamentId, envId) : null;
      if (tournamentId && (!tournamentRecord || !tournamentRecord.strategyIds.includes(strategy.id))) {
        return reply.code(404).send({ error: "No matching tournament for this strategy." });
      }
      let analysis;
      try {
        analysis = await analyze(strategy, baseUrl, envId, tournamentId, sparringPrincipal(req), clientGone(reply));
      } catch (err) {
        if (err instanceof ServerBusyError) return sendBusy(reply, err);
        throw err;
      }
      // Identical requests share one result, so each caller gets a copy with the code it may see.
      analysis = { ...analysis, code: strategyViewer(req, envId)(strategy, true).code };
      if (seat) {
        // The parent's children are this round's submissions, and later tournaments are not the seat's to see.
        analysis = {
          ...analysis,
          lineage: analysis.lineage.filter(entry => entry.iterationRound < seat.round),
          tournaments: analysis.tournaments.filter(entry => seatSeesTournament(seat, entry.id))
        };
      }
      return {
        analysis,
        iterateBootstrapPrompt: buildIterateBootstrapInstruction(
          baseUrl,
          {
            id: strategy.id,
            envId,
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
                matchCount: analysis.scope.eligibleMatches
              }
            : tournamentId
              ? { id: tournamentId, name: tournamentId }
              : null
        )
      };
    });

    app.post(`${prefix}/strategies/validate`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const body = (req.body || {}) as { code?: string; gameVariant?: GameVariant };
      const code = typeof body.code === "string" ? body.code : "";
      const variant = parseVariant(body.gameVariant);
      const options = { principal: validationPrincipal(req), signal: clientGone(reply) };
      try {
        const report = variant === "tactical-fog"
          ? await validateTacticalStrategyCode(code, options)
          : await validateStrategyCode(code, options);
        return reply.code(200).send({ report });
      } catch (err) {
        if (err instanceof ValidationQueueFullError || err instanceof SeatHostFaultError) return sendBusy(reply, err);
        throw err;
      }
    });

    /** Validation of inline sources and of the candidate happens in the job; everything else is checked here. */
    const parseSparring = (
      req: FastifyRequest, envId: string, kind: "sync" | "async"
    ): { input: SparringJobInput } | { status: number; error: string } => {
      // A key revoked while the body was read has had its jobs cancelled already; start none for it.
      if (req.seat && !seatKeyStillValid(req, db)) return { status: 401, error: seatKeyRefusal(req, db) };
      const body = (req.body || {}) as {
        gameVariant?: GameVariant;
        code?: string;
        opponentIds?: unknown;
        baselineCode?: string;
        selfPlay?: boolean;
        seeds?: unknown;
        swapSeats?: boolean;
        maxTicks?: unknown;
      };
      const code = typeof body.code === "string" ? body.code : "";
      const variant = parseVariant(body.gameVariant);
      const blind = db.isBlindEnvironment(envId);
      const baselineCode = typeof body.baselineCode === "string" && body.baselineCode.trim() ? body.baselineCode : "";
      const selfPlay = Boolean(body.selfPlay);
      // A queued job keeps its sources, so it never holds more than a strategy may be.
      if (kind === "async" && [code, baselineCode].some((source) => Buffer.byteLength(source, "utf8") > MAX_STRATEGY_BYTES)) {
        return { status: 413, error: `code and baselineCode may be at most ${MAX_STRATEGY_BYTES} bytes.` };
      }
      const ids: unknown[] = Array.isArray(body.opponentIds) ? body.opponentIds : [];
      if (ids.some((id) => typeof id !== "string")) return { status: 400, error: "opponentIds must be strategy IDs (strings)." };
      if (body.maxTicks !== undefined && body.maxTicks !== null &&
          !(typeof body.maxTicks === "number" && body.maxTicks >= 120 && body.maxTicks <= 2400)) {
        return { status: 400, error: "maxTicks must be a number from 120 to 2400." };
      }
      const rawSeeds = Array.isArray(body.seeds) ? (body.seeds as number[]) : undefined;
      if (kind === "async") {
        if (ids.length > MAX_JOB_OPPONENTS) return { status: 400, error: `A job plays at most ${MAX_JOB_OPPONENTS} opponents by ID.` };
        if (body.seeds !== undefined && (!rawSeeds || rawSeeds.length > MAX_JOB_SEEDS ||
            rawSeeds.some((seed) => typeof seed !== "number" || !Number.isFinite(seed)))) {
          return { status: 400, error: `seeds must be an array of at most ${MAX_JOB_SEEDS} numbers.` };
        }
      }
      const requestedIds = ids.length > 0
        ? (kind === "sync" ? ids.slice(0, MAX_SPARRING_OPPONENTS) : ids) as string[]
        : baselineCode || selfPlay
          ? []
          : getGameVariantMeta(variant).defaultSparringOpponents;

      const opponents: StrategyRecord[] = [];
      for (const id of requestedIds) {
        const s = db.getStrategy(id, envId);
        if (!s) return { status: 404, error: `Opponent strategy not found in this environment: ${id}` };
        if (s.gameVariant !== variant) {
          return { status: 400, error: `Opponent strategy '${s.name}' belongs to variant '${s.gameVariant}', not '${variant}'.` };
        }
        if (blind && !s.isBuiltin) {
          return {
            status: 403,
            error:
              "In blindMode, sparring only allows built-in benchmarks (isBuiltin), inline baselineCode (your own previous version), or selfPlay. Sparring against rival competitors is prohibited."
          };
        }
        opponents.push(s);
      }
      const opponentCount = opponents.length + (baselineCode ? 1 : 0) + (selfPlay ? 1 : 0);
      if (opponentCount === 0) {
        return { status: 400, error: "Select at least one sparring opponent (built-in, baselineCode, or selfPlay)." };
      }
      const seeds = normalizeSparringSeeds(rawSeeds, kind === "sync" ? MAX_SPARRING_SEEDS : MAX_JOB_SEEDS);
      const swapSeats = body.swapSeats !== false;
      if (kind === "async" && seeds.length * (swapSeats ? 2 : 1) * opponentCount > MAX_JOB_GAMES) {
        return { status: 400, error: `A job plays at most ${MAX_JOB_GAMES} games (seeds x seats x opponents).` };
      }
      return {
        input: {
          envId,
          principal: sparringPrincipal(req),
          validationPrincipal: validationPrincipal(req),
          code,
          variant,
          opponents,
          baselineCode,
          selfPlay,
          seeds,
          swapSeats,
          maxTicks: sparringMaxTicks(variant, body.maxTicks)
        }
      };
    };

    // The blocking form keeps its 35 s budget and has a lane of its own, served ahead of jobs.
    app.post(`${prefix}/strategies/sparring`, async (req, reply) => {
      const deadlineMs = Date.now() + SPARRING_TIME_BUDGET_MS;
      const gone = clientGone(reply);
      const envId = getEnv(req, reply);
      if (!envId) return;
      const parsed = parseSparring(req, envId, "sync");
      if ("error" in parsed) return reply.code(parsed.status).send({ error: parsed.error });
      const { input } = parsed;
      // Oversized sources fail validation's static stage at once, so answer that without queueing them.
      for (const [source, error] of [
        [input.baselineCode, "baselineCode failed validation before sparring."],
        [input.code, "Strategy failed validation before sparring."]
      ] as const) {
        if (Buffer.byteLength(source, "utf8") > MAX_STRATEGY_BYTES) {
          return reply.code(422).send({ error, report: await validateSparringCode(source, input.variant) });
        }
      }
      const busy = (error: string, retryAfterSec = 10) =>
        reply.code(503).header("Retry-After", String(retryAfterSec)).send({ error, retryAfterSec });
      const submitted = sparring.submit(input, { kind: "sync", deadlineMs, signal: gone });
      if (!submitted.ok) return busy("The server is busy: too many sparring requests are waiting. Retry later.", submitted.retryAfterSec);
      const { job } = submitted;
      await job.done;

      const failure = job.failure;
      if (failure?.kind === "baseline") {
        return reply.code(422).send({ error: "baselineCode failed validation before sparring.", report: failure.validation });
      }
      if (failure?.kind === "candidate") {
        return reply.code(422).send({ error: "Strategy failed validation before sparring.", report: failure.validation });
      }
      if (failure?.kind === "validation_queue_full") {
        return reply.code(429).header("Retry-After", String(failure.retryAfterSec)).send({ error: failure.message, retryAfterSec: failure.retryAfterSec });
      }
      if (failure?.kind === "error") throw new Error(failure.message);
      if (failure?.kind === "validation_cancelled") {
        return busy(`The server is busy: validation did not finish within ${SPARRING_TIME_BUDGET_MS / 1000} s. Retry later.`);
      }
      if (!job.report || job.report.totalGames === 0) {
        return busy(
          `The server is busy: no sparring game finished within ${SPARRING_TIME_BUDGET_MS / 1000} s. Retry with fewer seeds or opponents.`
        );
      }
      return reply.code(200).send({ report: job.report });
    });

    app.post(`${prefix}/strategies/sparring/jobs`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const parsed = parseSparring(req, envId, "async");
      if ("error" in parsed) return reply.code(parsed.status).send({ error: parsed.error });
      const submitted = sparring.submit(parsed.input, { kind: "async" });
      if (!submitted.ok) {
        return reply
          .code(submitted.status)
          .header("Retry-After", String(submitted.retryAfterSec))
          .send({ error: submitted.error, retryAfterSec: submitted.retryAfterSec });
      }
      return reply.code(202).send({ job: sparring.view(submitted.job) });
    });

    const findJob = (req: FastifyRequest, reply: FastifyReply) => {
      const envId = getEnv(req, reply);
      if (!envId) return null;
      const job = sparring.get((req.params as { id: string }).id, envId, sparringPrincipal(req));
      if (!job) void reply.code(404).send({ error: "Sparring job not found." });
      return job;
    };
    app.get(`${prefix}/strategies/sparring/jobs/:id`, async (req, reply) => {
      const job = findJob(req, reply);
      if (!job) return reply;
      const waitMs = Math.min(MAX_JOB_WAIT_MS, Math.max(0, Math.floor(Number((req.query as { waitMs?: string }).waitMs) || 0)));
      await sparring.waitFor(job, waitMs, clientGone(reply));
      return { job: sparring.view(job) };
    });

    app.delete(`${prefix}/strategies/sparring/jobs/:id`, async (req, reply) => {
      const job = findJob(req, reply);
      if (!job) return reply;
      sparring.cancel(job);
      return { job: sparring.view(job) };
    });

    app.post(`${prefix}/strategies`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const seat = req.seat;
      return registerStrategy(req, reply, envId, seat, () =>
        !seat || seatKeyStillValid(req, db) ? null : { status: 401, error: seatKeyRefusal(req, db) });
    });

    app.patch(`${prefix}/strategies/:id`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const admin = canManageEnvironment(req, envId);
      if (db.isBlindEnvironment(envId) && !admin) {
        return reply.code(403).send({ error: "Modifying strategies in a blind environment requires admin/console auth." });
      }
      const id = (req.params as { id: string }).id;
      const existing = db.getStrategy(id, envId);
      if (!admin && existing?.codeProtected) {
        return reply.code(403).send({ error: "This is a protected benchmark strategy; only an environment admin may change it." });
      }
      const body = (req.body || {}) as {
        name?: string;
        model?: string;
        author?: string;
        agentHarness?: string;
        description?: string;
        iterationNotes?: string;
      };
      if (!admin && existing && typeof body.name === "string" &&
          db.protectedNameTaken(envId, existing.gameVariant, body.name, id)) {
        return reply.code(409).send({ error: `'${body.name.trim()}' is the name of a protected benchmark strategy; choose another name.` });
      }
      const res = db.updateStrategyMetadata(id, body, envId);
      if (!res.record) {
        return reply.code(res.error?.includes("not found") ? 404 : 400).send({ error: res.error });
      }
      return { strategy: strategyViewer(req, envId)(res.record, true) };
    });

    app.delete(`${prefix}/strategies/:id`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const admin = canManageEnvironment(req, envId);
      if (db.isBlindEnvironment(envId) && !admin) {
        return reply.code(403).send({ error: "Deleting strategies in a blind environment requires admin/console auth." });
      }
      const id = (req.params as { id: string }).id;
      if (!admin && db.getStrategy(id, envId)?.codeProtected) {
        return reply.code(403).send({ error: "This is a protected benchmark strategy; only an environment admin may delete it." });
      }
      const res = db.deleteStrategy(id, envId, { allowProtected: admin });
      if (!res.deleted) {
        return reply.code(400).send({ error: res.reason || "Cannot delete strategy." });
      }
      return { ok: true };
    });

    // Matches
    app.post(`${prefix}/matches`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const body = (req.body || {}) as { strategyIds?: string[]; seed?: number; maxTicks?: number };
      const ids = Array.isArray(body.strategyIds) ? body.strategyIds : [];
      if (ids.length < 2 || ids.length > 4 || new Set(ids).size !== ids.length) {
        return reply.code(400).send({ error: "Select between 2 and 4 unique strategies for a match." });
      }

      const strategies: StrategyRecord[] = [];
      for (const id of ids) {
        const s = db.getStrategy(id, envId);
        if (!s) return reply.code(404).send({ error: `Strategy not found in this environment: ${id}` });
        strategies.push(s);
      }
      if (db.isBlindEnvironment(envId) && strategies.some((s) => !s.isBuiltin) && !canManageEnvironment(req, envId)) {
        return reply.code(403).send({
          error: "Running matches with non-builtin strategies in a blind environment requires console/runner auth."
        });
      }

      const variant = strategies[0].gameVariant;
      if (strategies.some((s) => s.gameVariant !== variant)) {
        return reply.code(400).send({ error: "All strategies in a match must belong to the same game variant." });
      }
      if (variant === "tactical-fog" && strategies.length !== 2) {
        return reply.code(400).send({ error: "Tactical Fog 2v2 matches require exactly 2 squad strategies." });
      }

      const seed = typeof body.seed === "number" && Number.isFinite(body.seed)
        ? normalizeSeed(body.seed)
        : freshSeeds(1, db.listUsedSeeds(envId))[0];
      const maxTicks =
        typeof body.maxTicks === "number" && body.maxTicks >= 100 && body.maxTicks <= 4800
          ? Math.floor(body.maxTicks)
          : variant === "tactical-fog"
            ? TACTICAL_RULES.maxTicks
            : DEFAULT_RULES.maxTicks;

      const { replay, durationMs } = await runMatch(strategies, seed, maxTicks);
      const mode = variant === "tactical-fog" ? "2v2-fog" : strategies.length === 2 ? "1v1" : `ffa-${strategies.length}`;
      const summary = db.saveMatch({ envId, gameVariant: variant, mode, replay, durationMs });

      return reply.code(201).send({ summary, replay });
    });

    app.get(`${prefix}/games/:variant/matches`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      const q = req.query as { limit?: string; before?: string; beforeId?: string };
      const limit = Math.min(200, Math.max(1, Number(q.limit) || 30));
      return { matches: db.listMatches(limit, variant, envId, parseBefore(q.before, q.beforeId)) };
    });

    app.get(`${prefix}/matches`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const q = req.query as { limit?: string; variant?: string; before?: string; beforeId?: string };
      const limit = Math.min(100, Math.max(1, Number(q.limit) || 30));
      const variant = q.variant ? parseVariant(q.variant) : undefined;
      return { matches: db.listMatches(limit, variant, envId, parseBefore(q.before, q.beforeId)) };
    });

    app.get(`${prefix}/matches/:id`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const id = (req.params as { id: string }).id;
      const q = req.query as { compact?: string };
      // For legacy /api/matches/:id (fixedEnvId === 'public'), allow loading public matches only;
      // private env matches MUST be fetched via /api/env/:envId/matches/:id!
      const stored = db.getMatchSummary(id, envId);
      if (!stored) return reply.code(404).send({ error: "Match not found." });
      if (req.seat && !seatSeesTournament(req.seat, stored.tournamentId)) return denySeat(reply);
      // A seat reads other competitors' fault text redacted; its own competitor's stays whole.
      const keep = req.seat ? ownStrategies(req.seat) : null;
      const summary = keep ? redactSummary(stored, keep) : stored;
      const loadReplay = keep
        ? () => {
          const json = db.getMatchReplayJson(id);
          return json === null ? null : JSON.stringify(redactReplay(JSON.parse(json) as MatchReplay, keep));
        }
        : () => db.getMatchReplayJson(id);
      const view = keep ? `kept:${stored.participants.filter((p) => keep(p.strategyId)).map((p) => p.seat).join(",")}` : "";
      if (q.compact === "1" || q.compact === "true") {
        const replayJson = loadReplay();
        if (replayJson === null) return reply.code(404).send({ error: "Match not found." });
        // The stored text is already the compact replay's JSON; splice it in rather than parse it here.
        return sendRenderedJson(reply, await renderJsonText(`{"summary":${JSON.stringify(summary)},"replay":${replayJson}}`, acceptsGzip(req)));
      }
      try {
        return sendRenderedJson(reply, await renderFullReplay(summary, loadReplay, acceptsGzip(req), sparringPrincipal(req), clientGone(reply), view));
      } catch (err) {
        if (err instanceof ServerBusyError) return sendBusy(reply, err);
        throw err;
      }
    });

    // Tournaments
    app.post(`${prefix}/tournaments`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      return createTournament(req, reply, envId, () => canManageEnvironment(req, envId));
    });

    app.get(`${prefix}/games/:variant/tournaments`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      return { tournaments: withEvalRoles(envId, db.listTournaments(25, variant, envId)) };
    });

    app.get(`${prefix}/tournaments`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const q = req.query as { variant?: string };
      const variant = q.variant ? parseVariant(q.variant) : undefined;
      return { tournaments: withEvalRoles(envId, db.listTournaments(25, variant, envId)) };
    });

    app.get(`${prefix}/tournaments/:id`, async (req, reply) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const id = (req.params as { id: string }).id;
      if (req.seat && !seatSeesTournament(req.seat, id)) return denySeat(reply);
      const found = db.getTournament(id, envId);
      if (!found) return reply.code(404).send({ error: "Tournament not found." });
      const [t] = withEvalRoles(envId, [found]);
      // Pollers skip match data that grows with entries squared.
      if ((req.query as { matches?: string }).matches === "0") return { tournament: { ...t, matchIds: undefined } };
      const matches = db.listMatchesByTournament(t.id, envId);
      const keep = req.seat ? ownStrategies(req.seat) : null;
      return { tournament: t, matches: keep ? matches.map((m) => redactSummary(m, keep)) : matches };
    });

    // Leaderboard
    const handleLeaderboard = async (req: FastifyRequest, reply: FastifyReply, variant: GameVariant) => {
      const envId = getEnv(req, reply);
      if (!envId) return;
      const q = req.query as { promptVersion?: string; round?: string; games?: string };
      const allStrategies = db.listStrategies({ envId, gameVariant: variant });
      // A final evaluation's completed stages play every pair alike, so rated alone they keep the mean-score order.
      const experiment = db.getEvalExperimentByEnv(envId);
      const finalIds = experiment?.gameVariant === variant ? completedFinalTournaments(experiment) : [];
      const scopes: LeaderboardScope[] = finalIds.length && db.countMatches(variant, envId, finalIds) > 0 ? ["final", "all"] : ["all"];
      const scope: LeaderboardScope = q.games !== "all" && scopes.includes("final") ? "final" : "all";
      const ratedIds = scope === "final" ? finalIds : undefined;
      const { standings: fullStandings, matrix, totalMatches } = leaderboardRatings(envId, variant, allStrategies, ratedIds);
      const filterPv = q.promptVersion?.trim() || "";
      const filterRound = q.round?.trim() || "all";

      const replaced = new Map(allStrategies.flatMap((s) => (s.supersededBy ? [[s.id, s.supersededBy] as const] : [])));
      let standings = replaced.size
        ? fullStandings.map((r) => (replaced.has(r.strategyId) ? { ...r, supersededBy: replaced.get(r.strategyId) } : r))
        : fullStandings;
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
        envId,
        gameVariant: variant,
        standings,
        matrix,
        totalMatches,
        scope,
        scopes,
        minRankedGames: leaderboardMinGames(ratedIds),
        promptVersion: filterPv || null,
        round: filterRound,
        availablePromptVersions
      };
    };

    app.get(`${prefix}/games/:variant/leaderboard`, async (req, reply) => {
      const variant = (req.params as { variant: string }).variant;
      if (!isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
      return handleLeaderboard(req, reply, variant);
    });

    app.get(`${prefix}/leaderboard`, async (req, reply) => {
      const q = req.query as { variant?: string };
      return handleLeaderboard(req, reply, parseVariant(q.variant));
    });
  }

  // Canonical environment-first namespace + backward-compatible public aliases
  registerEnvScopedRoutes("/api/env/:envId");
  registerEnvScopedRoutes("/api", ENV_ID_PUBLIC);

  // Legacy root plain-text llms guides (always public env)
  app.get<{ Querystring: { mode?: string } }>("/llms.txt", async (req, reply) => {
    const kind: PromptKind = req.query.mode === "iterate" ? "iterate" : "initial";
    const active = db.getActivePrompt(kind, "classic", ENV_ID_PUBLIC);
    return reply
      .type("text/plain; charset=utf-8")
      .send(renderPromptContent(active.content, resolveBaseUrl(req), active.version, ENV_ID_PUBLIC));
  });

  app.get("/llms-iterate.txt", async (req, reply) => {
    const active = db.getActivePrompt("iterate", "classic", ENV_ID_PUBLIC);
    return reply
      .type("text/plain; charset=utf-8")
      .send(renderPromptContent(active.content, resolveBaseUrl(req), active.version, ENV_ID_PUBLIC));
  });

  app.get("/llms-tactical.txt", async (req, reply) => {
    const active = db.getActivePrompt("initial", "tactical-fog", ENV_ID_PUBLIC);
    return reply
      .type("text/plain; charset=utf-8")
      .send(renderPromptContent(active.content, resolveBaseUrl(req), active.version, ENV_ID_PUBLIC));
  });

  app.get("/llms-tactical-iterate.txt", async (req, reply) => {
    const active = db.getActivePrompt("iterate", "tactical-fog", ENV_ID_PUBLIC);
    return reply
      .type("text/plain; charset=utf-8")
      .send(renderPromptContent(active.content, resolveBaseUrl(req), active.version, ENV_ID_PUBLIC));
  });

  // ---- Automated Evaluation Experiments API (Web Trigger + Host Eval Runner) ----

  app.get("/api/eval/runner/status", async () => {
    return {
      ...runnerView("cloud"),
      consoleProtected: Boolean(evalConsoleToken),
      passcodeRequired: Boolean(evalTriggerPasscode) && !Boolean(evalConsoleToken)
    };
  });

  // Private 64-hex Capability Console endpoints (zero passcode needed — URL token IS auth)
  app.get<{ Params: { token: string } }>("/api/console/:token/status", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) {
      return reply.code(404).send({ error: "Not found." });
    }
    const cloud = runnerView("cloud", true);
    return {
      ...cloud,
      runners: { cloud, ...(localToken && { local: runnerView("local", true) }) },
      // The list shows status only; each experiment page loads its own results.
      experiments: db.listEvalExperiments(30).map(({ finalEvaluation, ...exp }) =>
        finalEvaluation ? { ...exp, finalEvaluation: { ...finalEvaluation, results: undefined } } : exp)
    };
  });

  app.post<{
    Params: { token: string };
    Body: {
      name?: string;
      gameVariant?: GameVariant;
      totalRounds?: number;
      feedbackGamesPerStrategy?: number;
      finalGamesPerStrategy?: number;
      swapSeats?: boolean;
      concurrency?: number;
      timeoutSec?: number;
      maxTotalCostUsd?: number;
      competitors?: EvalCompetitorInput[];
    };
  }>("/api/console/:token/experiments", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) {
      return reply.code(404).send({ error: "Not found." });
    }
    return createEvalExperimentHandler(req, reply);
  });

  app.post<{
    Params: { token: string; envId: string };
    Body: { sandboxCpus: number; expectedRevision: number };
  }>("/api/console/:token/env/:envId/cpu", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) return reply.code(404).send({ error: "Not found." });
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    const experiment = db.getEvalExperimentByEnv(envId);
    if (!experiment) return reply.code(404).send({ error: "No experiment found." });
    if (!SANDBOX_CPU_OPTIONS.includes(req.body?.sandboxCpus)) {
      return reply.code(400).send({ error: "Choose a supported CPU limit per sandbox." });
    }
    if (!["queued", "running", "paused", "awaiting_provider", "awaiting_budget"].includes(experiment.status) ||
        req.body.expectedRevision !== (experiment.cpuRevision ?? 0)) {
      return reply.code(409).send({ error: "Experiment or resource settings changed. Refresh before updating." });
    }
    db.setEvalCpuLimit(experiment, req.body.sandboxCpus);
    return { ok: true, experiment };
  });

  // Seeds an environment with copies of strategies from any environment, e.g. Auto Eval winners as protected benchmarks.
  app.post<{
    Params: { token: string; envId: string };
    Body: { items?: unknown; protect?: unknown };
  }>("/api/console/:token/env/:envId/strategies/import", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) return reply.code(404).send({ error: "Not found." });
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    const raw = req.body?.items;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50) {
      return reply.code(400).send({ error: "items must list 1 to 50 strategies to import." });
    }
    const optional = (value: unknown, max: number) => value === undefined || (typeof value === "string" && value.trim().length <= max);
    const items: Array<{ sourceStrategyId: string; name?: string; author?: string; description?: string }> = [];
    for (const item of raw as Array<Record<string, unknown>>) {
      if (!item || typeof item.sourceStrategyId !== "string" || !item.sourceStrategyId.trim() ||
          !optional(item.name, 48) || !optional(item.author, 64) || !optional(item.description, 2000)) {
        return reply.code(400).send({
          error: "Each item needs a sourceStrategyId and may set name (1-48), author (up to 64) and description (up to 2,000 characters)."
        });
      }
      items.push({
        sourceStrategyId: item.sourceStrategyId.trim(),
        name: item.name as string | undefined,
        author: item.author as string | undefined,
        description: item.description as string | undefined
      });
    }
    const res = db.importStrategies(envId, items, req.body.protect !== false);
    if ("error" in res) return reply.code(res.status).send({ error: res.error });
    return reply.code(res.items.some((i) => i.created) ? 201 : 200).send(res);
  });

  app.post<{
    Params: { token: string; envId: string };
  }>("/api/console/:token/env/:envId/pause", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) return reply.code(404).send({ error: "Not found." });
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    recoverStale(true);
    const experiment = db.getEvalExperimentByEnv(envId);
    if (!experiment) return reply.code(404).send({ error: "No experiment found." });
    if (experiment.status === "queued" || experiment.status === "running") {
      experiment.status = experiment.status === "queued" ? "paused" : "pausing";
      db.saveEvalExperiment(experiment);
    } else if (experiment.status === "evaluating") {
      return reply.code(409).send({ error: "The final evaluation spends no AI budget and has nothing to pause; cancel it to stop it." });
    } else if (experiment.status !== "paused" && experiment.status !== "pausing") {
      return reply.code(409).send({ error: "This experiment cannot be paused." });
    }
    return { ok: true, experiment };
  });

  app.post<{
    Params: { token: string; envId: string };
  }>("/api/console/:token/env/:envId/cancel", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) {
      return reply.code(404).send({ error: "Not found." });
    }
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    const experiment = db.getEvalExperimentByEnv(envId);
    if (!experiment) return reply.code(404).send({ error: "No experiment found." });
    if (["queued", "running", "pausing", "paused", "awaiting_budget", "awaiting_provider"].includes(experiment.status)) {
      db.cancelEvalExperiment(experiment);
    }
    return { ok: true, experiment: finalEval.cancel(experiment) };
  });

  app.post<{
    Params: { token: string; envId: string };
    Body: { concurrency?: number } & ({ additionalUsd: number; expectedBudgetUsd: number } | { expectedUpdatedAt: string });
  }>("/api/console/:token/env/:envId/resume", async (req, reply) => {
    if (!verifyConsoleToken(req.params.token)) {
      return reply.code(404).send({ error: "Not found." });
    }
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    const exp = db.getEvalExperimentByEnv(envId);
    if (!exp) return reply.code(404).send({ error: "No experiment found." });
    if (!req.body || typeof req.body !== "object") return reply.code(400).send({ error: "Missing resume parameters." });
    const { concurrency = exp.concurrency } = req.body;
    const maxConcurrency = Math.max(1, exp.competitors.length);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > maxConcurrency) {
      return reply.code(400).send({ error: `Choose between 1 and ${maxConcurrency} parallel sandboxes.` });
    }
    const live = experimentRunner(exp);
    if ((exp.executionTarget === "local" || exp.piCatalog) && !evalProvidersReady(exp.competitors, live, exp.updatedAt, exp.piCatalog)) {
      return reply.code(409).send({ error: "Reconnect the original Runner with a fresh catalog and matching profiles before resuming." });
    }
    if (exp.status === "paused" || exp.status === "awaiting_provider") {
      if (!("expectedUpdatedAt" in req.body) || req.body.expectedUpdatedAt !== exp.updatedAt || "additionalUsd" in req.body) {
        return reply.code(409).send({ error: "Pause changed. Refresh before resuming." });
      }
      if ((exp.status === "awaiting_provider" || exp.unavailableModels?.length || exp.unavailableProfiles?.length ||
           exp.unavailableSkills?.length) &&
          !evalProvidersReady(exp.competitors, live, exp.updatedAt)) {
        return reply.code(409).send({ error: "Wait for a fresh runner catalog with every original harness and model." });
      }
      const experiment = db.resumeEvalExperiment(exp, exp.maxTotalCostUsd, concurrency);
      if (!experiment) return reply.code(409).send({ error: "The experiment is no longer paused." });
      return { ok: true, experiment };
    }
    if (exp.status !== "awaiting_budget" || !("expectedBudgetUsd" in req.body) ||
        req.body.expectedBudgetUsd !== exp.maxTotalCostUsd) {
      return reply.code(409).send({ error: "Budget or experiment status changed. Refresh before resuming." });
    }
    const { nextThreshold, issue } = evalTopUp(exp.maxTotalCostUsd, exp.totalCostUsd, req.body.additionalUsd);
    if (issue) return reply.code(400).send({ error: issue });
    const experiment = db.resumeEvalExperiment(exp, nextThreshold, concurrency);
    if (!experiment) return reply.code(409).send({ error: "This experiment is no longer waiting for a budget." });
    return { ok: true, experiment };
  });

  app.post<{
    Body: {
      runnerId?: string;
      hostname?: string;
      models?: string[];
      modelClis?: Record<string, EvalCli[]>;
      piCatalog?: EvalPiCatalog;
      clis?: string[];
      skillClis?: unknown;
      busy?: boolean;
      activeEvalId?: string | null;
      claimGeneration?: number;
      catalogAt?: number;
      catalogAgeMs?: number;
      memory?: { totalGb?: unknown; availableGb?: unknown; reserveGb?: unknown };
    };
  }>("/api/eval/runner/heartbeat", async (req, reply) => {
    const runnerId = (req.body?.runnerId || "ailearn-eval-runner").trim();
    const target = authorizeRunner(req, reply, runnerId);
    if (!target) return;
    const sample = req.body?.catalogAt;
    let catalogAt = sample !== undefined && Number.isSafeInteger(sample) ? Math.min(sample, Date.now()) : undefined;
    if (target === "local" && sample !== undefined && catalogAt !== undefined) {
      // A heartbeat is not a new probe. Date comparisons must use the server's clock.
      const age = req.body.catalogAgeMs;
      if (lastLocalCatalog?.sample !== sample) {
        const observedAt = age !== undefined && Number.isSafeInteger(age) && age >= 0 ? Date.now() - age : catalogAt;
        lastLocalCatalog = { sample, observedAt };
      }
      catalogAt = lastLocalCatalog.observedAt;
    }
    const state: EvalRunnerHeartbeat = {
      runnerId,
      hostname: target === "local" ? "Local" : (req.body?.hostname || "ailearn").trim(),
      models: Array.isArray(req.body?.models) ? req.body.models : [],
      modelClis: req.body?.modelClis,
      piCatalog: reportedPiCatalog(req.body?.piCatalog),
      catalogAt,
      clis: Array.isArray(req.body?.clis) ? req.body.clis : ["claude", "codex", "copilot", "pi", "antigravity", "grok"],
      skillClis: reportedSkillClis(req.body?.skillClis),
      memory: runnerMemory(req.body?.memory),
      busy: Boolean(req.body?.busy),
      activeEvalId: req.body?.activeEvalId ?? null,
      lastSeenMs: Date.now()
    };
    if (state.busy && state.activeEvalId) {
      const exp = db.getEvalExperiment(state.activeEvalId);
      if (!exp || !assigned(exp, target)) {
        return { ok: true, activeExperiment: { id: state.activeEvalId, status: "failed", claimLost: true } };
      }
      const activeExperiment = db.heartbeatEvalExperiment(state.activeEvalId, runnerId, req.body.claimGeneration);
      if (!("claimLost" in activeExperiment)) runners[target] = state;
      return { ok: true, activeExperiment };
    }
    runners[target] = state;
    return { ok: true };
  });

  app.post<{ Body: { runnerId?: string } }>("/api/eval/runner/recover", async (req, reply) => {
    if (evalRunnerConfigIssue) return reply.code(409).send({ error: evalRunnerConfigIssue });
    if (!verifyWorkerAuth(req)) return reply.code(401).send({ error: "Unauthorized runner token." });
    const recovered = recoverStale();
    return { ok: true, recovered };
  });

  app.get<{ Params: { id: string } }>("/api/eval/runner/strategies/:id/code", async (req, reply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return;
    const strat = db.getStrategy(req.params.id);
    if (!strat) return reply.code(404).send({ error: "Strategy not found." });
    if (!canUseStrategy(req, target, strat)) return reply.code(403).send({ error: "Strategy outside active claim." });
    return { id: strat.id, code: strat.code };
  });

  // Eval skills that an experiment may mount for chosen competitors; their files go to Runners only.
  app.get<{ Querystring: { variant?: string } }>("/api/eval/skills", async (req, reply) => {
    const variant = req.query?.variant;
    if (variant !== undefined && !isGameVariant(variant)) return reply.code(404).send({ error: `Unknown game variant: ${variant}` });
    return { skills: [...readEvalSkills().values()].filter((s) => !variant || s.variant === variant).map(skillInfo) };
  });

  app.get<{ Params: { id: string } }>("/api/eval/runner/skills/:id", async (req, reply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return;
    const skill = EVAL_SKILL_ID_RE.test(req.params.id) ? readEvalSkills().get(req.params.id) : undefined;
    if (!skill) return reply.code(404).send({ error: "Eval skill not found." });
    return sendJsonCompressed(req, reply, skill);
  });

  app.post<{
    Body: { runnerId?: string; experimentId?: string; piCatalog?: EvalPiCatalog; skillClis?: unknown };
  }>("/api/eval/runner/claim", async (req, reply) => {
    const runnerId = (req.body?.runnerId || "ailearn-eval-runner").trim();
    const target = authorizeRunner(req, reply, runnerId);
    if (!target) return;
    const localExperiment = target === "local" ? req.body?.experimentId : undefined;
    if (target === "local" && (typeof localExperiment !== "string" || !/^eval-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(localExperiment))) {
      return reply.code(400).send({ error: "Local claims require one approved experiment ID." });
    }
    const experiment = db.claimNextQueuedEvalExperiment(
      runnerId, requestKey(req), localExperiment, reportedPiCatalog(req.body?.piCatalog), reportedSkillClis(req.body?.skillClis)
    );
    return { experiment };
  });

  type ClaimReport = { Params: { id: string }; Body: { experiment?: EvalExperimentRecord } };
  const claimReport = (req: FastifyRequest<ClaimReport>, reply: FastifyReply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return null;
    const existing = db.getEvalExperiment(req.params.id);
    if (!existing) return void reply.code(404).send({ error: "Experiment not found." });
    if (!assigned(existing, target)) return void reply.code(403).send({ error: "Experiment belongs to a different runner." });
    if (!req.body?.experiment) return void reply.code(400).send({ error: "Missing experiment payload." });
    return { target, existing, incoming: req.body.experiment };
  };
  const sameMatrix = (existing: EvalExperimentRecord, incoming: EvalExperimentRecord) =>
    JSON.stringify(existing.piCatalog) === JSON.stringify(incoming.piCatalog) &&
    JSON.stringify(existing.competitors) === JSON.stringify(incoming.competitors) &&
    existing.rounds.length === incoming.rounds?.length && existing.rounds.every((round, i) => {
      const tasks = incoming.rounds[i]?.tasks;
      return round.tasks.length === tasks?.length && round.tasks.every((seat, j) => {
        const t = tasks[j];
        return t?.competitorKey === seat.competitorKey && t.round === seat.round && t.cli === seat.cli &&
          t.model === seat.model && t.reasoningEffort === seat.reasoningEffort && t.harnessProfile === seat.harnessProfile &&
          JSON.stringify(t.skills) === JSON.stringify(seat.skills);
      });
    });
  const sameClaim = (existing: EvalExperimentRecord, incoming: EvalExperimentRecord) =>
    incoming.id === existing.id && incoming.envId === existing.envId &&
    incoming.executionTarget === existing.executionTarget && incoming.targetRunnerId === existing.targetRunnerId &&
    incoming.gameVariant === existing.gameVariant && incoming.runnerId === existing.runnerId &&
    incoming.claimGeneration === existing.claimGeneration && incoming.concurrency === existing.concurrency &&
    incoming.maxTotalCostUsd === existing.maxTotalCostUsd &&
    JSON.stringify(incoming.promptVersions) === JSON.stringify(existing.promptVersions) && sameMatrix(existing, incoming);

  app.post<ClaimReport>("/api/eval/runner/:id/state", async (req, reply) => {
    const report = claimReport(req, reply);
    if (!report) return;
    const { target, existing, incoming } = report;
    if (!RUNNER_STATUSES.has(incoming.status)) {
      return reply.code(409).send({ error: `A Runner cannot report the status ${JSON.stringify(incoming.status)}.` });
    }
    if (!sameClaim(existing, incoming)) {
      return reply.code(409).send({ error: "Experiment does not match the current claim." });
    }
    if (existing.status === "cancelled" || existing.status === "failed") {
      db.reconcileEvalCost(existing, incoming);
    } else if ((existing.status === "running" || existing.status === "pausing") &&
               incoming.totalCostUsd >= existing.totalCostUsd && incoming.currentRound >= existing.currentRound) {
      // A Local host may stop its own work. It still needs a Console resume and another explicit approval.
      const localStop = target === "local" && incoming.status === "paused";
      if (!localStop && (incoming.status === "pausing" || incoming.status === "paused") && existing.status !== "pausing") {
        return reply.code(409).send({ error: "Only a Console operator can request a pause." });
      }
      if (incoming.status === "paused" && incoming.rounds.some(r => r.tasks.some(t => t.status === "coding"))) {
        return reply.code(409).send({ error: "A pause requires a settled checkpoint." });
      }
      // A progress snapshot in flight must not undo the operator's pause request.
      if (existing.status === "pausing" && incoming.status === "running") incoming.status = "pausing";
      if (incoming.cpuRevision !== existing.cpuRevision) incoming.cpuStatus = existing.cpuStatus;
      incoming.cpuRevision = existing.cpuRevision;
      incoming.sandboxCpus = existing.sandboxCpus;
      incoming.sandboxMemoryGb = existing.sandboxMemoryGb;
      // Only the server sizes and records the official evaluation.
      Object.assign(incoming, serverOwnedEvalFields(existing));
      // The Runner is done after the last round; the server finishes the official evaluation without it.
      if (incoming.status === "completed") return { ok: true, experiment: finalEval.finalize(incoming) };
      db.saveEvalExperiment(incoming);
      // A round whose submissions are final adds its pairs; a failed experiment stops them.
      return { ok: true, experiment: finalEval.refresh(incoming) };
    }
    return { ok: true, experiment: existing };
  });

  // SIGTERM or SIGINT on the Runner: a settled checkpoint goes back to the queue, or parks, without using a resume.
  app.post<ClaimReport>("/api/eval/runner/:id/release", async (req, reply) => {
    const report = claimReport(req, reply);
    if (!report) return;
    const { existing, incoming } = report;
    // A replayed release finds its own claim already back in the queue.
    if (existing.status === "queued" && existing.runnerId === null && existing.claimGeneration === incoming.claimGeneration) {
      return { ok: true, experiment: existing };
    }
    if (!sameClaim(existing, incoming)) {
      return reply.code(409).send({ error: "Experiment does not match the current claim." });
    }
    if (existing.status === "cancelled" || existing.status === "failed") db.reconcileEvalCost(existing, incoming);
    if (existing.status !== "running" && existing.status !== "pausing") return { ok: true, experiment: existing };
    if (incoming.rounds.some(r => r.tasks.some(t => t.status === "coding")) ||
        incoming.totalCostUsd < existing.totalCostUsd || incoming.currentRound < existing.currentRound) {
      return reply.code(409).send({ error: "A release requires a settled checkpoint." });
    }
    return { ok: true, experiment: db.releaseEvalExperiment(existing, incoming) };
  });

  // Bills of ended experiments whose Runner went silent: only that Runner's host journals know their spend.
  app.get("/api/eval/runner/bills", async (req, reply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return;
    return { bills: db.listUnsettledEvalBills(target, localId) };
  });

  app.post<{
    Params: { id: string; billId: string };
    Body: { round?: number; competitorKey?: string; usd?: number; incomplete?: boolean; unmeteredRequests?: number; totalRequests?: number };
  }>("/api/eval/runner/:id/bills/:billId", async (req, reply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return;
    const exp = db.getEvalExperiment(req.params.id);
    if (!exp) return reply.code(404).send({ error: "Experiment not found." });
    if (!assigned(exp, target)) return reply.code(403).send({ error: "Experiment belongs to a different runner." });
    const { round, competitorKey, usd, incomplete, unmeteredRequests, totalRequests } = req.body ?? {};
    if (!Number.isSafeInteger(round) || typeof competitorKey !== "string" || typeof usd !== "number") {
      return reply.code(400).send({ error: "Missing bill settlement." });
    }
    const settled = db.settleEvalBill(exp.id, {
      round: round!, competitorKey, id: req.params.billId, usd, incomplete: incomplete === true, unmeteredRequests, totalRequests
    });
    return { ok: true, settled: Boolean(settled) };
  });

  app.post<{
    Params: { id: string };
    Body: { runnerId?: string; claimGeneration?: number; strategyIds?: string[] };
  }>("/api/eval/runner/:id/tournaments", async (req, reply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return;
    const exp = db.getEvalExperiment(req.params.id);
    if (!exp) return reply.code(404).send({ error: "Experiment not found." });
    if (!assigned(exp, target)) return reply.code(403).send({ error: "Experiment belongs to a different runner." });
    if ((exp.status !== "running" && exp.status !== "pausing") || !req.body?.runnerId || exp.runnerId !== req.body.runnerId ||
        (exp.claimGeneration ?? 0) !== (req.body.claimGeneration ?? 0)) {
      return reply.code(409).send({ error: "Experiment is not claimed by this runner." });
    }
    const own = new Set(exp.rounds.flatMap((r) => r.tasks.map((t) => t.strategyId)).filter(Boolean));
    const ids = Array.isArray(req.body.strategyIds) ? req.body.strategyIds : [];
    if (ids.some((id) => !own.has(id))) {
      return reply.code(403).send({ error: "Only this experiment's recorded submissions can enter its tournament." });
    }
    return createTournament(req, reply, exp.envId, () => true, exp.status === "pausing" ? exp : undefined, exp.feedbackGamesPerStrategy);
  });

  app.post<{
    Params: { id: string };
    Body: { telemetry?: StrategyTelemetry };
  }>("/api/eval/runner/strategies/:id/telemetry", async (req, reply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return;
    if (!req.body?.telemetry) return reply.code(400).send({ error: "Missing telemetry payload." });
    const strategy = db.getStrategy(req.params.id);
    if (!strategy) return reply.code(404).send({ error: "Strategy not found." });
    if (!canUseStrategy(req, target, strategy)) return reply.code(403).send({ error: "Strategy outside active claim." });
    const updated = db.updateStrategyTelemetry(req.params.id, req.body.telemetry);
    if (!updated) return reply.code(404).send({ error: "Strategy not found." });
    return { ok: true };
  });

  registerSeatRoutes(app, { db, authorizeRunner, assigned, registerStrategy });

  const createEvalExperimentHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as {
      executionTarget?: EvalTarget;
      name?: string;
      gameVariant?: GameVariant;
      totalRounds?: number;
      feedbackGamesPerStrategy?: number;
      finalGamesPerStrategy?: number;
      swapSeats?: boolean;
      concurrency?: number;
      sandboxCpus?: number;
      sandboxMemoryGb?: number;
      timeoutSec?: number;
      maxTotalCostUsd?: number;
      competitors?: EvalCompetitorInput[];
    };
    // Refuse before queueing: the Runner could not create the tournament after paid work.
    if (evalRunnerConfigIssue) return reply.code(409).send({ error: evalRunnerConfigIssue });
    const gameVariant = parseVariant(body.gameVariant);
    const totalRounds = Math.min(5, Math.max(1, Math.floor(Number(body.totalRounds) || 2)));
    const feedbackGamesPerStrategy = body.feedbackGamesPerStrategy ?? DEFAULT_FEEDBACK_GAMES_PER_STRATEGY;
    if (!Number.isInteger(feedbackGamesPerStrategy) || feedbackGamesPerStrategy < MIN_FEEDBACK_GAMES_PER_STRATEGY ||
        feedbackGamesPerStrategy > MAX_FEEDBACK_GAMES_PER_STRATEGY) {
      return reply.code(400).send({
        error: `Feedback games per strategy must be a whole number from ${MIN_FEEDBACK_GAMES_PER_STRATEGY} to ${MAX_FEEDBACK_GAMES_PER_STRATEGY}.`
      });
    }
    const swapSeats = body.swapSeats !== false;
    const requestedConcurrency = Math.max(1, Math.floor(Number(body.concurrency) || 2));
    const sandboxCpus = body.sandboxCpus === undefined ? DEFAULT_SANDBOX_CPUS : body.sandboxCpus;
    if (!SANDBOX_CPU_OPTIONS.includes(sandboxCpus)) {
      return reply.code(400).send({ error: "Choose a supported CPU limit per sandbox." });
    }
    const sandboxMemoryGb = body.sandboxMemoryGb ?? DEFAULT_SANDBOX_MEMORY_GB;
    if (!SANDBOX_MEMORY_GB_OPTIONS.includes(sandboxMemoryGb)) {
      return reply.code(400).send({ error: "Choose a supported memory limit per sandbox." });
    }
    const rawTimeout = body.timeoutSec === undefined ? 0 : Number(body.timeoutSec);
    const timeoutSec =
      !Number.isFinite(rawTimeout) || rawTimeout <= 0
        ? 0
        : Math.min(MAX_EVAL_TIME_LIMIT_SEC, Math.max(MIN_EVAL_TIME_LIMIT_SEC, Math.floor(rawTimeout)));
    const maxTotalCostUsd = body.maxTotalCostUsd === undefined ? 20 : body.maxTotalCostUsd;
    if (!Number.isFinite(maxTotalCostUsd) || maxTotalCostUsd < 1 || maxTotalCostUsd > MAX_EVAL_BUDGET_USD) {
      return reply.code(400).send({ error: `Cost cap must be between $1 and $${MAX_EVAL_BUDGET_USD}.` });
    }
    const finalGamesPerStrategy = body.finalGamesPerStrategy ?? DEFAULT_FINAL_GAMES_PER_STRATEGY;
    if (!Number.isInteger(finalGamesPerStrategy) || finalGamesPerStrategy < MIN_FINAL_GAMES_PER_STRATEGY ||
        finalGamesPerStrategy > MAX_FINAL_GAMES_PER_STRATEGY) {
      return reply.code(400).send({
        error: `Final games per strategy must be a whole number from ${MIN_FINAL_GAMES_PER_STRATEGY} to ${MAX_FINAL_GAMES_PER_STRATEGY}.`
      });
    }

    const validClis = new Set<EvalCli>(EVAL_CLIS);
    const rawCompetitors = Array.isArray(body.competitors) ? body.competitors : [];
    const limit = maxEvalCompetitors(totalRounds);
    if (rawCompetitors.length > limit) {
      return reply.code(400).send({
        error: `At most ${limit} competitors are allowed.` +
          (totalRounds > 1 ? " Rounds 2+ also seat every strategy from the previous round." : "")
      });
    }
    const target = body.executionTarget ?? "cloud";
    if (target !== "cloud" && target !== "local") return reply.code(400).send({ error: "Unknown execution target." });
    const liveRunner = liveRunnerFor(target);
    if (target === "local") {
      if (!verifyConsoleToken((req.params as { token?: string }).token)) {
        return reply.code(403).send({ error: "Local experiments require the private Console." });
      }
      if (!localToken || !liveRunner?.modelClis) {
        return reply.code(409).send({ error: "Local Runner is offline or has no catalog." });
      }
    }
    const competitors: EvalCompetitorSpec[] = [];
    const seenKeys = new Set<string>();

    for (const c of rawCompetitors) {
      if (!c || !validClis.has(c.cli) || typeof c.model !== "string" || !c.model.trim() || c.model.trim().length > 64) {
        return reply.code(400).send({ error: "Each competitor needs a valid harness and a 1-64 character model ID." });
      }
      const model = c.model.trim();
      if ((target === "local" && !liveRunner?.models.includes(model)) ||
          !isEvalModelCompatible(c.cli, model, liveRunner?.modelClis) ||
          (liveRunner && !liveRunner.clis.includes(c.cli))) {
        return reply.code(400).send({ error: `Unavailable harness/model combination: ${c.cli} / ${model}.` });
      }
      if (c.harnessProfile !== undefined &&
          (!liveRunner?.modelClis || !liveRunner.models.includes(model) ||
           !allowedPiProfiles(c.cli, model, liveRunner.piCatalog).includes(c.harnessProfile))) {
        return reply.code(400).send({ error: "Unsupported Pi profile for this runner, harness or model." });
      }
      const skillIds: unknown = c.skills ?? [];
      if (!Array.isArray(skillIds) || skillIds.length > MAX_EVAL_SKILLS || skillIds.some((id) => typeof id !== "string") ||
          new Set(skillIds).size !== skillIds.length) {
        return reply.code(400).send({ error: `Each competitor may have up to ${MAX_EVAL_SKILLS} different skill IDs.` });
      }
      const skills: EvalSkillPin[] = [];
      for (const id of [...(skillIds as string[])].sort()) {
        const skill = readEvalSkills().get(id);
        if (!skill || skill.variant !== gameVariant) {
          return reply.code(400).send({ error: `Unknown ${gameVariant} eval skill: ${JSON.stringify(id)}.` });
        }
        skills.push({ id: skill.id, hash: skill.hash });
      }
      const runnerName = target === "local" ? "Local Runner" : "Cloud Runner";
      if (skills.length && !liveRunner) {
        return reply.code(409).send({ error: `The ${runnerName} is offline; start it to check which harnesses can mount skills.` });
      }
      if (skills.length && !liveRunner?.skillClis?.includes(c.cli)) {
        return reply.code(400).send({ error: `The ${runnerName} cannot mount skills for ${c.cli}.` });
      }
      const effort = (c.reasoningEffort || "high").trim();
      const baseKey = (c.key || `${c.cli}-${model}-${effort}`).replace(/[^a-zA-Z0-9._-]/g, "_");
      if (!EVAL_COMPETITOR_KEY_RE.test(baseKey) || baseKey.length > 180) {
        return reply.code(400).send({ error: "Each competitor key must start with a letter or digit and be at most 180 characters." });
      }
      let key = baseKey;
      let n = 2;
      while (seenKeys.has(key)) key = `${baseKey}_${n++}`;
      seenKeys.add(key);
      competitors.push({
        key,
        cli: c.cli,
        harnessProfile: c.harnessProfile,
        ...(skills.length > 0 && { skills }),
        model,
        reasoningEffort: effort,
        label: c.label?.trim() || `${c.cli} / ${model}${skills.map((s) => ` +${s.id}`).join("")}`
      });
    }

    if (competitors.length < 2) {
      return reply.code(400).send({ error: "Select at least 2 valid Harness × Model competitors." });
    }
    // Planned for every competitor in every round; a round with failed tasks only shrinks it.
    const seedsPerPair = finalSeedsPerPair(finalGamesPerStrategy, competitors.length * totalRounds);
    const finalSizeIssue = finalEvalSizeIssue(evalFinalMatches(competitors.length, totalRounds, seedsPerPair));
    if (finalSizeIssue) return reply.code(400).send({ error: finalSizeIssue });
    // Up to one sandbox per competitor: the memory gate and the CPU limit protect the host.
    const concurrency = Math.min(requestedConcurrency, competitors.length);

    const experiment = db.createEvalExperiment({
      targetRunnerId: target === "local" ? localId : undefined,
      name: (body.name || "").trim() || `${gameVariant === "tactical-fog" ? "Tactical Fog" : "Classic"} Auto Eval`,
      gameVariant,
      totalRounds,
      feedbackGamesPerStrategy,
      finalGamesPerStrategy,
      finalSeedsPerPair: seedsPerPair,
      swapSeats,
      concurrency,
      sandboxCpus,
      sandboxMemoryGb,
      timeoutSec,
      maxTotalCostUsd,
      piCatalog: competitors.some(c => c.harnessProfile) ? liveRunner?.piCatalog : undefined,
      competitors
    });

    const baseUrl = resolveBaseUrl(req);
    return reply.code(201).send({
      experiment,
      urls: {
        evalDashboard: `${baseUrl}/env/${experiment.envId}/eval?variant=${experiment.gameVariant}`,
        arena: `${baseUrl}/env/${experiment.envId}/games/${experiment.gameVariant}/arena`,
        leaderboard: `${baseUrl}/env/${experiment.envId}/games/${experiment.gameVariant}/leaderboard`
      }
    });
  };

  // Web UI / CLI Trigger: Create a new 64-hex isolated environment + queue automated multi-round experiment
  app.post("/api/eval/experiments", async (req, reply) => {
    if (evalTriggerConfigIssue) return reply.code(409).send({ error: evalTriggerConfigIssue });
    if (!verifyEvalTriggerAuth(req)) {
      return reply.code(401).send({ error: "Unauthorized — use your private 64-hex console URL or valid auth token." });
    }
    return createEvalExperimentHandler(req, reply);
  });

  // View experiment by 64-hex capability envId (no passcode required — 64-hex IS the capability token)
  app.get<{ Params: { envId: string } }>("/api/env/:envId/eval", async (req, reply) => {
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    const found = db.getEvalExperimentByEnv(envId);
    if (!found) return reply.code(404).send({ error: "No automated experiment in this environment." });
    const experiment = finalEval.refresh(found);
    const latest = db.listTournaments(20, experiment.gameVariant, envId);
    // Every stage's progress, however many tournaments came after it.
    const stageIds = finalStages(experiment).map((s) => s.tournamentId).filter((id) => !latest.some((t) => t.id === id));
    const tournaments = withEvalRoles(envId, [...latest, ...db.listTournamentsById(stageIds, envId)]);
    const view = strategyViewer(req, envId);
    const strategies = db.listStrategies({ envId, gameVariant: experiment.gameVariant }).map((s) => view(s, false));
    const runner = experimentRunner(experiment);
    const runnerStatus = {
      online: Boolean(runner),
      busy: Boolean(runner?.busy),
      providersReady: evalProvidersReady(experiment.competitors, runner,
        ["paused", "awaiting_budget", "awaiting_provider"].includes(experiment.status) ? experiment.updatedAt : undefined,
        experiment.piCatalog)
    };
    const canManage = verifyConsoleToken(String(req.headers["x-eval-console-token"] || ""));
    return { experiment, tournaments, strategies, runnerStatus, canManage };
  });

  // Like a 48-entry tournament, it needs Console or trigger authority; Runner seats never reach it.
  app.post<{ Params: { envId: string } }>("/api/env/:envId/eval/final-evaluation", async (req, reply) => {
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    if (!canManageEnvironment(req, envId)) return reply.code(403).send({ error: "Use the private Console." });
    const experiment = db.getEvalExperimentByEnv(envId);
    if (!experiment) return reply.code(404).send({ error: "No automated experiment in this environment." });
    const fe = experiment.finalEvaluation;
    if (experiment.status !== "completed" || (fe && fe.status !== "failed" && fe.status !== "cancelled")) {
      return reply.code(409).send({
        error: fe?.status === "completed"
          ? "This experiment already has its official final evaluation."
          : experiment.status === "evaluating"
            ? "The final evaluation is already running."
            : "Only a completed experiment without a final evaluation can start one.",
        experiment
      });
    }
    const issue = finalEvaluationIssue(db, experiment);
    if (issue) return reply.code(400).send({ error: issue });
    return reply.code(202).send({ ok: true, experiment: finalEval.start(experiment, "manual") });
  });

  // Scores a completed evaluation again from its games, e.g. after a release adds results; replays nothing.
  app.post<{ Params: { envId: string } }>("/api/env/:envId/eval/final-evaluation/rescore", async (req, reply) => {
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    if (!canManageEnvironment(req, envId)) return reply.code(403).send({ error: "Use the private Console." });
    const experiment = db.getEvalExperimentByEnv(envId);
    if (!experiment) return reply.code(404).send({ error: "No automated experiment in this environment." });
    const out = await finalEval.rescore(experiment);
    return "error" in out ? reply.code(out.status).send({ error: out.error }) : { ok: true, experiment: out.experiment };
  });

  app.post<{ Params: { envId: string } }>("/api/env/:envId/eval/cancel", async (req, reply) => {
    if (!verifyEvalTriggerAuth(req)) {
      return reply.code(401).send({ error: "Invalid or missing eval trigger passcode." });
    }
    const envId = resolveEnvOr404(req.params.envId, reply);
    if (!envId) return;
    if (!canManageEnvironment(req, envId)) return reply.code(403).send({ error: "Use the private Console." });
    const experiment = db.getEvalExperimentByEnv(envId);
    if (!experiment) return reply.code(404).send({ error: "No experiment found." });
    if (["queued", "running", "pausing", "paused", "awaiting_budget", "awaiting_provider"].includes(experiment.status)) {
      db.cancelEvalExperiment(experiment);
    }
    return { ok: true, experiment: finalEval.cancel(experiment) };
  });

  // ---- Remote Compute Worker API ----

  // Tournament ids span private environments, so per-worker details need worker or console credentials.
  app.get("/api/compute/status", async (req) => {
    const details = verifyWorkerAuth(req) || verifyConsoleToken(String(req.headers["x-eval-console-token"] || ""));
    return { ...coordinator.getComputeStatus(details), sparring: sparring.status() };
  });

  // Every tournament worker route checks credentials and the id alike; the server's own id is reserved.
  const tournamentWorker = (
    req: FastifyRequest<{ Body: { workerId?: unknown } }>,
    reply: FastifyReply,
    fallback?: string
  ): string | null => {
    if (!verifyWorkerAuth(req)) {
      void reply.code(401).send({ error: "Unauthorized worker token." });
      return null;
    }
    if (evalRunnerConfigIssue) {
      void reply.code(409).send({ error: evalRunnerConfigIssue });
      return null;
    }
    const raw = req.body?.workerId;
    const workerId = (typeof raw === "string" ? raw.trim() : "") || fallback || "";
    if (!/^[\w.-]{1,64}$/.test(workerId) || workerId === LOCAL_WORKER_ID) {
      void reply.code(400).send({ error: `workerId must be 1-64 letters, digits, '.', '_' or '-', other than ${LOCAL_WORKER_ID}.` });
      return null;
    }
    return workerId;
  };
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined);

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
      protocol?: number;
      session?: string;
      platform?: string;
      cpuScale?: number;
      cpuCalibration?: unknown;
      slots?: number;
      threadBudget?: unknown;
      background?: unknown;
    };
  }>("/api/compute/heartbeat", async (req, reply) => {
    // Pre-chunk workers always send an id; the default only keeps their old fallback valid.
    const workerId = tournamentWorker(req, reply, "feng-learn");
    if (!workerId) return reply;
    const body = req.body ?? {};
    const worker = coordinator.recordHeartbeat({
      workerId,
      hostname: typeof body.hostname === "string" ? body.hostname : workerId,
      cores: Number(body.cores || 2),
      memoryMb: Number(body.memoryMb || 4096),
      freeMemMb: body.freeMemMb !== undefined ? Number(body.freeMemMb) : undefined,
      loadAvg1m: body.loadAvg1m !== undefined ? Number(body.loadAvg1m) : undefined,
      busy: Boolean(body.busy),
      activeJobId: body.activeJobId ?? null,
      protocol: body.protocol,
      session: body.session,
      platform: body.platform,
      cpuScale: body.cpuScale,
      cpuCalibration: body.cpuCalibration,
      slots: body.slots,
      threadBudget: body.threadBudget,
      background: body.background
    });
    return { ok: true, worker };
  });

  // Chunk leases (protocol 2): a worker leases part of a tournament plan, reports each match and hands back the rest.
  app.post<{
    Body: {
      workerId?: unknown;
      session?: unknown;
      slots?: unknown;
      platform?: unknown;
      cpuScale?: unknown;
      background?: unknown;
      cachedTournamentIds?: unknown;
      heldLeaseIds?: unknown;
    };
  }>("/api/compute/v2/lease", async (req, reply) => {
    const workerId = tournamentWorker(req, reply);
    if (!workerId) return reply;
    const { session, slots, platform, cpuScale, background } = req.body;
    const res = coordinator.leaseChunk({
      workerId,
      session,
      slots,
      platform,
      cpuScale,
      background,
      cachedTournamentIds: strings(req.body.cachedTournamentIds)?.slice(0, 16),
      heldLeaseIds: strings(req.body.heldLeaseIds)
    });
    if ("refused" in res) return reply.code(403).send({ error: res.refused });
    return res;
  });

  app.post<{
    Params: { id: string };
    Body: {
      workerId?: unknown;
      leaseId?: unknown;
      planIndex?: unknown;
      mode?: unknown;
      replay?: MatchReplay;
      durationMs?: unknown;
      highlights?: unknown;
    };
  }>("/api/compute/v2/jobs/:id/match", async (req, reply) => {
    const workerId = tournamentWorker(req, reply);
    if (!workerId) return reply;
    const { leaseId, planIndex, mode, replay } = req.body;
    if (typeof leaseId !== "string" || typeof planIndex !== "number" || typeof mode !== "string" ||
        !replay || typeof replay !== "object") {
      return reply.code(400).send({ error: "Fields leaseId, planIndex, mode and replay are required." });
    }
    const res = coordinator.recordRemoteMatch(req.params.id, {
      workerId,
      leaseId,
      planIndex,
      mode,
      replay,
      durationMs: Number(req.body.durationMs) || 0,
      highlights: sanitizeHighlights(req.body.highlights, replay.variant)
    });
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    const { ok: _ok, ...ack } = res;
    return ack;
  });

  app.post<{
    Params: { id: string };
    Body: { workerId?: unknown; leaseId?: unknown; error?: unknown; stopping?: unknown };
  }>("/api/compute/v2/jobs/:id/release", async (req, reply) => {
    const workerId = tournamentWorker(req, reply);
    if (!workerId) return reply;
    if (typeof req.body.leaseId !== "string") return reply.code(400).send({ error: "leaseId is required." });
    const released = coordinator.releaseLease(req.params.id, {
      workerId,
      leaseId: req.body.leaseId,
      error: typeof req.body.error === "string" && req.body.error ? req.body.error.slice(0, 500) : undefined,
      stopping: req.body.stopping === true
    });
    return { ok: true, ...released };
  });

  // Whole-tournament claims (protocol 1): pre-chunk workers are served one chunk per claim.

  app.post<{ Body: { workerId?: string } }>("/api/compute/claim", async (req, reply) => {
    const workerId = tournamentWorker(req, reply, "feng-learn");
    if (!workerId) return reply;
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
      highlights?: unknown;
    };
  }>("/api/compute/jobs/:id/match", async (req, reply) => {
    const workerId = tournamentWorker(req, reply, "feng-learn");
    if (!workerId) return reply;
    if (typeof req.body?.planIndex !== "number" || !req.body.replay || typeof req.body.replay !== "object") {
      return reply.code(400).send({ error: "Fields planIndex and replay are required." });
    }
    const res = coordinator.recordRemoteMatch(req.params.id, {
      workerId,
      planIndex: req.body.planIndex,
      mode: req.body.mode || "1v1",
      replay: req.body.replay,
      durationMs: Number(req.body.durationMs || 0),
      highlights: sanitizeHighlights(req.body.highlights, req.body.replay.variant)
    });
    // A pre-chunk worker ends its job on any refusal, as it always has.
    if (!res.ok) return reply.code(404).send({ error: res.error });
    return res;
  });

  app.post<{
    Params: { id: string };
    Body: { workerId?: string; errorMessage?: string };
  }>("/api/compute/jobs/:id/complete", async (req, reply) => {
    const workerId = tournamentWorker(req, reply);
    if (!workerId) return reply;
    const tournament = coordinator.completeRemoteJob(req.params.id, req.body?.errorMessage, workerId);
    if (!tournament) return reply.code(404).send({ error: "Tournament not found." });
    return { ok: true, tournament };
  });

  // Sparring offload: a worker long-polls for a request, pings while it runs, then posts the outcome.
  const sparringWorkerId = (req: FastifyRequest<{ Body: { workerId?: string } }>, reply: FastifyReply): string | null => {
    // Jobs carry unsubmitted code, so an open server never hands them out.
    if (!workerToken) {
      void reply.code(404).send({ error: "Sparring offload requires COMPUTE_WORKER_TOKEN." });
      return null;
    }
    if (!verifyWorkerAuth(req)) {
      void reply.code(401).send({ error: "Unauthorized worker token." });
      return null;
    }
    if (evalRunnerConfigIssue) {
      void reply.code(409).send({ error: evalRunnerConfigIssue });
      return null;
    }
    const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
    if (!workerId) void reply.code(400).send({ error: "workerId is required." });
    return workerId || null;
  };

  app.post<{ Body: { workerId?: string } }>("/api/compute/sparring/claim", async (req, reply) => {
    const workerId = sparringWorkerId(req, reply);
    if (!workerId) return reply;
    const gone = new AbortController();
    reply.raw.once("close", () => gone.abort());
    return { job: await sparringRelay.claim(workerId, gone.signal) };
  });

  app.post<{ Params: { id: string }; Body: { workerId?: string } }>("/api/compute/sparring/:id/ping", async (req, reply) => {
    const workerId = sparringWorkerId(req, reply);
    if (!workerId) return reply;
    const res = sparringRelay.ping(req.params.id, workerId);
    if (!res) return reply.code(404).send({ error: "Sparring job not active." });
    return res;
  });

  app.post<{
    Params: { id: string };
    Body: { workerId?: string; outcome?: unknown; error?: string; elapsedMs?: unknown };
  }>("/api/compute/sparring/:id/result", async (req, reply) => {
    const workerId = sparringWorkerId(req, reply);
    if (!workerId) return reply;
    const error = typeof req.body?.error === "string" ? req.body.error : undefined;
    if (!sparringRelay.complete(req.params.id, workerId, req.body?.outcome, error, req.body?.elapsedMs)) {
      return reply.code(404).send({ error: "Sparring job not active." });
    }
    return { ok: true };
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

  // Release parked claims before close waits for in-flight requests.
  app.addHook("preClose", async () => {
    sparring.close();
    sparringRelay.close();
  });

  app.addHook("onClose", async () => {
    clearInterval(evalRecovery);
    clearInterval(liveness);
    finalEval.close();
    db.onHighlightsMissing = null;
    await highlightBackfill.stop();
    coordinator.close();
    await shutdownSharedMatchPool();
    db.close();
  });

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Strategies read Date; one time zone on every host keeps it from telling them where they run.
  process.env.TZ = "UTC";
  // Measured before the server takes any work; every match it runs uses this value.
  const cal = cpuCalibration();
  console.log(`CPU calibration: scale ${cal.scale} (${cal.source}${cal.spreadPct !== undefined ? `, ${cal.trials} trials, spread ${cal.spreadPct}%` : ""})`);
  const app = await createServer();
  await app.listen({ port: PORT, host: "0.0.0.0" });
  console.log(`Tank Arena server listening on http://0.0.0.0:${PORT}`);
}
