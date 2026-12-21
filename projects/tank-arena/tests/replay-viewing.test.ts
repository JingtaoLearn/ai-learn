import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { compactReplayForStorage, hydrateMatchReplay } from "../src/engine/hydrateReplay";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner";
import type { MatchReplay, ReplayFrame, StrategyRecord, TacticalReplayFrame } from "../src/shared/types";
import { ArenaCanvas } from "../web/src/components/ArenaCanvas";
import { cameraRect, KILL_CAM_RATE, killCamAt, killCamRate, planKillCam, tacticalKillMoments, type KillMoment } from "../web/src/replay/killCam";
import { classicResult, replayIntegrity, tacticalResult } from "../web/src/replay/result";
import { shellsBetween, shellTrail } from "../web/src/replay/shellPath";
import { classicCues, tacticalCues } from "../web/src/replay/soundCues";
import { stallLookup } from "../web/src/replay/stalls";
import { sightOf, teamKnowsEvent, teamOfTanks, teamSeesPoint, wallDiscoveryFrames } from "../web/src/replay/tacticalSight";
import { traceWalls, wallJoints } from "../web/src/replay/wallShape";

const WORLD = { width: 900, height: 630 };
const DT = 0.05;
const kill = (frame: number, x: number, y: number, killerAt: KillMoment["killerAt"] = null): KillMoment => ({
  frame, x, y, victim: 1, killer: 0, killerAt, tag: null
});

it("slows down and zooms in around each kill, merging kills close together", () => {
  const shots = planKillCam([kill(100, 450, 300), kill(110, 300, 200), kill(1000, 50, 40)], WORLD, DT);
  expect(shots).toHaveLength(2);
  expect(shots[0].kills).toHaveLength(2);
  for (const { focus } of shots) {
    expect(focus.w / focus.h).toBeCloseTo(WORLD.width / WORLD.height, 6);
    expect(focus.w).toBeGreaterThanOrEqual(WORLD.width / 2.4 - 1e-9);
    expect(focus.x).toBeGreaterThanOrEqual(0);
    expect(focus.y).toBeGreaterThanOrEqual(0);
    expect(focus.x + focus.w).toBeLessThanOrEqual(WORLD.width + 1e-9);
    expect(focus.y + focus.h).toBeLessThanOrEqual(WORLD.height + 1e-9);
  }
  // A killer in range is kept in the shot.
  const [pair] = planKillCam([kill(500, 300, 300, { x: 600, y: 300 })], WORLD, DT);
  expect(pair.focus.x).toBeLessThan(300);
  expect(pair.focus.x + pair.focus.w).toBeGreaterThan(600);

  const [far] = shots.slice(1);
  expect(killCamAt(shots, 900, DT)).toBeNull();
  expect(killCamAt(shots, 1000, DT)?.weight).toBe(1);
  expect(killCamAt(shots, 1000, DT)?.shot).toBe(far);
  expect(killCamAt(shots, far.to + 100, DT)).toBeNull();
  const easing = killCamAt(shots, far.from - 2, DT)!.weight;
  expect(easing).toBeGreaterThan(0);
  expect(easing).toBeLessThan(1);

  expect(killCamRate(1, 1)).toBe(KILL_CAM_RATE);
  expect(killCamRate(4, 0)).toBe(4);
  expect(killCamRate(0.25, 1)).toBe(0.25);
  expect(cameraRect(WORLD, { shot: far, weight: 0 })).toEqual({ x: 0, y: 0, w: 900, h: 630 });
  expect(cameraRect(WORLD, { shot: far, weight: 1 })).toEqual(far.focus);
});

const classicFrame = (tick: number, extra: Partial<ReplayFrame> = {}): ReplayFrame => ({
  tick,
  tanks: [
    { id: 0, x: 100, y: 100, angle: 0, alive: true, cooldown: 0 },
    { id: 1, x: 700, y: 400, angle: 0, alive: true, cooldown: 0 }
  ],
  shells: [],
  events: [],
  ...extra
});

it("plays a sound for each event crossed in playback, never for frames skipped before it", () => {
  const frames = [
    classicFrame(0),
    classicFrame(1, { events: [{ type: "fire", tick: 0, tankId: 0, shellId: 1, x: 120, y: 100 }] }),
    classicFrame(2, { events: [{ type: "bounce", tick: 1, shellId: 1, ownerId: 0, x: 130, y: 100, bouncesLeft: 2 }] }),
    classicFrame(3, {
      safeZone: { minX: 0, minY: 0, maxX: 900, maxY: 630 },
      events: [{ type: "fault", tick: 2, tankId: 1, reason: "Decision timed out", disqualified: true }]
    })
  ];
  const replay = { frames, arena: WORLD, outcome: "win" } as unknown as MatchReplay;
  expect(classicCues(replay, 0, 3).map((c) => c.kind)).toEqual(["fire", "bounce", "zone", "dq"]);
  expect(classicCues(replay, 1.5, 2.9).map((c) => c.kind)).toEqual(["bounce"]);
  expect(classicCues(replay, 2, 2)).toEqual([]);
});

const tacticalFrame = (tick: number, extra: Partial<TacticalReplayFrame> = {}): TacticalReplayFrame => ({
  tick,
  tanks: [
    { id: 0, team: 0, x: 100, y: 100, hullAngle: 0, turretAngle: 0, hp: 3, ammo: 20, reloadingProgress: 0, alive: true, inBush: false },
    { id: 2, team: 1, x: 300, y: 100, hullAngle: 0, turretAngle: 0, hp: 3, ammo: 20, reloadingProgress: 0, alive: true, inBush: false },
    { id: 3, team: 1, x: 1000, y: 650, hullAngle: 0, turretAngle: 0, hp: 3, ammo: 20, reloadingProgress: 0, alive: true, inBush: false }
  ],
  shells: [],
  smokes: [],
  safeZone: { minX: 0, minY: 0, maxX: 1080, maxY: 720 },
  soundPings: [],
  exploredCells: [[], []],
  visibleCells: [[], []],
  spotted: [[2], [0]],
  spottedShells: [[], []],
  events: [],
  ...extra
});

function tacticalReplay(frames: TacticalReplayFrame[], walls: MatchReplay["arena"]["walls"] = []): MatchReplay {
  return {
    variant: "tactical-fog",
    tacticalArena: { width: 1080, height: 720, cols: 12, rows: 8, cellSize: 90, walls, bushes: [], depots: [] },
    tacticalRules: { visionRadius: 360, dt: DT },
    tacticalRulesRevision: 2,
    tacticalFrames: frames
  } as unknown as MatchReplay;
}

it("gives a team's view only the sounds and kills that team knew of", () => {
  // Blue T3 kills its own T2 in Red's sight; the wreck smoke appears in that step, right on the kill point.
  const killed = tacticalFrame(2, {
    tanks: tacticalFrame(2).tanks.map((t) => (t.id === 2 ? { ...t, alive: false, hp: 0 } : t)),
    smokes: [{ id: 1, x: 300, y: 100, radius: 52, ttl: 10 }],
    spotted: [[], [0]],
    events: [{ type: "kill", tick: 1, killerId: 3, victimId: 2, cause: "shell", selfKill: false, friendlyFire: true, ricochet: true, x: 300, y: 100 }]
  });
  const frames = [
    tacticalFrame(0),
    tacticalFrame(1, {
      spotted: [[], [0]],
      events: [
        { type: "fire", tick: 0, tankId: 3, team: 1, shellId: 7, x: 1000, y: 650 },
        { type: "reload", tick: 0, tankId: 2, ammo: 21, x: 300, y: 100 }
      ],
      soundPings: [{ x: 990, y: 640, tick: 0, kind: "fire", targetTeam: 0 }]
    }),
    killed
  ];
  const replay = tacticalReplay(frames);
  const sight = sightOf(replay);
  const teamOf = teamOfTanks(replay);
  const knows = (fi: number, ev: TacticalReplayFrame["events"][number]) => teamKnowsEvent(sight, frames, fi, ev, 0, teamOf);

  // Red hears the far shot only as a ping, never learns of Blue's reload, and sees the kill from the frame before.
  expect(tacticalCues(replay, 0, 2, 0, knows).map((c) => c.kind)).toEqual(["heardFire", "kill"]);
  expect(teamSeesPoint(sight, killed, 0, 300, 100)).toBe(false);
  expect(tacticalCues(replay, 0, 2, null, knows).map((c) => c.kind)).toEqual(["fire", "reload", "kill"]);
  // Red never had the killer in sight, so its kill cam neither names nor frames it nor says how it killed; Blue
  // and the full map do.
  expect(tacticalKillMoments(replay, 0, knows)[0]).toMatchObject({ victim: 2, killer: null, killerAt: null, tag: null });
  const blueKnows = (fi: number, ev: TacticalReplayFrame["events"][number]) => teamKnowsEvent(sight, frames, fi, ev, 1, teamOf);
  expect(tacticalKillMoments(replay, 1, blueKnows)[0]).toMatchObject({ killer: 3, tag: "FRIENDLY FIRE" });
  expect(tacticalKillMoments(replay, null, knows)[0]).toMatchObject({ killer: 3, killerAt: { x: 1000, y: 650 }, tag: "FRIENDLY FIRE" });
});

it("judges replays stored before spotted lists by the cells each team saw", () => {
  // Blue T2 at (300, 100) is in cell 15 of the 12-column map.
  const fire = { type: "fire" as const, tick: 0, tankId: 2, team: 1, shellId: 7, x: 320, y: 100 };
  const stored = (visible: number[]) => [0, 1].map((tick) =>
    tacticalFrame(tick, { spotted: undefined, spottedShells: undefined, visibleCells: [visible, []], events: tick ? [fire] : [] }));
  for (const [visible, known] of [[[15], true], [[], false]] as const) {
    const frames = stored([...visible]);
    const replay = tacticalReplay(frames);
    expect(teamKnowsEvent(sightOf(replay), frames, 1, fire, 0, teamOfTanks(replay))).toBe(known);
  }
});

it("moves shells through their wall bounces and ends one gone after a bounce where it hit", () => {
  const wall = { x1: 20, y1: 0, x2: 20, y2: 100 };
  const shell = (x: number, vx: number) => ({ id: 1, x, y: 50, vx, vy: 0 });
  const bounce = { type: "bounce", shellId: 1, x: 20, y: 50 };
  // 13.5 px a step: 10 px to the wall, 3.5 px back. A straight line between the frames would turn 3.5 px short.
  const at = (alpha: number) => shellsBetween([shell(10, 270)], [shell(16.5, -270)], alpha, DT, [wall], [], 17.5, [bounce])[0];
  expect(at(10 / 13.5).x).toBeCloseTo(20, 6);
  expect(at(12 / 13.5)).toMatchObject({ y: 50, via: [{ x: 20, y: 50 }] });
  expect(at(12 / 13.5).x).toBeCloseTo(18, 6);
  expect(at(0.5).via).toEqual([]);
  // Gone in the step without a bounce: it stops at the wall.
  expect(shellsBetween([shell(10, 270)], [], 1, DT, [wall], [], 17.5)[0].x).toBeCloseTo(20, 6);
  // Gone after a bounce: back off the wall, 0.25 px off its face, into a tank whose reach ends at x = 13.
  const [gone] = shellsBetween([shell(14, 270)], [], 1, DT, [wall], [{ x: 11, y: 50 }], 2, [bounce]);
  expect(gone).toMatchObject({ y: 50, via: [{ x: 20, y: 50 }] });
  expect(gone.x).toBeCloseTo(13, 6);

  // The tracer bends at the bounce, but only where the team saw the shell on both sides of it.
  const frames = [
    { shells: [shell(4, 270)], events: [] },
    { shells: [shell(17.5, 270)], events: [] },
    { shells: [shell(11, -270)], events: [bounce] }
  ];
  const head = { ...shell(5, -270), via: [] };
  expect(shellTrail(frames, -3, 2, head)).toEqual([{ x: 4, y: 50 }, { x: 17.5, y: 50 }, { x: 20, y: 50 }, { x: 11, y: 50 }, { x: 5, y: 50 }]);
  expect(shellTrail(frames, 0, 2, head, (f) => f !== frames[1])).toEqual([{ x: 4, y: 50 }, { x: 11, y: 50 }, { x: 5, y: 50 }]);
});

it("ends walls flat where shells stop hitting them and rounds them only where walls meet", () => {
  const walls = [
    { x1: 0, y1: 0, x2: 90, y2: 0 },
    { x1: 90, y1: 0, x2: 90, y2: 90 },
    { x1: 200, y1: 50, x2: 290, y2: 50 }
  ];
  expect(wallJoints(walls)).toEqual([{ x: 90, y: 0 }]);
  const pieces: Array<Array<[number, number]>> = [];
  const arcs: Array<{ x: number; y: number; r: number; ccw: boolean }> = [];
  traceWalls({
    moveTo: (x, y) => void pieces.push([[x, y]]),
    lineTo: (x, y) => void pieces[pieces.length - 1].push([x, y]),
    arc: (x, y, r, _a, _b, ccw) => void arcs.push({ x, y, r, ccw: Boolean(ccw) }),
    closePath: () => undefined
  }, walls, wallJoints(walls), 3.75);
  const quads = pieces.filter((p) => p.length === 4);
  expect(quads).toHaveLength(3);
  // The free wall covers exactly its segment, 3.75 px either side: nothing past its ends.
  const xs = quads[2].map(([x]) => x);
  const ys = quads[2].map(([, y]) => y);
  expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([200, 290, 46.25, 53.75]);
  expect(arcs).toEqual([{ x: 90, y: 0, r: 3.75, ccw: false }]);
  // Same winding as the clockwise arcs, so one nonzero fill paints the union once.
  const area = (p: Array<[number, number]>) => p.reduce((s, [x, y], i) => s + x * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * y, 0);
  for (const q of quads) expect(area(q)).toBeGreaterThan(0);
});

it("discovers walls by the engine's rule: midpoint in range and in line of sight", () => {
  const near = { x1: 150, y1: 40, x2: 150, y2: 60 };
  const hidden = { x1: 170, y1: 90, x2: 170, y2: 110 };
  const far = { x1: 800, y1: 400, x2: 800, y2: 500 };
  const blocker = { x1: 160, y1: 0, x2: 160, y2: 200 };
  const replay = tacticalReplay([tacticalFrame(0)], [near, hidden, far, blocker]);
  const [red] = wallDiscoveryFrames(replay);
  expect(red).toEqual([0, Infinity, Infinity, 0]);
});

it("records the ticks a slow strategy coasted and finds them again for the replay", () => {
  const stalls = stallLookup({ participants: [{ stalledTicks: 3 }], actionTape: { stalls: [[0, 5, 2], [0, 9, 1]] } } as unknown as MatchReplay);
  expect(stalls.recorded).toBe(true);
  expect([4, 5, 6, 7, 9, 10].map((step) => stalls.coasting(0, step))).toEqual([false, true, true, false, true, false]);
  expect(stalls.coasting(1, 5)).toBe(false);
  expect(stallLookup({ participants: [{ stalledTicks: 3 }], actionTape: {} } as unknown as MatchReplay).recorded).toBe(false);
});

it("names the real reason a match ended", () => {
  const p = [
    { seat: 0, name: "Alpha", model: "m1", color: "#ff0000" },
    { seat: 1, name: "Beta", model: "", color: "#0000ff" }
  ];
  const ending = (alive: boolean[], winnerSeat: number | null) => ({
    participants: p,
    winnerSeat,
    frames: [classicFrame(9, { tanks: alive.map((a, id) => ({ id, x: 0, y: 0, angle: 0, alive: a, cooldown: 0 })) })]
  }) as unknown as MatchReplay;
  expect(classicResult(ending([true, false], 0)).text).toBe("WINNER: Alpha (m1)");
  expect(classicResult(ending([true, true], 1)).text).toBe("WINNER: Beta (bot) · most kills at the round limit");
  expect(classicResult(ending([false, false], null)).text).toBe("DRAW — NO TANK SURVIVED");
  expect(classicResult(ending([true, true], null)).text).toBe("DRAW — ROUND LIMIT, KILLS TIED");

  const squads = (hp: number[], winnerSeat: number | null) => ({
    participants: p,
    winnerSeat,
    tacticalFrames: [{ tanks: hp.map((h, id) => ({ id, team: id < 2 ? 0 : 1, hp: h, alive: h > 0 })) }]
  }) as unknown as MatchReplay;
  expect(tacticalResult(squads([3, 1, 0, 0], 0)).text).toBe("WINNER: Alpha (Red Squad)");
  expect(tacticalResult(squads([3, 1, 2, 1], 0)).text).toBe("WINNER: Alpha (Red Squad) · more HP at the time limit");
  expect(tacticalResult(squads([3, 0, 2, 1], 1)).text).toBe("WINNER: Beta (Blue Squad) · more tanks alive at the time limit");
  expect(tacticalResult(squads([0, 0, 0, 0], null)).text).toBe("DRAW — BOTH SQUADS DESTROYED");
});

it("warns when a rebuilt replay no longer reproduces its recorded result", () => {
  const bot = (id: string) => ({
    id, name: id, codeHash: `drive-${id}`, code: "function decide(s){ return { drive: 1, turn: 0.4, fire: s.tick % 25 === 0 } }"
  } as StrategyRecord);
  const { replay } = executeMatchInProcess([bot("a"), bot("b")], 101, 240);
  const stored = compactReplayForStorage(replay);
  expect(replayIntegrity(hydrateMatchReplay(stored))).toBeNull();
  expect(replayIntegrity(hydrateMatchReplay({ ...stored, totalTicks: stored.totalTicks + 7 }))).toMatch(/does not reproduce/);
});

it("starts replays with sound and the kill cam on", () => {
  const replay = {
    seed: 1, totalTicks: 1, participants: [{ seat: 0, name: "A", color: "#fff" }], rules: { dt: DT }, arena: WORLD,
    winnerSeat: null, winnerStrategyId: null, outcome: "draw", frames: [classicFrame(0)]
  } as unknown as MatchReplay;
  const html = renderToStaticMarkup(createElement(ArenaCanvas, { replay }));
  expect(html).toMatch(/<input type="checkbox" checked=""\/>Sound/);
  expect(html).toMatch(/<input type="checkbox" checked=""\/>Kill cam/);
});
