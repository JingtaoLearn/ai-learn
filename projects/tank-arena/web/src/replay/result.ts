import type { MatchReplay } from "../../../src/shared/types";

export interface ResultBanner {
  text: string;
  color: string;
}

const DRAW_COLOR = "#b7b2a6";

/** Classic end banner with the engine's actual reason (`physics.ts` round termination). */
export function classicResult(replay: MatchReplay): ResultBanner {
  const last = replay.frames[replay.frames.length - 1];
  const alive = last ? last.tanks.filter((t) => t.alive).length : 0;
  const winner = replay.winnerSeat !== null ? replay.participants[replay.winnerSeat] : null;
  if (winner) {
    const who = `${winner.name} (${winner.model || "bot"})`;
    return { text: alive >= 2 ? `WINNER: ${who} · most kills at the round limit` : `WINNER: ${who}`, color: winner.color };
  }
  return { text: alive === 0 ? "DRAW — NO TANK SURVIVED" : "DRAW — ROUND LIMIT, KILLS TIED", color: DRAW_COLOR };
}

/** Tactical Fog end banner with the engine's actual reason (`tacticalFog.ts` round termination). */
export function tacticalResult(replay: MatchReplay): ResultBanner {
  const frames = replay.tacticalFrames || [];
  const tanks = frames[frames.length - 1]?.tanks || [];
  const alive = (team: number) => tanks.filter((t) => t.team === team && t.alive);
  const [a0, a1] = [alive(0), alive(1)];
  const winner = replay.winnerSeat !== null ? replay.participants[replay.winnerSeat] : null;
  if (winner) {
    const who = `WINNER: ${winner.name} (${winner.seat === 0 ? "Red" : "Blue"} Squad)`;
    if (a0.length === 0 || a1.length === 0) return { text: who, color: winner.color };
    const hp = (list: typeof a0) => list.reduce((s, t) => s + t.hp, 0);
    const reason = hp(a0) !== hp(a1) ? "more HP" : a0.length !== a1.length ? "more tanks alive" : "more kills";
    return { text: `${who} · ${reason} at the time limit`, color: winner.color };
  }
  return {
    text: a0.length === 0 && a1.length === 0 ? "DRAW — BOTH SQUADS DESTROYED" : "DRAW — TIME LIMIT, HP, TANKS AND KILLS TIED",
    color: DRAW_COLOR
  };
}

/**
 * Browsers rebuild tape replays by re-running today's engine; a mismatch with the stored result means the match
 * was played under different engine code, so what plays is not what happened.
 */
export function replayIntegrity(replay: MatchReplay): string | null {
  if (!replay.actionTape) return null;
  const tactical = replay.variant === "tactical-fog";
  const frames = tactical ? replay.tacticalFrames || [] : replay.frames;
  const last = frames[frames.length - 1];
  if (!last) return null;
  const aliveAtEnd = (seat: number) =>
    tactical ? last.tanks.some((t) => ("team" in t ? t.team === seat : false) && t.alive) : Boolean(last.tanks[seat]?.alive);
  const mismatch = frames.length - 1 !== replay.totalTicks ||
    replay.participants.some((p) => typeof p.alive === "boolean" && aliveAtEnd(p.seat) !== p.alive);
  return mismatch
    ? `This replay was rebuilt with the current engine and does not reproduce the recorded result ` +
      `(${replay.totalTicks} ticks recorded, ${frames.length - 1} replayed). It may not show what happened.`
    : null;
}
