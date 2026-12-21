import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type {
  StrategyAnalysisMatchSample,
  StrategyAnalysisReport,
  StrategyRecord
} from "../shared/types.js";
import { getGameVariantMeta } from "../shared/variants.js";
import { hydrateMatchReplay } from "../engine/hydrateReplay.js";
import type { ArenaDatabase } from "./db.js";
import { isRatedMatch, pairwiseResults } from "./rating.js";
import { WorkQueue } from "./workQueue.js";

export interface AnalysisRequest {
  dbPath: string;
  strategyId: string;
  envId: string;
  baseUrl: string;
  tournamentId?: string;
}

/** Newest eligible matches whose replays are hydrated for death causes, survival and samples. */
export const ANALYSIS_REPLAY_LIMIT = 200;

export interface AnalysisReaderOptions {
  concurrency?: number;
  maxQueued?: number;
  /** Analyses one session may have queued or running. */
  perPrincipal?: number;
}

// Hydrating up to ANALYSIS_REPLAY_LIMIT long replays is CPU-intensive, so a database file is read by workers with
// their own read-only connection and the request thread never parses a replay; only an in-memory test database is not.
export function createAnalysisReader(
  db: ArenaDatabase,
  dbPath: string,
  { concurrency = 2, maxQueued = 8, perPrincipal = 2 }: AnalysisReaderOptions = {}
) {
  const workerUrl = new URL("./analysisWorker.js", import.meta.url);
  const inProcess = dbPath === ":memory:" || !existsSync(workerUrl);
  const queue = new WorkQueue<StrategyAnalysisReport>({
    concurrency,
    maxQueued,
    maxWaitMs: 40_000,
    estimateMs: 5_000,
    perOwner: perPrincipal,
    busyText: "analyzing strategies",
    workText: "strategy analyses"
  });
  /** Throws ServerBusyError when the queue or the session's share is full; a client that leaves gives up its queued analysis. */
  return (strategy: StrategyRecord, baseUrl: string, envId: string, tournamentId: string | undefined, owner: string, signal?: AbortSignal) =>
    queue.run(JSON.stringify([envId, strategy.id, tournamentId ?? null, baseUrl]), async () => {
      if (inProcess) return buildStrategyAnalysis(db, strategy, baseUrl, envId, tournamentId);
      const workerData: AnalysisRequest = { dbPath, strategyId: strategy.id, baseUrl, envId, tournamentId };
      return new Promise<StrategyAnalysisReport>((resolve, reject) => {
        const worker = new Worker(workerUrl, { workerData });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", (code) => reject(new Error(`Analysis worker exited without a result (${code}).`)));
      });
    }, owner, signal);
}

/**
 * Builds a structured post-mortem diagnostic report for a strategy so humans and
 * AI coding agents can diagnose failure modes and iterate systematically without
 * inspecting competitors' source code.
 */
export function buildStrategyAnalysis(
  db: ArenaDatabase,
  strategy: StrategyRecord,
  baseUrl: string,
  envId: string,
  tournamentId?: string
): StrategyAnalysisReport {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const inScope = db.listMatchSummariesForStrategy(strategy.id, tournamentId, envId, strategy.gameVariant);
  const eligible = inScope.filter(isRatedMatch);
  const allStrategies = db.listStrategies({ envId, gameVariant: strategy.gameVariant });
  const stratMap = new Map<string, StrategyRecord>();
  for (const s of allStrategies) stratMap.set(s.id, s);

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let kills = 0;
  let faults = 0;
  let totalStalledTicks = 0;
  let totalAvgMs = 0;
  let maxTickMs = 0;

  const oppStats = new Map<
    string,
    {
      opponentId: string;
      opponentName: string;
      opponentModel: string;
      wins: number;
      draws: number;
      losses: number;
      games: number;
    }
  >();

  // Totals over every eligible match come from summaries alone.
  for (const m of eligible) {
    const mePart = m.participants.find((p) => p.strategyId === strategy.id);
    if (!mePart) continue;
    if (m.outcome !== "win") draws++;
    else if (m.winnerStrategyId === strategy.id) wins++;
    else losses++;
    kills += mePart.kills;
    faults += mePart.faults;
    totalStalledTicks += mePart.stalledTicks ?? 0;
    totalAvgMs += mePart.avgTickMs;
    if (mePart.maxTickMs > maxTickMs) maxTickMs = mePart.maxTickMs;

    for (const { a, b, scoreA } of pairwiseResults(m)) {
      if (a !== strategy.id) continue;
      let st = oppStats.get(b);
      if (!st) {
        const opp = m.participants.find((p) => p.strategyId === b);
        st = {
          opponentId: b,
          opponentName: opp?.name ?? b,
          opponentModel: opp?.model || stratMap.get(b)?.model || "unknown",
          wins: 0,
          draws: 0,
          losses: 0,
          games: 0
        };
        oppStats.set(b, st);
      }
      st.games++;
      if (scoreA === 1) st.wins++;
      else if (scoreA === 0) st.losses++;
      else st.draws++;
    }
  }

  // Replay diagnostics are bounded to the newest eligible matches.
  let ricochetKills = 0;
  let totalSurvivalTicks = 0;
  let matchesAnalyzed = 0;
  const deaths = { directFire: 0, ricochet: 0, zone: 0, collision: 0, selfHit: 0, friendlyFire: 0 };
  const lossAndDrawSamples: StrategyAnalysisMatchSample[] = [];

  for (const summary of eligible.slice(0, ANALYSIS_REPLAY_LIMIT)) {
    const full = db.getMatch(summary.id, envId);
    if (!full) continue;
    const replay = hydrateMatchReplay(full.replay);
    const mePart = replay.participants.find((p) => p.strategyId === strategy.id);
    if (!mePart) continue;
    matchesAnalyzed++;
    const mySeat = mePart.seat;
    const outcome: "win" | "loss" | "draw" =
      replay.outcome !== "win" ? "draw" : replay.winnerStrategyId === strategy.id ? "win" : "loss";

    let shotsFired = 0;
    let bouncesTriggered = 0;
    let matchSelfKilled = false;
    let matchKilledByRicochet = false;
    let matchRicochetKills = 0;
    let deathTick = replay.totalTicks;
    let cause = "";

    if (replay.variant === "tactical-fog" && replay.tacticalFrames) {
      const myTankIds = new Set(mySeat === 0 ? [0, 1] : [2, 3]);
      let myDeathsInMatch = 0;
      let lastDeathTick = replay.totalTicks;
      for (const f of replay.tacticalFrames) {
        for (const ev of f.events) {
          if (ev.type === "fire" && myTankIds.has(ev.tankId)) shotsFired++;
          if (ev.type === "bounce" && myTankIds.has(ev.ownerId)) bouncesTriggered++;
          if (ev.type !== "kill") continue;
          if (myTankIds.has(ev.victimId)) {
            myDeathsInMatch++;
            lastDeathTick = ev.tick;
            const tank = `Tank #${ev.victimId}`;
            if (ev.cause === "zone") {
              deaths.zone++;
              cause = `${tank} burned outside safe zone at tick ${ev.tick}`;
            } else if (ev.cause === "ram") {
              deaths.collision++;
              cause = `${tank} destroyed by ${ev.friendlyFire ? "ramming an ally" : "ramming collision"} at tick ${ev.tick}`;
            } else if (ev.selfKill) {
              deaths.selfHit++;
              matchSelfKilled = true;
              cause = `Self-killed ${tank} at tick ${ev.tick}`;
            } else if (ev.friendlyFire) {
              deaths.friendlyFire++;
              matchSelfKilled = true;
              cause = `Friendly-fire eliminated ${tank} at tick ${ev.tick}`;
            } else if (ev.ricochet) {
              deaths.ricochet++;
              matchKilledByRicochet = true;
              cause = `${tank} eliminated via ricochet bank-shot at tick ${ev.tick}`;
            } else {
              deaths.directFire++;
              cause = `${tank} eliminated via direct fire at tick ${ev.tick}`;
            }
          } else if (ev.killerId !== null && myTankIds.has(ev.killerId) && !ev.selfKill && !ev.friendlyFire && ev.ricochet) {
            matchRicochetKills++;
          }
        }
      }
      // Squad survives until BOTH tanks are destroyed
      deathTick = myDeathsInMatch >= 2 ? lastDeathTick : replay.totalTicks;
    } else {
      for (const f of replay.frames) {
        for (const ev of f.events) {
          if (ev.type === "fire" && ev.tankId === mySeat) shotsFired++;
          if (ev.type === "bounce" && ev.ownerId === mySeat) bouncesTriggered++;
          if (ev.type !== "kill") continue;
          if (ev.victimId === mySeat) {
            deathTick = ev.tick;
            if (ev.cause === "zone") {
              deaths.zone++;
              cause = `Outside safe zone at tick ${ev.tick}`;
            } else if (ev.selfKill) {
              deaths.selfHit++;
              matchSelfKilled = true;
              cause = `Self-killed by own reflected shell at tick ${ev.tick}`;
            } else {
              const killer = replay.participants[ev.killerId]?.name || `Seat ${ev.killerId}`;
              if (ev.ricochet) {
                deaths.ricochet++;
                matchKilledByRicochet = true;
                cause = `Eliminated by ${killer} via ricochet bank-shot at tick ${ev.tick}`;
              } else {
                deaths.directFire++;
                cause = `Eliminated by ${killer} via direct shot at tick ${ev.tick}`;
              }
            }
          } else if (ev.killerId === mySeat && !ev.selfKill && ev.ricochet) {
            matchRicochetKills++;
          }
        }
      }
    }

    ricochetKills += matchRicochetKills;
    totalSurvivalTicks += deathTick;

    if (!cause) {
      if (mePart.disqualifiedReason) {
        cause = `Disqualified: ${mePart.disqualifiedReason}`;
      } else if (outcome === "draw") {
        cause = `Draw at tick ${replay.totalTicks} (shots=${shotsFired}, bounces=${bouncesTriggered})`;
      } else if (outcome === "win") {
        cause = `Won at tick ${replay.totalTicks}`;
      } else {
        cause = `Lost at tick ${replay.totalTicks}`;
      }
    }

    if ((outcome === "loss" || outcome === "draw") && lossAndDrawSamples.length < 10) {
      lossAndDrawSamples.push({
        matchId: summary.id,
        tournamentId: summary.tournamentId,
        seed: summary.seed,
        opponents: replay.participants
          .filter((p) => p.strategyId !== strategy.id)
          .map((p) => ({
            strategyId: p.strategyId,
            name: p.name,
            model: p.model || stratMap.get(p.strategyId)?.model || "unknown"
          })),
        outcome,
        ticks: replay.totalTicks,
        cause,
        selfKilled: matchSelfKilled,
        killedByRicochet: matchKilledByRicochet,
        ricochetKills: matchRicochetKills,
        shotsFired,
        bouncesTriggered,
        avgTickMs: mePart.avgTickMs,
        replayApiUrl: `${cleanBase}/api/env/${envId}/matches/${summary.id}`,
        replayWebUrl: `${cleanBase}/env/${envId}/games/${strategy.gameVariant}/matches/${summary.id}`
      });
    }
  }

  const games = wins + draws + losses;
  const byOpponent = Array.from(oppStats.values())
    .map((o) => ({
      ...o,
      winRate: o.games > 0 ? Number((((o.wins + o.draws * 0.5) / o.games) * 100).toFixed(1)) : 0
    }))
    .sort((a, b) => a.winRate - b.winRate || b.losses - a.losses);

  // Recommend sparring opponents: in blindMode, strictly built-in benchmarks (never rivals!).
  const isBlind = db.isBlindEnvironment(envId);
  const recommendedSparringOpponents = isBlind
    ? [...getGameVariantMeta(strategy.gameVariant).defaultSparringOpponents]
    : byOpponent
        .filter((o) => stratMap.has(o.opponentId) && o.opponentId !== strategy.id)
        .slice(0, 3)
        .map((o) => o.opponentId);

  if (recommendedSparringOpponents.length === 0) {
    const defaults = getGameVariantMeta(strategy.gameVariant).defaultSparringOpponents;
    recommendedSparringOpponents.push(...defaults.slice(0, 2));
  }

  // Walk lineage chain (ancestors + direct children)
  const lineageList: StrategyRecord[] = [];
  const visited = new Set<string>();
  let cur: StrategyRecord | null = strategy;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    lineageList.unshift(cur);
    cur = cur.parentStrategyId ? stratMap.get(cur.parentStrategyId) ?? null : null;
  }
  for (const s of allStrategies) {
    if (s.parentStrategyId === strategy.id && !visited.has(s.id)) {
      visited.add(s.id);
      lineageList.push(s);
    }
  }

  // Tournament placements for this strategy (scoped to same envId + gameVariant)
  const allTournaments = db.listTournaments(30, strategy.gameVariant, envId);
  const tourEntries = [];
  for (const t of allTournaments) {
    const idx = t.standings.findIndex((r) => r.strategyId === strategy.id);
    // No placement before the strategy's first game there.
    if (idx !== -1 && t.standings[idx].games > 0) {
      const r = t.standings[idx];
      tourEntries.push({
        id: t.id,
        name: t.name,
        // Standings stored before ranks existed are in rank order with no ties.
        rank: r.rank ?? idx + 1,
        ...(r.tied ? { tied: true } : {}),
        totalCompetitors: t.standings.length,
        rating: r.rating,
        wins: r.wins,
        draws: r.draws,
        losses: r.losses,
        createdAt: t.createdAt
      });
    }
  }

  return {
    strategy: {
      id: strategy.id,
      name: strategy.name,
      version: strategy.version,
      model: strategy.model,
      promptVersion: strategy.promptVersion,
      iterationRound: strategy.iterationRound,
      parentStrategyId: strategy.parentStrategyId,
      basedOnTournamentId: strategy.basedOnTournamentId,
      iterationNotes: strategy.iterationNotes,
      description: strategy.description
    },
    code: db.isBlindEnvironment(envId) && !strategy.isBuiltin ? "" : strategy.code,
    scope: {
      tournamentId: tournamentId || null,
      eligibleMatches: games,
      matchesAnalyzed,
      truncated: matchesAnalyzed < games,
      excludedMatches: inScope.length - eligible.length
    },
    summary: {
      wins,
      draws,
      losses,
      winRate: games > 0 ? Number((((wins + draws * 0.5) / games) * 100).toFixed(1)) : 0,
      kills,
      ricochetKills,
      selfKills: deaths.selfHit + deaths.friendlyFire,
      deathsByDirect: deaths.directFire,
      deathsByRicochet: deaths.ricochet,
      tankDeathsByCause: deaths,
      faults,
      stalledTicks: totalStalledTicks,
      avgStalledTicks: games > 0 ? Number((totalStalledTicks / games).toFixed(1)) : 0,
      avgSurvivalTicks: matchesAnalyzed > 0 ? Math.round(totalSurvivalTicks / matchesAnalyzed) : 0,
      avgTickMs: games > 0 ? Number((totalAvgMs / games).toFixed(3)) : strategy.validation.metrics.avgTickMs,
      maxTickMs: Number(Math.max(maxTickMs, strategy.validation.metrics.maxTickMs).toFixed(3))
    },
    byOpponent,
    lineage: lineageList.map((s) => ({
      id: s.id,
      name: s.name,
      version: s.version,
      iterationRound: s.iterationRound,
      promptVersion: s.promptVersion,
      iterationNotes: s.iterationNotes,
      createdAt: s.createdAt
    })),
    tournaments: tourEntries,
    sampleLossesAndDraws: lossAndDrawSamples,
    recommendedSparringOpponents
  };
}
