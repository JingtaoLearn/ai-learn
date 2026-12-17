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

export interface AnalysisRequest {
  dbPath: string;
  strategyId: string;
  envId: string;
  baseUrl: string;
  tournamentId?: string;
}

// Hydrating 200 long replays is CPU-intensive. Serialize requests off the HTTP
// thread, keeping only one read-only SQLite reader and one hydrated game live.
export function createAnalysisReader(db: ArenaDatabase, dbPath: string) {
  const workerUrl = new URL("./analysisWorker.js", import.meta.url);
  let idle = Promise.resolve();
  return async (strategy: StrategyRecord, baseUrl: string, envId: string, tournamentId?: string) => {
    if (dbPath === ":memory:" || !existsSync(workerUrl)) {
      return buildStrategyAnalysis(db, strategy, baseUrl, envId, tournamentId);
    }
    const workerData: AnalysisRequest = { dbPath, strategyId: strategy.id, baseUrl, envId, tournamentId };
    const job = idle.then(() => new Promise<StrategyAnalysisReport>((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Analysis worker exited without a result (${code}).`)));
    }));
    // Surface this failure to its caller without poisoning subsequent requests.
    idle = job.then(() => undefined, () => undefined);
    return job;
  };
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
  const matches = db.listMatchesForStrategy(strategy.id, tournamentId, 200, envId);
  const allStrategies = db.listStrategies({ envId, gameVariant: strategy.gameVariant });
  const stratMap = new Map<string, StrategyRecord>();
  for (const s of allStrategies) stratMap.set(s.id, s);

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let kills = 0;
  let ricochetKills = 0;
  let selfKills = 0;
  let deathsByDirect = 0;
  let deathsByRicochet = 0;
  let faults = 0;
  let totalStalledTicks = 0;
  let totalSurvivalTicks = 0;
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

  const lossAndDrawSamples: StrategyAnalysisMatchSample[] = [];

  for (const full of matches) {
    const { summary } = full;
    const replay = hydrateMatchReplay(full.replay);
    const mePart = replay.participants.find((p) => p.strategyId === strategy.id);
    if (!mePart) continue;
    const mySeat = mePart.seat;

    let outcome: "win" | "loss" | "draw" = "draw";
    if (replay.outcome === "win") {
      outcome = replay.winnerStrategyId === strategy.id ? "win" : "loss";
    }
    if (outcome === "win") wins++;
    else if (outcome === "loss") losses++;
    else draws++;

    kills += mePart.kills;
    faults += mePart.faults;
    totalStalledTicks += mePart.stalledTicks ?? 0;
    totalAvgMs += mePart.avgTickMs;
    if (mePart.maxTickMs > maxTickMs) maxTickMs = mePart.maxTickMs;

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
          if (ev.type === "kill") {
            if (myTankIds.has(ev.victimId)) {
              myDeathsInMatch++;
              lastDeathTick = ev.tick;
              if (ev.selfKill || ev.friendlyFire) {
                matchSelfKilled = true;
                selfKills++;
                cause = `${ev.selfKill ? "Self-killed" : "Friendly-fire eliminated"} Tank #${ev.victimId} at tick ${ev.tick}`;
              } else if (ev.cause === "ram") {
                deathsByDirect++;
                cause = `Tank #${ev.victimId} destroyed by ramming collision at tick ${ev.tick}`;
              } else if (ev.cause === "zone") {
                deathsByDirect++;
                cause = `Tank #${ev.victimId} burned outside safe zone at tick ${ev.tick}`;
              } else if (ev.ricochet) {
                matchKilledByRicochet = true;
                deathsByRicochet++;
                cause = `Tank #${ev.victimId} eliminated via ricochet bank-shot at tick ${ev.tick}`;
              } else {
                deathsByDirect++;
                cause = `Tank #${ev.victimId} eliminated via direct fire at tick ${ev.tick}`;
              }
            } else if (ev.killerId !== null && myTankIds.has(ev.killerId) && !ev.selfKill && !ev.friendlyFire && ev.ricochet) {
              matchRicochetKills++;
              ricochetKills++;
            }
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
          if (ev.type === "kill") {
            if (ev.victimId === mySeat) {
              deathTick = ev.tick;
              if (ev.cause === "zone") {
                cause = `Outside safe zone at tick ${ev.tick}`;
              } else if (ev.selfKill) {
                matchSelfKilled = true;
                selfKills++;
                cause = `Self-killed by own reflected shell at tick ${ev.tick}`;
              } else {
                const killer = replay.participants[ev.killerId]?.name || `Seat ${ev.killerId}`;
                if (ev.ricochet) {
                  matchKilledByRicochet = true;
                  deathsByRicochet++;
                  cause = `Eliminated by ${killer} via ricochet bank-shot at tick ${ev.tick}`;
                } else {
                  deathsByDirect++;
                  cause = `Eliminated by ${killer} via direct shot at tick ${ev.tick}`;
                }
              }
            } else if (ev.killerId === mySeat && !ev.selfKill && ev.ricochet) {
              matchRicochetKills++;
              ricochetKills++;
            }
          }
        }
      }
    }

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

    const opponents = replay.participants
      .filter((p) => p.strategyId !== strategy.id)
      .map((p) => ({
        strategyId: p.strategyId,
        name: p.name,
        model: p.model || stratMap.get(p.strategyId)?.model || "unknown"
      }));

    for (const opp of opponents) {
      if (!oppStats.has(opp.strategyId)) {
        oppStats.set(opp.strategyId, {
          opponentId: opp.strategyId,
          opponentName: opp.name,
          opponentModel: opp.model,
          wins: 0,
          draws: 0,
          losses: 0,
          games: 0
        });
      }
      const st = oppStats.get(opp.strategyId)!;
      st.games++;
      if (outcome === "win") st.wins++;
      else if (outcome === "loss") st.losses++;
      else st.draws++;
    }

    if ((outcome === "loss" || outcome === "draw") && lossAndDrawSamples.length < 10) {
      lossAndDrawSamples.push({
        matchId: summary.id,
        tournamentId: summary.tournamentId,
        seed: summary.seed,
        opponents,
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
    if (idx !== -1) {
      const r = t.standings[idx];
      tourEntries.push({
        id: t.id,
        name: t.name,
        rank: idx + 1,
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
      matchesAnalyzed: games
    },
    summary: {
      wins,
      draws,
      losses,
      winRate: games > 0 ? Number((((wins + draws * 0.5) / games) * 100).toFixed(1)) : 0,
      kills,
      ricochetKills,
      selfKills,
      deathsByDirect,
      deathsByRicochet,
      faults,
      stalledTicks: totalStalledTicks,
      avgStalledTicks: games > 0 ? Number((totalStalledTicks / games).toFixed(1)) : 0,
      avgSurvivalTicks: games > 0 ? Math.round(totalSurvivalTicks / games) : 0,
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
