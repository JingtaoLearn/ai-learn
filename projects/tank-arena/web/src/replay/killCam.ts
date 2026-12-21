import type { MatchReplay, TacticalEvent } from "../../../src/shared/types";
import { sightOf, teamSpots } from "./tacticalSight";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface KillMoment {
  /** Frame index holding the kill event. */
  frame: number;
  /** Where the victim died. */
  x: number;
  y: number;
  victim: number;
  /** Credited tank; null for the safe zone. */
  killer: number | null;
  /** Killer's position at the kill, when it is another tank. */
  killerAt: { x: number; y: number } | null;
  tag: "BANK SHOT" | "SELF-KILL" | "SAFE ZONE" | "RAM" | "FRIENDLY FIRE" | null;
}

/** One slowed, zoomed stretch of a replay; kills close together share one. */
export interface KillCamShot {
  /** Frame where slow motion is fully in. */
  from: number;
  /** Frame after which it eases back out. */
  to: number;
  focus: Rect;
  kills: KillMoment[];
}

export interface KillCamState {
  shot: KillCamShot;
  /** 0 = normal view and speed, 1 = fully slowed and zoomed. */
  weight: number;
}

/** Playback speed at the heart of a kill cam. */
export const KILL_CAM_RATE = 0.3;
const LEAD_S = 0.5;
const HOLD_S = 0.8;
const EASE_IN_S = 0.25;
const EASE_OUT_S = 0.35;
/** World time the last frame is held for, so the final kill's explosion and the zoom-out play out. */
export const EPILOGUE_S = HOLD_S + EASE_OUT_S;
const MAX_ZOOM = 2.4;
const PAD = 110;
/** A killer farther than this from its victim is left out of the shot. */
const PAIR_RANGE = 420;

function smooth(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return c * c * (3 - 2 * c);
}

/** `box` grown to the world's aspect ratio, zoomed in at most MAX_ZOOM and kept inside the world. */
export function fitRect(box: Rect, world: { width: number; height: number }): Rect {
  const aspect = world.width / world.height;
  let w = Math.max(box.w, box.h * aspect, world.width / MAX_ZOOM);
  w = Math.min(w, world.width);
  const h = w / aspect;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const x = Math.max(0, Math.min(world.width - w, cx - w / 2));
  const y = Math.max(0, Math.min(world.height - h, cy - h / 2));
  return { x, y, w, h };
}

function momentBox(m: KillMoment): Rect {
  const pts = [{ x: m.x, y: m.y }];
  if (m.killerAt && Math.hypot(m.killerAt.x - m.x, m.killerAt.y - m.y) <= PAIR_RANGE) pts.push(m.killerAt);
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x = Math.min(...xs) - PAD;
  const y = Math.min(...ys) - PAD;
  return { x, y, w: Math.max(...xs) + PAD - x, h: Math.max(...ys) + PAD - y };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** Shots for the given kills; `dt` is seconds per frame. */
export function planKillCam(moments: KillMoment[], world: { width: number; height: number }, dt: number): KillCamShot[] {
  const lead = LEAD_S / dt;
  const hold = HOLD_S / dt;
  const gap = (EASE_IN_S + EASE_OUT_S) / dt;
  const shots: KillCamShot[] = [];
  for (const m of [...moments].sort((a, b) => a.frame - b.frame)) {
    const from = Math.max(0, m.frame - lead);
    const last = shots[shots.length - 1];
    if (last && from - last.to <= gap) {
      last.to = m.frame + hold;
      last.kills.push(m);
      last.focus = fitRect(union(last.focus, momentBox(m)), world);
    } else {
      shots.push({ from, to: m.frame + hold, focus: fitRect(momentBox(m), world), kills: [m] });
    }
  }
  return shots;
}

/** The shot covering `time` (in frames) and how far into it the view is. */
export function killCamAt(shots: KillCamShot[], time: number, dt: number): KillCamState | null {
  const easeIn = EASE_IN_S / dt;
  const easeOut = EASE_OUT_S / dt;
  for (const shot of shots) {
    if (time < shot.from - easeIn) return null;
    if (time > shot.to + easeOut) continue;
    const weight = time < shot.from
      ? smooth((time - (shot.from - easeIn)) / easeIn)
      : time <= shot.to ? 1 : 1 - smooth((time - shot.to) / easeOut);
    return weight > 0 ? { shot, weight } : null;
  }
  return null;
}

/** Speed after slowing `speed` down by a kill cam of this weight; speeds already below the kill-cam rate stay. */
export function killCamRate(speed: number, weight: number): number {
  return speed * (1 - weight) + Math.min(speed, KILL_CAM_RATE) * weight;
}

/** The part of the world in view, easing from all of it to the shot's focus. */
export function cameraRect(world: { width: number; height: number }, state: KillCamState): Rect {
  const t = state.weight;
  const f = state.shot.focus;
  return { x: f.x * t, y: f.y * t, w: world.width + (f.w - world.width) * t, h: world.height + (f.h - world.height) * t };
}

export function classicKillMoments(replay: MatchReplay): KillMoment[] {
  const out: KillMoment[] = [];
  replay.frames.forEach((f, frame) => {
    for (const ev of f.events) {
      if (ev.type !== "kill") continue;
      const zone = ev.cause === "zone";
      const killer = zone ? null : ev.killerId;
      const k = killer !== null && killer !== ev.victimId ? f.tanks.find((t) => t.id === killer) : undefined;
      out.push({
        frame,
        x: ev.x,
        y: ev.y,
        victim: ev.victimId,
        killer,
        killerAt: k ? { x: k.x, y: k.y } : null,
        tag: zone ? "SAFE ZONE" : ev.selfKill ? "SELF-KILL" : ev.ricochet ? "BANK SHOT" : null
      });
    }
  });
  return out;
}

/** Tactical Fog kills; with a team's perspective, only those it knew of (`knows(frame, event)`). */
export function tacticalKillMoments(
  replay: MatchReplay,
  team: number | null,
  knows: (frame: number, ev: TacticalEvent) => boolean
): KillMoment[] {
  const frames = replay.tacticalFrames || [];
  const sight = sightOf(replay);
  const teamOf = new Map((frames[0]?.tanks || []).map((t) => [t.id, t.team]));
  const out: KillMoment[] = [];
  frames.forEach((f, frame) => {
    for (const ev of f.events) {
      if (ev.type !== "kill") continue;
      if (team !== null && !knows(frame, ev)) continue;
      // A team's view names and frames the killer, and says how it killed, only if that team had it in sight.
      const id = ev.cause === "zone" ? null : ev.killerId;
      const seen = id !== null && (team === null || teamOf.get(id) === team || teamSpots(sight, f, team, id) ||
        (frame > 0 && teamSpots(sight, frames[frame - 1], team, id)));
      const k = seen && id !== ev.victimId ? f.tanks.find((t) => t.id === id) : undefined;
      out.push({
        frame,
        x: ev.x,
        y: ev.y,
        victim: ev.victimId,
        killer: seen ? id : null,
        killerAt: k ? { x: k.x, y: k.y } : null,
        tag: ev.cause === "zone" ? "SAFE ZONE" : !seen ? null : ev.selfKill ? "SELF-KILL"
          : ev.friendlyFire ? "FRIENDLY FIRE" : ev.cause === "ram" ? "RAM" : ev.ricochet ? "BANK SHOT" : null
      });
    }
  });
  return out;
}
