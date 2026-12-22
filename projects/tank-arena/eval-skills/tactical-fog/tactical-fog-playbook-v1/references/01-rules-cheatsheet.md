# 01 — Rules cheat-sheet and what follows from them

The engine shipped in `./reference/` is authoritative; if anything here disagrees with it, trust the
engine. Ticks are 0.05 s.

## Numbers

| Topic | Rule |
|---|---|
| Match | Max 2400 ticks (120 s). 2 tanks per team, 3 HP each |
| Map | 12×8 cells of 90 px = 1080×720. Walls lie on cell edges (90 px segments) plus the border. Maps are random and asymmetric |
| Wall clearance | A tank centre stays ≥ 17 px from any wall line (radius 14 + half the 6 px thickness) |
| Spawns | Team 0 at (45,45) and (45,225); team 1 at (1035,675) and (1035,495) |
| Depots | Radius 34 at (135,135) (team 0 side), (945,585) (team 1 side), and mid (495,315), (585,405). Any tank may reload at any depot |
| Drive | Forward 125 px/s = 6.25 px/tick; reverse ×0.65 = 4.06 px/tick. No acceleration: speed follows `drive` instantly |
| Hull turn | 2.6 rad/s × (1 − 0.25·\|drive\|): 0.13 rad/tick standing, 0.0975 at full drive. A tank only moves along its hull axis |
| Turret | 3.8 rad/s = 0.19 rad/tick relative to the hull, and it also rotates with the hull |
| Firing | Needs cooldown 0, fewer than 3 own shells alive, ammo > 0. Cooldown 0.4 s = 8 ticks. 24 ammo per tank, not shared. A wall within 19.5 px of the muzzle silently blocks the shot |
| Order within a tick | Hull and turret move first, then the shot leaves from the new pose |
| Shell | 270 px/s = 13.5 px/tick, radius 3.5, life 6 s, 3 bounces (dies on the 4th wall contact). Hits a tank whose centre is within 17.5 px of its path. Spawns 19.5 px in front of the turret |
| Self hits | Your own shell can hit you after 0.22 s. Shells and rams hurt allies too |
| Damage | Arc by the shell's incoming direction vs the victim's hull: front ≤ 50°, rear ≥ 130°, side between. Front 1, side 2, rear 3; +1 if the shell has bounced at least once. Capped at remaining HP |
| Ram | Overlap with closing speed ≥ 75 px/s. Each tank takes 1 if struck in its front arc, else 2. Same pair cannot ram again for 0.8 s |
| Depot reload | +1 ammo per 30 consecutive ticks with centre ≤ 34 px from a depot, \|drive\| < 0.05, moved < 0.5 px, `fire` false, ammo < 24. Any break (including `fire: true` when the gun cannot fire) resets progress. Turning hull or turret is allowed |
| Vision | Enemy tanks: 360 px with a clear line. In a bush: 180 px. Within 2 s after it fired: 540 px, bush ignored. Bushes do not block sight; walls and smoke do |
| Enemy shells | Visible within 360 px with a clear line. Their `ownerId` is −1 |
| Discovery (team-shared, permanent) | Cells and bushes/depots within 360 px with a clear line; wall segments when their midpoint is within 405 px with a clear line |
| Smoke | Only from wrecks: a tank killed by shell, ram or zone leaves a 52 px cloud for 10 s. Any sight line touching it is blocked. Shells pass through |
| Sound pings | If the enemy cannot see a shooter when it fires, the enemy gets a `fire` ping at the shooter's position (±20 px jitter), lasting 12 ticks, any range. Rams unseen by a team give it a `ram` ping |
| Zone | From tick 1500 the safe box shrinks linearly to [420,660]×[270,450] (240×180) at tick 2400: x ∈ [420f, 1080−420f], y ∈ [270f, 720−270f], f = (tick−1500)/900. 30 consecutive ticks outside costs 1 HP (counter resets on re-entry and after each burn) |
| Result | All enemy tanks dead = win (both last tanks in the same tick = draw). At tick 2400: higher total HP of living tanks, then more tanks alive, then more kills, else draw. Win 1, draw ½, loss 0 |
| Thinking time | One `decideSquad` call for both tanks. Normalized CPU `ms` occupies ceil(ms/12) ticks. While it runs, both tanks keep the previous `drive`/`turn`, with `turretTurn` 0 and `fire` false. First call of the match is charged ×0.35 |
| Faults | Exception, non-finite number, non-boolean `fire`, or > 500 ms. Three consecutive faults, or > 57.6 s total CPU, or load/`init` > 150 ms disqualify the team (it loses) |

What you see each tick: your tanks in full (incl. `cooldown`, `activeShells`, `ammo`,
`reloadingProgress`, `concealmentBroken`), visible enemies (position, hull, turret, HP, `inBush` — not
their ammo or cooldown), visible shells, smokes, pings, the discovered map, the zone, and `telemetry`
(`lastCpuMs`, `lastThinkTicks`, `totalStalledTicks`, `unitCpuMs`). `memory` persists for the match.

## Arithmetic that matters

### Who can dodge what

A shell must pass ≥ 17.5 px from a tank's centre to miss. Flight time is d/270 s: 0.37 s at 100 px,
0.74 s at 200 px, 1.11 s at 300 px.

- **Hull across the shot line** (target can drive sideways at once): it needs ~3 ticks of driving plus
  ~1 tick to notice. Shots from ≲ 80 px cannot be dodged.
- **Hull pointing at the shooter** (must turn before moving sideways): it needs ~0.4 s. Shots from
  ≲ 130 px cannot be dodged — and while it turns it shows its side.
- **Beyond ~200 px**, an alert target dodges every single shot. Long shots only hit targets that do not
  react, are stalled thinking, are reloading, or are boxed in by walls.
- Two shooters ~90° apart create conflicting escapes: moving off one line moves along the other.
- Consecutive shells from one tank are ≥ 8 ticks = 108 px apart along the path.

### What a hit is worth (3 HP)

| Hit | Front | Side | Rear |
|---|---|---|---|
| Direct | 1 | 2 | 3 (kill) |
| After a bounce | 2 | 3 (kill) | kill |

A bank shot into a side kills a full-HP tank. A tank showing its front to direct fire needs 3 hits.
Ramming an enemy's side with your front costs you 1 and them 2.

### Ammo and reloading

- 24 shells last ≥ 9.6 s of continuous fire. Misses hold slots for up to 6 s, so a missing tank soon
  has no slot free.
- Reload is 1.5 s per shell (9 s for 6, 36 s for 24). A reloading tank cannot move or shoot.
- The two home depots leave the zone around tick 1789; the mid depots stay inside the final box.

### What reveals you

- Firing: enemies within 540 px with a clear line see you for 2 s (even in a bush); otherwise they get
  a ping accurate to ~20 px anywhere on the map. `concealmentBroken` tells you when you are revealed.
- Your shells are visible within 360 px and point back at you. Rams make pings.
- Moving, reloading and sitting in a bush reveal nothing.

### Sight asymmetries

A tank in a bush sees 360 px but is seen only within 180 px — it can watch the 180-360 px band unseen
until it fires. Spotting is team-shared: one tank can spot while the other fires.

### Zone timing

From spawn, the final box is ~380-440 px away in a straight line (paths around walls are longer). A
tank that stays at spawn starts burning around tick 1600. The final box's diagonal is 300 px, under the
360 px sight range: at the end everyone sees everyone unless walls, smoke or a near bush intervene.

### CPU

Each extra 12 ms of a decision is a tick with a frozen turret and no fire, during which an incoming
shell moves 13.5 px. A 60 ms decision reacts to a shell that has moved 67 px.

## Degenerate situations to plan for

1. **Mutual standoff at 190-300 px.** Neither side's shots can hit, and firing reveals the shooter. If
   HP, survivors and kills are equal at tick 2400 the match is a draw. Breakers: the zone squeezes
   everyone into 240×180; bank shots; two-gun crossfire; closing to < 130 px against a tank facing
   you; catching a stalled or reloading enemy.
2. **Sitting on an HP lead.** One point of HP decides a timeout. The leader must still stay inside the
   shrinking zone, so the trailing team must force contact before ~tick 2100.
3. **Both teams camping.** Home corners leave the zone around tick 1600-1790; firing breaks bush cover
   for 2 s; pings give bank-shot targets.
4. **Own goals.** Your bounced shells and your ally's rams hurt you and give the enemy nothing to lose.
5. **Faults.** Three bad outputs in a row lose the match. Sanitize the output.

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v1/references/01-rules-cheatsheet.md -->
