import type {
  MatchEvent,
  MatchReplay,
  StrategyAction,
  TacticalEvent,
  TacticalSquadAction
} from "../shared/types.js";
import { recordedMapRevision } from "./mapRevision.js";
import { createClassicSimulation } from "./maze.js";
import { createTacticalSimulation } from "./tacticalArena.js";

/**
 * Strips bulky per-tick snapshot arrays when an actionTape is available, shrinking
 * stored/transmitted Tactical Fog replays by ~35-40x (e.g. 3.06MB -> ~80KB) while
 * retaining full metadata and deterministic reproducibility.
 */
export function compactReplayForStorage(replay: MatchReplay): MatchReplay {
  if (!replay.actionTape) return replay;
  if (replay.actionTape.variant === "tactical-fog") {
    return {
      ...replay,
      frames: [],
      tacticalFrames: []
    };
  }
  return {
    ...replay,
    frames: []
  };
}

/**
 * Deterministically re-hydrates frame arrays from `replay.actionTape` right in the browser
 * (or server-side for post-mortem analysis), on the map its seed gave under its recorded map revision.
 * Legacy snapshot replays without an actionTape or already-hydrated replays are returned untouched.
 */
export function hydrateMatchReplay(replay: MatchReplay): MatchReplay {
  const isTactical = replay.variant === "tactical-fog" || replay.actionTape?.variant === "tactical-fog";

  if (isTactical) {
    if (replay.tacticalFrames && replay.tacticalFrames.length > 0) return replay;
    if (!replay.actionTape || replay.actionTape.variant !== "tactical-fog") return replay;

    const tape = replay.actionTape;
    const sim = createTacticalSimulation(
      replay.seed, replay.tacticalRules, replay.tacticalRulesRevision ?? 1, recordedMapRevision(replay.mapRevision)
    );

    // Group faults by tick (-1 = boot-time init fault)
    const faultsByTick = new Map<number, typeof tape.faults>();
    for (const f of tape.faults) {
      const list = faultsByTick.get(f.tick);
      if (list) list.push(f);
      else faultsByTick.set(f.tick, [f]);
    }

    const bootEvents: TacticalEvent[] = [];
    for (const f of faultsByTick.get(-1) || []) {
      if (f.disqualified) {
        sim.disqualifyTeam(f.team, f.reason, bootEvents);
      } else {
        bootEvents.push({ type: "fault", tick: 0, team: f.team, reason: f.reason, disqualified: false });
      }
    }

    const tacticalFrames = [sim.captureFrame(bootEvents)];

    for (let stepIdx = 0; stepIdx < tape.ticks.length && !sim.done; stepIdx++) {
      const preEvents: TacticalEvent[] = [];
      for (const f of faultsByTick.get(stepIdx) || []) {
        if (f.disqualified) {
          sim.disqualifyTeam(f.team, f.reason, preEvents);
        } else {
          preEvents.push({ type: "fault", tick: stepIdx, team: f.team, reason: f.reason, disqualified: false });
        }
      }

      const row = tape.ticks[stepIdx];
      const act0: TacticalSquadAction = {};
      const act1: TacticalSquadAction = {};
      for (let tankId = 0; tankId < 4; tankId++) {
        const tuple = row[tankId];
        if (!tuple) continue;
        const parsed = {
          drive: tuple[0],
          turn: tuple[1],
          turretTurn: tuple[2],
          fire: tuple[3] === 1
        };
        if (tankId < 2) act0[String(tankId)] = parsed;
        else act1[String(tankId)] = parsed;
      }

      tacticalFrames.push(
        sim.step([Object.keys(act0).length > 0 ? act0 : null, Object.keys(act1).length > 0 ? act1 : null], preEvents)
      );
    }

    return {
      ...replay,
      variant: "tactical-fog",
      tacticalArena: replay.tacticalArena || sim.arena,
      tacticalRules: replay.tacticalRules || sim.rules,
      tacticalFrames
    };
  }

  // Classic Ricochet hydration
  if (replay.frames && replay.frames.length > 0) return replay;
  if (!replay.actionTape || replay.actionTape.variant !== "classic") return replay;

  const tape = replay.actionTape;
  const sim = createClassicSimulation(
    replay.seed,
    replay.participants.map((p) => ({ strategyId: p.strategyId, name: p.name })),
    replay.rules,
    recordedMapRevision(replay.mapRevision)
  );

  const faultsByTick = new Map<number, typeof tape.faults>();
  for (const f of tape.faults) {
    const list = faultsByTick.get(f.tick);
    if (list) list.push(f);
    else faultsByTick.set(f.tick, [f]);
  }

  const bootEvents: MatchEvent[] = [];
  for (const f of faultsByTick.get(-1) || []) {
    if (f.disqualified) {
      sim.disqualifyTank(f.seat, f.reason, bootEvents);
    } else {
      bootEvents.push({ type: "fault", tick: 0, tankId: f.seat, reason: f.reason, disqualified: false });
    }
  }

  const frames = [sim.captureFrame(bootEvents)];

  for (let stepIdx = 0; stepIdx < tape.ticks.length && !sim.done; stepIdx++) {
    const preEvents: MatchEvent[] = [];
    for (const f of faultsByTick.get(stepIdx) || []) {
      if (f.disqualified) {
        sim.disqualifyTank(f.seat, f.reason, preEvents);
      } else {
        preEvents.push({ type: "fault", tick: stepIdx, tankId: f.seat, reason: f.reason, disqualified: false });
      }
    }

    const row = tape.ticks[stepIdx];
    const actions: Array<StrategyAction | null> = row.map((tuple) =>
      tuple ? { drive: tuple[0], turn: tuple[1], fire: tuple[2] === 1 } : null
    );
    frames.push(sim.step(actions, preEvents));
  }

  return {
    ...replay,
    arena: replay.arena || sim.arena,
    rules: replay.rules || sim.rules,
    frames
  };
}
