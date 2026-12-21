import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { EvalExperimentRecord, EvalSeat, EvalTarget, PromptRecord } from "../shared/types.js";
import type { ArenaDatabase } from "./db.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The Auto Eval seat this request authenticated as, if any. */
    seat: EvalSeat | null;
  }
}

const SEAT_KEY_RE = /^seat_[A-Za-z0-9_-]{43}$/;
// Defence in depth only: the Runner revokes a key when its attempt ends.
const SEAT_GRACE_MS = 10 * 60_000;
const UNTIMED_SEAT_TTL_MS = 24 * 3600_000;

const hashSeatKey = (key: string) => crypto.createHash("sha256").update(key).digest("hex");

// Default deny: a seat key reaches only these routes of its own environment, so list new agent routes here.
// Handlers narrow strategy, analysis, tournament and match reads to the seat's parent and earlier rounds.
const SEAT_ROUTES = new Set([
  "GET /api/env/:envId/games/:variant/llms.txt",
  "GET /api/env/:envId/games/:variant/llms-iterate.txt",
  "GET /api/env/:envId/games/:variant/spec",
  "GET /api/env/:envId/spec",
  "GET /api/env/:envId/games/:variant/reference",
  "GET /api/env/:envId/games/:variant/prompts",
  "GET /api/env/:envId/prompts",
  "GET /api/env/:envId/prompts/latest",
  "GET /api/env/:envId/prompts/:version",
  "POST /api/env/:envId/strategies/validate",
  "POST /api/env/:envId/strategies/sparring",
  "POST /api/env/:envId/strategies/sparring/jobs",
  "GET /api/env/:envId/strategies/sparring/jobs/:id",
  "DELETE /api/env/:envId/strategies/sparring/jobs/:id",
  "POST /api/env/:envId/strategies",
  "GET /api/env/:envId/strategies/:id",
  "GET /api/env/:envId/strategies/:id/analysis",
  "GET /api/env/:envId/tournaments/:id",
  "GET /api/env/:envId/matches/:id"
]);

export const seatPrincipal = (seatId: string) => `seat:${seatId}`;

/** Who a request acts for: its seat, otherwise the environment in its path. */
export function requestPrincipal(req: FastifyRequest): string {
  if (req.seat) return seatPrincipal(req.seat.id);
  const envId = (req.params as { envId?: unknown } | undefined)?.envId;
  return `env:${typeof envId === "string" ? envId.toLowerCase() : "public"}`;
}

/** Only tournaments from earlier rounds of the seat's own experiment. */
export const seatSeesTournament = (seat: EvalSeat, tournamentId: string | null | undefined) =>
  Boolean(tournamentId) && seat.stamp.priorTournamentIds.includes(tournamentId!);

export const denySeat = (reply: FastifyReply) => reply.code(403).send({ error: "Outside this seat's scope." });

/** The request's own key is still usable; it may have been revoked or replaced since the request began. */
export const seatKeyStillValid = (req: FastifyRequest, db: ArenaDatabase) =>
  db.getActiveEvalSeat(hashSeatKey(req.headers.authorization?.slice("Bearer ".length) ?? ""))?.id === req.seat?.id;

/** Why a seat key no longer works; a key past its deadline says so, since its agent's submissions are closed. */
export function seatKeyRefusal(req: FastifyRequest, db: ArenaDatabase): string {
  const key = req.headers.authorization?.slice("Bearer ".length) ?? "";
  const seat = SEAT_KEY_RE.test(key) ? db.getEvalSeatByKey(hashSeatKey(key)) : null;
  const expired = seat && Date.parse(seat.expiresAt) <= Date.now() && !(seat.revokedAt && seat.revokedAt < seat.expiresAt);
  return expired
    ? `The round's deadline (${seat.expiresAt}) has passed: this seat key no longer works and submissions are closed.`
    : "Invalid, expired or revoked seat key.";
}

/** A prompt's usage count rises as rivals submit, so a seat never sees it. */
export const seatSafePrompt = (req: FastifyRequest, prompt: PromptRecord) =>
  req.seat ? { ...prompt, strategyCount: undefined } : prompt;

export function registerSeatAuth(app: FastifyInstance, db: ArenaDatabase) {
  app.decorateRequest("seat", null);
  app.addHook("onRequest", async (req, reply) => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer seat_")) return;
    const key = auth.slice("Bearer ".length);
    const seat = SEAT_KEY_RE.test(key) ? db.getActiveEvalSeat(hashSeatKey(key)) : null;
    if (!seat) return reply.code(401).send({ error: seatKeyRefusal(req, db) });
    const envId = (req.params as { envId?: string }).envId?.toLowerCase();
    if (envId !== seat.envId || !SEAT_ROUTES.has(`${req.method} ${req.routeOptions.url}`)) return denySeat(reply);
    req.seat = seat;
  });
}

interface SeatRouteDeps {
  db: ArenaDatabase;
  authorizeRunner: (req: FastifyRequest, reply: FastifyReply) => EvalTarget | null;
  assigned: (exp: EvalExperimentRecord, target: EvalTarget) => boolean;
  registerStrategy: (
    req: FastifyRequest, reply: FastifyReply, envId: string, seat: EvalSeat,
    refusal: () => { status: number; error: string } | null
  ) => Promise<unknown>;
}

interface ClaimBody {
  runnerId?: string;
  claimGeneration?: number;
}

/** Runner routes that issue, revoke and register under seats, with the usual claim checks. */
export function registerSeatRoutes(app: FastifyInstance, { db, authorizeRunner, assigned, registerStrategy }: SeatRouteDeps) {
  const ownExperiment = (req: FastifyRequest, reply: FastifyReply) => {
    const target = authorizeRunner(req, reply);
    if (!target) return null;
    const exp = db.getEvalExperiment((req.params as { id: string }).id);
    if (!exp) {
      void reply.code(404).send({ error: "Experiment not found." });
      return null;
    }
    if (!assigned(exp, target)) {
      void reply.code(403).send({ error: "Experiment belongs to a different runner." });
      return null;
    }
    return exp;
  };
  const claimedBy = (exp: EvalExperimentRecord, body?: ClaimBody) =>
    Boolean(body?.runnerId) && exp.runnerId === body!.runnerId && (exp.claimGeneration ?? 0) === (body!.claimGeneration ?? 0);
  const unfinishedTask = (exp: EvalExperimentRecord, round: number, competitorKey?: string) =>
    round === exp.currentRound && exp.rounds.find(r => r.round === round)?.tasks
      .find(t => t.competitorKey === competitorKey && ["queued", "coding"].includes(t.status));
  // A fallback registers only under a seat of this claim for a task still in progress.
  const fallbackRefusal = (experimentId: string, seatId: string, body?: ClaimBody) => {
    const exp = db.getEvalExperiment(experimentId);
    const seat = db.getEvalSeat(seatId);
    if (!exp || !["running", "pausing"].includes(exp.status) || !claimedBy(exp, body)) {
      return { status: 409, error: "Experiment is not claimed by this runner." };
    }
    if (seat?.experimentId !== exp.id) return { status: 404, error: "Seat not found." };
    if (seat.claimGeneration !== (exp.claimGeneration ?? 0) || !unfinishedTask(exp, seat.round, seat.competitorKey)) {
      return { status: 409, error: "Seat does not belong to a task of this claim." };
    }
    return null;
  };

  // An expired key ends its seat's sparring jobs as a revoke does, unless the seat was reissued with a later deadline.
  const expiryTimers = new Set<NodeJS.Timeout>();
  app.addHook("onClose", async () => expiryTimers.forEach(clearTimeout));
  const endJobsAtExpiry = (seat: EvalSeat) => {
    const timer = setTimeout(() => {
      expiryTimers.delete(timer);
      const current = db.getEvalSeat(seat.id);
      if (current && !current.revokedAt && Date.parse(current.expiresAt) <= Date.now()) db.onSeatsRevoked?.([seat.id]);
    }, Math.max(0, Date.parse(seat.expiresAt) - Date.now()) + 1000);
    timer.unref();
    expiryTimers.add(timer);
  };

  app.post<{
    Params: { id: string };
    Body: ClaimBody & { round?: number; competitorKey?: string; attempt?: number; promptVersion?: string; expiresAt?: string };
  }>("/api/eval/runner/:id/seats", async (req, reply) => {
    const exp = ownExperiment(req, reply);
    if (!exp) return reply;
    if (!claimedBy(exp, req.body)) return reply.code(409).send({ error: "Experiment is not claimed by this runner." });
    // The Runner observes a pause or an end here instead of launching.
    if (exp.status !== "running") return { experiment: exp };
    const { round = 0, competitorKey, attempt = 0 } = req.body;
    const task = unfinishedTask(exp, round, competitorKey);
    if (!task || !Number.isSafeInteger(attempt) || attempt < 1) {
      return reply.code(400).send({ error: "No unfinished task for this seat." });
    }
    // Experiments created before pinning use the guide the Runner assigned at the first launch.
    const promptVersion = exp.promptVersions?.[round === 1 ? "initial" : "iterate"] ?? req.body.promptVersion;
    if (!promptVersion || db.getPrompt(promptVersion, exp.envId)?.gameVariant !== exp.gameVariant) {
      return reply.code(400).send({ error: "Unknown guide revision for this seat." });
    }
    const previous = exp.rounds.find(r => r.round === round - 1);
    const key = `seat_${crypto.randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const latestMs = now + (exp.timeoutSec > 0 ? exp.timeoutSec * 1000 : UNTIMED_SEAT_TTL_MS) + SEAT_GRACE_MS;
    // The Runner's deadline for the attempt may only shorten the seat's default life.
    const { expiresAt } = req.body;
    const deadlineMs = expiresAt === undefined ? latestMs : typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    if (!(deadlineMs > now && deadlineMs <= latestMs)) {
      return reply.code(400).send({
        error: "expiresAt must be a future time within the seat's maximum life: the time limit plus 10 minutes, or 24 hours without one."
      });
    }
    const seat = db.issueEvalSeat({
      experimentId: exp.id,
      envId: exp.envId,
      round,
      competitorKey: task.competitorKey,
      attempt,
      claimGeneration: exp.claimGeneration ?? 0,
      keyHash: hashSeatKey(key),
      expiresAt: new Date(deadlineMs).toISOString(),
      stamp: {
        gameVariant: exp.gameVariant,
        name: task.strategyName,
        model: task.model,
        agentHarness: task.cli,
        promptVersion,
        parentStrategyId: previous?.tasks.find(t => t.competitorKey === task.competitorKey && t.status === "submitted")
          ?.strategyId ?? null,
        basedOnTournamentId: previous?.tournamentId ?? null,
        iterationRound: round,
        priorTournamentIds: exp.rounds.flatMap(r => r.round < round && r.tournamentId ? [r.tournamentId] : [])
      }
    });
    endJobsAtExpiry(seat);
    return { seat: { id: seat.id, expiresAt: seat.expiresAt }, key };
  });

  app.post<{ Params: { id: string; seatId: string }; Body: ClaimBody }>(
    "/api/eval/runner/:id/seats/:seatId/revoke", async (req, reply) => {
      const exp = ownExperiment(req, reply);
      if (!exp) return reply;
      if (!claimedBy(exp, req.body)) return reply.code(409).send({ error: "Experiment is not claimed by this runner." });
      if (db.getEvalSeat(req.params.seatId)?.experimentId !== exp.id) return reply.code(404).send({ error: "Seat not found." });
      db.revokeEvalSeats(exp.id, req.params.seatId);
      return { ok: true };
    }
  );

  // The Runner registers a workspace draft under the attempt's seat, even after the key is revoked.
  app.post<{ Params: { id: string; seatId: string }; Body: ClaimBody }>(
    "/api/eval/runner/:id/seats/:seatId/strategies", async (req, reply) => {
      const exp = ownExperiment(req, reply);
      if (!exp) return reply;
      const refusal = () => fallbackRefusal(exp.id, req.params.seatId, req.body);
      const refused = refusal();
      if (refused) return reply.code(refused.status).send({ error: refused.error });
      return registerStrategy(req, reply, exp.envId, db.getEvalSeat(req.params.seatId)!, refusal);
    }
  );
}
