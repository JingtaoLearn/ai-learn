import os from "node:os";
import { DEFAULT_RULES, TACTICAL_RULES } from "../engine/index.js";
import type {
  GameVariant,
  MatchReplay,
  SparringMatchDiagnostic,
  SparringReport,
  StrategyRecord,
  ValidationReport
} from "../shared/types.js";
import { runMatch } from "./runner.js";
import { hashCode, validateStrategyCode, ValidationCancelledError } from "./validator.js";
import { validateTacticalStrategyCode } from "./tacticalRunner.js";

/** No sparring game starts after this; nginx and some agent shells give up on a request at 60 s. */
export const SPARRING_TIME_BUDGET_MS = 35_000;
export const MAX_SPARRING_SEEDS = 6;

export interface SparringOptions {
  variant?: GameVariant;
  seeds?: number[];
  swapSeats?: boolean;
  maxTicks?: number;
  concurrency?: number;
  /** The caller went away: start no further games. */
  signal?: AbortSignal;
  /** Epoch ms after which no game starts; games already running still finish. */
  deadlineMs?: number;
}

export type SparringOutcome = { ok: true; report: SparringReport } | { ok: false; validation: ValidationReport };

/** A sparring request handed to a remote compute worker; `budgetMs` replaces the host-local deadline. */
export interface SparringJob {
  id: string;
  code: string;
  opponents: StrategyRecord[];
  options: Pick<SparringOptions, "variant" | "seeds" | "swapSeats" | "maxTicks"> & { budgetMs?: number };
}

interface SparringTask {
  opp: StrategyRecord;
  seed: number;
  candidateSeat: 0 | 1;
}

/** Aborts once the caller leaves or the deadline passes; cancels sparring validations with a 503. */
export function sparringValidationSignal(signal?: AbortSignal, deadlineMs?: number): AbortSignal {
  const signals = signal ? [signal] : [];
  if (deadlineMs !== undefined) signals.push(AbortSignal.timeout(Math.max(0, deadlineMs - Date.now())));
  return AbortSignal.any(signals);
}

export async function runSparring(
  code: string,
  opponents: StrategyRecord[],
  options: SparringOptions = {}
): Promise<SparringOutcome> {
  const variant: GameVariant = options.variant || opponents[0]?.gameVariant || "classic";
  const validationOptions = { signal: sparringValidationSignal(options.signal, options.deadlineMs) };
  let validation: ValidationReport;
  let cancelled = false;
  try {
    validation =
      variant === "tactical-fog"
        ? await validateTacticalStrategyCode(code, validationOptions)
        : await validateStrategyCode(code, validationOptions);
  } catch (err) {
    if (!(err instanceof ValidationCancelledError)) throw err;
    // Stopped before the candidate was validated: report no games, as when stopped before the first one.
    cancelled = true;
    validation = {
      valid: false,
      codeHash: hashCode(code),
      byteLength: Buffer.byteLength(code, "utf8"),
      stages: [],
      metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] }
    };
  }
  if (!validation.valid && !cancelled) {
    return { ok: false, validation };
  }

  const seeds =
    options.seeds && options.seeds.length > 0
      ? options.seeds.slice(0, MAX_SPARRING_SEEDS).map((s) => Math.floor(Math.abs(s)) % 1000000)
      : [101, 202];
  const swapSeats = options.swapSeats !== false;
  const defaultMaxTicks = (variant === "tactical-fog" ? TACTICAL_RULES : DEFAULT_RULES).maxTicks;
  const maxTicks =
    typeof options.maxTicks === "number" && options.maxTicks >= 120 && options.maxTicks <= 2400
      ? Math.floor(options.maxTicks)
      : defaultMaxTicks;

  const candidateRecord: StrategyRecord = {
    id: "sparring-candidate",
    envId: opponents[0]?.envId || "public",
    gameVariant: variant,
    name: "Candidate",
    model: "draft",
    author: "local",
    agentHarness: "sparring",
    promptVersion: "draft",
    version: "draft",
    parentStrategyId: null,
    iterationRound: 1,
    basedOnTournamentId: null,
    iterationNotes: "",
    description: "Ephemeral sparring candidate",
    code,
    codeHash: validation.codeHash,
    isBuiltin: false,
    validation,
    createdAt: new Date().toISOString()
  };

  // Wave-ordered tasks executed concurrently on the persistent warm MatchWorkerPool
  const tasks: SparringTask[] = [];
  for (const seed of seeds) {
    const seats: Array<0 | 1> = swapSeats ? [0, 1] : [0];
    for (const candidateSeat of seats) {
      for (const opp of opponents) {
        tasks.push({ opp, seed, candidateSeat });
      }
    }
  }

  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? Math.min(3, Math.max(2, os.cpus().length)), tasks.length)
  );

  const matchDiagnostics = new Array<SparringMatchDiagnostic>(tasks.length);
  let cursor = 0;

  const stop = new AbortController();
  let stopReason: SparringReport["stopReason"];
  const halt = (reason: NonNullable<SparringReport["stopReason"]>) => {
    stopReason ??= reason;
    stop.abort();
  };
  const onClientClosed = () => halt("client_closed");
  if (options.signal?.aborted) onClientClosed();
  else options.signal?.addEventListener("abort", onClientClosed, { once: true });
  const deadlineTimer = options.deadlineMs === undefined
    ? null
    : setTimeout(() => halt("time_budget"), Math.max(0, options.deadlineMs - Date.now()));
  if (cancelled) halt("time_budget");

  const workerFn = async () => {
    while (!stop.signal.aborted) {
      if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        halt("time_budget");
        break;
      }
      const idx = cursor++;
      if (idx >= tasks.length) break;
      const { opp, seed, candidateSeat } = tasks[idx];
      const pair = candidateSeat === 0 ? [candidateRecord, opp] : [opp, candidateRecord];
      let replay: MatchReplay;
      try {
        ({ replay } = await runMatch(pair, seed, maxTicks, stop.signal));
      } catch (err) {
        // Only a game cancelled while still queued is skipped; any other failure is a real error.
        if (stop.signal.aborted && err instanceof Error && err.name === "AbortError") break;
        throw err;
      }
      const candPart = replay.participants[candidateSeat];

      let outcome: "win" | "loss" | "draw" = "draw";
      if (replay.outcome === "win") {
        outcome = replay.winnerSeat === candidateSeat ? "win" : "loss";
      }

      let shotsFired = 0;
      let bouncesTriggered = 0;
      let selfKilled = false;
      let matchRicochetKills = 0;
      let killNote = "";

      if (replay.variant === "tactical-fog" && replay.tacticalFrames) {
        const myTankIds = new Set(candidateSeat === 0 ? [0, 1] : [2, 3]);
        for (const frame of replay.tacticalFrames) {
          for (const ev of frame.events) {
            if (ev.type === "fire" && myTankIds.has(ev.tankId)) shotsFired++;
            if (ev.type === "bounce" && myTankIds.has(ev.ownerId)) bouncesTriggered++;
            if (ev.type === "kill") {
              if (myTankIds.has(ev.victimId) && (ev.selfKill || ev.friendlyFire)) {
                selfKilled = true;
                killNote = `${ev.selfKill ? "Self-killed" : "Friendly-fire eliminated"} Tank #${ev.victimId} at tick ${ev.tick}`;
              } else if (myTankIds.has(ev.victimId)) {
                killNote = `Tank #${ev.victimId} destroyed (${ev.cause}${ev.ricochet ? ", ricochet" : ""}) vs ${opp.name} at tick ${ev.tick}`;
              } else if (ev.killerId !== null && myTankIds.has(ev.killerId) && !ev.selfKill && !ev.friendlyFire) {
                if (ev.ricochet) matchRicochetKills++;
                killNote = `Destroyed enemy Tank #${ev.victimId} (${ev.cause}${ev.ricochet ? ", ricochet" : ""}) at tick ${ev.tick}`;
              }
            }
          }
        }
      } else {
        for (const frame of replay.frames) {
          for (const ev of frame.events) {
            if (ev.type === "fire" && ev.tankId === candidateSeat) shotsFired++;
            if (ev.type === "bounce" && ev.ownerId === candidateSeat) bouncesTriggered++;
            if (ev.type === "kill") {
              if (ev.cause === "zone") {
                if (ev.victimId === candidateSeat) killNote = `Outside safe zone at tick ${ev.tick}`;
              } else if (ev.victimId === candidateSeat && ev.selfKill) {
                selfKilled = true;
                killNote = `Self-killed by own reflected shell at tick ${ev.tick}`;
              } else if (ev.victimId === candidateSeat) {
                killNote = `Eliminated by ${opp.name}${ev.ricochet ? " via ricochet bank-shot" : ""} at tick ${ev.tick}`;
              } else if (ev.killerId === candidateSeat && !ev.selfKill) {
                if (ev.ricochet) matchRicochetKills++;
                killNote = `Defeated ${opp.name}${ev.ricochet ? " via ricochet bank-shot" : ""} at tick ${ev.tick}`;
              }
            }
          }
        }
      }

      let summary = killNote;
      if (!summary) {
        if (candPart.disqualifiedReason) {
          summary = `Disqualified: ${candPart.disqualifiedReason}`;
        } else if (outcome === "draw") {
          summary = `Draw at tick ${replay.totalTicks} (shots=${shotsFired}, bounces=${bouncesTriggered})`;
        } else if (outcome === "win") {
          summary = `Won vs ${opp.name} at tick ${replay.totalTicks}`;
        } else {
          summary = `Lost vs ${opp.name} at tick ${replay.totalTicks}`;
        }
      }

      matchDiagnostics[idx] = {
        opponentId: opp.id,
        opponentName: opp.name,
        seed,
        candidateSeat,
        outcome,
        ticks: replay.totalTicks,
        kills: candPart.kills,
        selfKilled,
        ricochetKills: matchRicochetKills,
        bouncesTriggered,
        shotsFired,
        faults: candPart.faults,
        avgTickMs: candPart.avgTickMs,
        maxTickMs: candPart.maxTickMs,
        summary
      };
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => workerFn()));
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    options.signal?.removeEventListener("abort", onClientClosed);
  }
  // Keep plan order; a stopped request leaves unplayed slots empty.
  const played = matchDiagnostics.filter(Boolean);

  const oppMap = new Map<
    string,
    { opponentId: string; opponentName: string; wins: number; draws: number; losses: number; games: number }
  >();
  for (const opp of opponents) {
    oppMap.set(opp.id, {
      opponentId: opp.id,
      opponentName: opp.name,
      wins: 0,
      draws: 0,
      losses: 0,
      games: 0
    });
  }

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let selfKills = 0;
  let ricochetKills = 0;
  let totalAvgMs = 0;
  let peakMs = 0;

  for (const diag of played) {
    const oppStat = oppMap.get(diag.opponentId)!;
    oppStat.games++;
    if (diag.outcome === "win") {
      wins++;
      oppStat.wins++;
    } else if (diag.outcome === "loss") {
      losses++;
      oppStat.losses++;
    } else {
      draws++;
      oppStat.draws++;
    }
    if (diag.selfKilled) selfKills++;
    ricochetKills += diag.ricochetKills;
    totalAvgMs += diag.avgTickMs;
    if (diag.maxTickMs > peakMs) peakMs = diag.maxTickMs;
  }

  const totalGames = played.length;
  const byOpponent = Array.from(oppMap.values()).map((o) => ({
    ...o,
    winRate: o.games > 0 ? Number((((o.wins + o.draws * 0.5) / o.games) * 100).toFixed(1)) : 0
  }));

  return {
    ok: true,
    report: {
      validation,
      totalGames,
      requestedGames: tasks.length,
      truncated: totalGames < tasks.length,
      ...(totalGames < tasks.length && stopReason ? { stopReason } : {}),
      wins,
      draws,
      losses,
      winRate: totalGames > 0 ? Number((((wins + draws * 0.5) / totalGames) * 100).toFixed(1)) : 0,
      selfKills,
      ricochetKills,
      avgTickMs: totalGames > 0 ? Number((totalAvgMs / totalGames).toFixed(3)) : validation.metrics.avgTickMs,
      maxTickMs: Number(Math.max(peakMs, validation.metrics.maxTickMs).toFixed(3)),
      byOpponent,
      matches: played
    }
  };
}
