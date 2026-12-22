# 03 — Movement and dodging

## Short-horizon maneuver search

Every top strategy plans movement the same way: each tick, simulate a set of control sequences for both
tanks over a short horizon against every known shell, score them, and execute only the first tick.

**Candidates** (0.90 winner, horizon 14 ticks):
- 3 drives {−1, 0, 1} × 3 turns {−1, 0, 1}, held constant;
- two-phase versions that switch control after 2, 4, 6, 7 or 8 ticks;
- reversal variants when a shell is close;
- partial speeds (±0.5) and partial turns (±0.52) — one strategy added these "to find dodges under fire";
- last tick's chosen plan, shifted by one tick (keeps plans stable).

**Fallback** when every candidate is hit: a breadth-first search over the 9 controls per tick that keeps
the laterally most extreme states per step, then tries a few drive/turn/switch combinations from them.
Another strategy escalated to 75 "must-miss" sequences and then ~100 pseudo-random two-phase ones.

**Simulation must match the engine:**
- move along the hull at 6.25 px/tick forward or 4.06 px/tick reverse; turn 0.13 × (1 − 0.25|drive|);
- push the centre out to ≥ 17 px from every discovered wall (wall sliding) — a dodge simulator that
  ignores walls "thought it was dodging while sliding along a wall" and lost;
- trace shells with bounces; a hit is centre within 17.5 px of the shell's swept path.

**Cost per candidate** (0.90 winner):
- hit at tick i: `(damage + (lethal ? 2 : 0.15)) × (15000 − 465·i)`, damage from the armor arc the
  shell would strike, +1 if it has bounced;
- near miss: `(25 − gap)²` for gaps under 25 px;
- plus positional terms (see [04](](04-positioning-and-game-plan.md)): desired range band, ally spacing,
  zone burn, wall clearance, staying out of the enemy's sure-hit band.

Cache prefix costs per control: many candidates share their first ticks.

## Dodge before the shot

An enemy can only aim at where you are now. Prefer moves that keep you able to escape the *next* shell
from any enemy gun that is ready:

- compute your own "escape band" (the angles an enemy must hit given your 6 basic controls over 16
  ticks) and penalize moves that shrink it while a ready gun points at you;
- when an enemy gun is aimed at you and ready, reward reversing your drive direction and penalize
  standing still (one winner: −2.8 inside 121 px for a reversal, +1.5 for standing).

## Hull angle

The most important movement finding: winners do not hold a fixed armor angle. A tank can only move along
its hull, so a hull pointing at the enemy has no sideways escape. Angle between hull axis and the
threat's bearing, as used by top strategies:

| Range to threat | Hull angle |
|---|---|
| Inside ~70-110 px with a ready enemy gun | Front plate toward it: 0.26-0.56 rad (a shot that close cannot be dodged, so take it on the front) |
| 80-155 px | 1.1-1.35 rad (63-77°): side exposed, but full sideways drive available |
| Approaching, > 160 px | 0.6-1.1 rad |

- They accept 2-damage side exposure at mid range in exchange for dodge room.
- Against two guns, keep each threat 1.3-2.0 rad off the hull so driving is lateral to both firing
  lines, and penalize positions where the summed distance to both threats is under ~240-290 px.
- Low scorers used fixed angles (35-46°, a ±39° clamp, or permanent broadside orbit) and scored 0.06-0.47.
  One measured that rivals hit it 85 % of the time when it faced them head-on.

## Sure-hit band

Use `strikeRange(yaw)` from [02](](02-fire-control.md#pin-the-unavoidable-range-rule) both ways:
- stay beyond `strikeRange(yourYawToThem) + 9` from any enemy that can fire;
- when attacking, move across the enemy's bow so that *they* fall inside *your* sure-hit range.

## Walls and room to move

- Penalize standing within ~42-52 px of a wall and headings whose forward or reverse travel is blocked
  within ~32 px: walls cut off dodges ("pinned near walls" appears in many losing notes).
- Peek at corners: a sight line offset ~21 px around a corner is engageable while most of the hull stays
  covered.
- Use cover only when it pays: reward breaking the enemy's line of fire when their gun is ready and yours
  is not; otherwise hiding is a cost (you cannot hit what you cannot see).

## Ramming

Mostly a finisher, not a plan:
- ram only with your front (you take 1) into a side or rear (they take 2), when the enemy has 1 HP (≤ 2
  if its side is exposed), within ~70 px;
- or in the last ~130 ticks when out of ammo and not behind on HP;
- otherwise keep closing speed under 75 px/s near enemies (no accidental rams) and never let allies
  overlap (allies ram each other too).

The 0.90 winner never rams; it only keeps out of ram range (62 px / 37 px penalties).

## Pathing

- Build a 12×8 cell graph from discovered walls only (unknown edges are open), BFS to the goal cell, and
  shortcut to the farthest reachable node with a tank-width clearance check.
- After the zone starts shrinking, add a "zone debt" term to path costs so routes stay inside the
  future box.
- A `stuck` timer (e.g. 35 ticks without progress) raises the weight of navigation over other terms.

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v1/references/03-movement-and-dodging.md -->
