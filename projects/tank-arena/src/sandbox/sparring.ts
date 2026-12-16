import type {
  SparringMatchDiagnostic,
  SparringReport,
  StrategyRecord,
  ValidationReport
} from "../shared/types.js";
import { runMatch } from "./runner.js";
import { validateStrategyCode } from "./validator.js";

export interface SparringOptions {
  seeds?: number[];
  swapSeats?: boolean;
  maxTicks?: number;
}

export async function runSparring(
  code: string,
  opponents: StrategyRecord[],
  options: SparringOptions = {}
): Promise<{ ok: true; report: SparringReport } | { ok: false; validation: ValidationReport }> {
  const validation = await validateStrategyCode(code);
  if (!validation.valid) {
    return { ok: false, validation };
  }

  const seeds =
    options.seeds && options.seeds.length > 0
      ? options.seeds.slice(0, 6).map((s) => Math.floor(Math.abs(s)) % 1000000)
      : [101, 202];
  const swapSeats = options.swapSeats !== false;
  const maxTicks =
    typeof options.maxTicks === "number" && options.maxTicks >= 120 && options.maxTicks <= 2400
      ? Math.floor(options.maxTicks)
      : 600;

  const candidateRecord: StrategyRecord = {
    id: "sparring-candidate",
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

  const matchDiagnostics: SparringMatchDiagnostic[] = [];
  const oppMap = new Map<
    string,
    { opponentId: string; opponentName: string; wins: number; draws: number; losses: number; games: number }
  >();

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let selfKills = 0;
  let ricochetKills = 0;
  let totalAvgMs = 0;
  let peakMs = 0;

  for (const opp of opponents) {
    oppMap.set(opp.id, {
      opponentId: opp.id,
      opponentName: opp.name,
      wins: 0,
      draws: 0,
      losses: 0,
      games: 0
    });

    for (const seed of seeds) {
      const seatConfigs = swapSeats ? [0, 1] : [0];
      for (const candidateSeat of seatConfigs) {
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

        for (const frame of replay.frames) {
          for (const ev of frame.events) {
            if (ev.type === "fire" && ev.tankId === candidateSeat) shotsFired++;
            if (ev.type === "bounce" && ev.ownerId === candidateSeat) bouncesTriggered++;
            if (ev.type === "kill") {
              if (ev.victimId === candidateSeat && ev.selfKill) {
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

        const oppStat = oppMap.get(opp.id)!;
        oppStat.games++;
        if (outcome === "win") {
          wins++;
          oppStat.wins++;
        } else if (outcome === "loss") {
          losses++;
          oppStat.losses++;
        } else {
          draws++;
          oppStat.draws++;
        }

        if (selfKilled) selfKills++;
        ricochetKills += matchRicochetKills;
        totalAvgMs += candPart.avgTickMs;
        if (candPart.maxTickMs > peakMs) peakMs = candPart.maxTickMs;

        matchDiagnostics.push({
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
        });
      }
    }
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
