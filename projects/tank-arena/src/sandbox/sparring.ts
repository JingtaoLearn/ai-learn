import os from "node:os";
import { DEFAULT_RULES, TACTICAL_RULES } from "../engine/index.js";
import type {
  GameVariant,
  SparringMatchDiagnostic,
  SparringReport,
  StrategyRecord,
  ValidationReport
} from "../shared/types.js";
import { runMatch } from "./runner.js";
import { validateStrategyCode } from "./validator.js";
import { validateTacticalStrategyCode } from "./tacticalRunner.js";

export interface SparringOptions {
  variant?: GameVariant;
  seeds?: number[];
  swapSeats?: boolean;
  maxTicks?: number;
  concurrency?: number;
}

interface SparringTask {
  opp: StrategyRecord;
  seed: number;
  candidateSeat: 0 | 1;
}

export async function runSparring(
  code: string,
  opponents: StrategyRecord[],
  options: SparringOptions = {}
): Promise<{ ok: true; report: SparringReport } | { ok: false; validation: ValidationReport }> {
  const variant: GameVariant = options.variant || opponents[0]?.gameVariant || "classic";
  const validation =
    variant === "tactical-fog" ? await validateTacticalStrategyCode(code) : await validateStrategyCode(code);
  if (!validation.valid) {
    return { ok: false, validation };
  }

  const seeds =
    options.seeds && options.seeds.length > 0
      ? options.seeds.slice(0, 6).map((s) => Math.floor(Math.abs(s)) % 1000000)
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

  const workerFn = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= tasks.length) break;
      const { opp, seed, candidateSeat } = tasks[idx];
      const pair = candidateSeat === 0 ? [candidateRecord, opp] : [opp, candidateRecord];
      const { replay } = await runMatch(pair, seed, maxTicks);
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

  await Promise.all(Array.from({ length: concurrency }, () => workerFn()));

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

  for (const diag of matchDiagnostics) {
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

  const totalGames = matchDiagnostics.length;
  const byOpponent = Array.from(oppMap.values()).map((o) => ({
    ...o,
    winRate: o.games > 0 ? Number((((o.wins + o.draws * 0.5) / o.games) * 100).toFixed(1)) : 0
  }));

  return {
    ok: true,
    report: {
      validation,
      totalGames,
      wins,
      draws,
      losses,
      winRate: totalGames > 0 ? Number((((wins + draws * 0.5) / totalGames) * 100).toFixed(1)) : 0,
      selfKills,
      ricochetKills,
      avgTickMs: totalGames > 0 ? Number((totalAvgMs / totalGames).toFixed(3)) : validation.metrics.avgTickMs,
      maxTickMs: Number(Math.max(peakMs, validation.metrics.maxTickMs).toFixed(3)),
      byOpponent,
      matches: matchDiagnostics
    }
  };
}
