import { describe, expect, it } from "vitest";
import { generateArena, intersectRaySegment, TankSimulation } from "../src/engine/index.js";

describe("2D Ricochet Engine", () => {
  it("generates deterministic symmetric mazes for the same seed", () => {
    const a1 = generateArena(42);
    const a2 = generateArena(42);
    const b = generateArena(99);
    expect(a1.walls).toEqual(a2.walls);
    expect(a1.walls.length).toBeGreaterThan(8);
    expect(a1.walls).not.toEqual(b.walls);
  });

  it("computes exact ray-segment intersection and inward normal", () => {
    const wall = { x1: 100, y1: 0, x2: 100, y2: 200 };
    const hit = intersectRaySegment(50, 80, 100, 0, wall);
    expect(hit).not.toBeNull();
    expect(hit!.t).toBeCloseTo(0.5, 5);
    expect(hit!.hx).toBeCloseTo(100, 5);
    expect(hit!.nx).toBeCloseTo(-1, 5);
    expect(hit!.ny).toBeCloseTo(0, 5);
  });

  it("reflects shells off walls and records bounce events", () => {
    const sim = new TankSimulation(7, [
      { strategyId: "s0", name: "Alpha" },
      { strategyId: "s1", name: "Beta" }
    ]);
    // Place Tank 0 near top wall pointing upward-right so its shell bounces off y=0
    sim.tanks[0].x = 45;
    sim.tanks[0].y = 32;
    sim.tanks[0].angle = -Math.PI / 3;
    sim.tanks[1].x = 840;
    sim.tanks[1].y = 580;

    let sawFire = false;
    let sawBounce = false;
    let reflectedDownward = false;

    for (let t = 0; t < 10; t++) {
      const frame = sim.step([
        { drive: 0, turn: 0, fire: t === 0 },
        { drive: 0, turn: 0, fire: false }
      ]);
      for (const ev of frame.events) {
        if (ev.type === "fire") sawFire = true;
        if (ev.type === "bounce") {
          sawBounce = true;
          if (sim.shells.some((s) => s.bouncesUsed > 0 && s.vy > 0)) {
            reflectedDownward = true;
          }
        }
      }
      if (reflectedDownward) break;
    }

    expect(sawFire).toBe(true);
    expect(sawBounce).toBe(true);
    expect(reflectedDownward).toBe(true);
  });
});
