# 05 — Information under fog

You see enemies only within sight, and you never see their ammo or cooldown. The top four current-rules
strategies all rebuild the hidden state from four sources: tracks, shells, pings and wreck smoke. This
is "know the enemy" in Sun Tzu's terms; [09](09-sun-tzu-applied.md#3-know-the-enemy-and-know-yourself)
ties these states to when to strike.

## Memory layout

`memory` persists for the match; the `state` you receive is a fresh object every tick. Initialize lazily
on the first tick and keep:

- `enemy[id]`: track per enemy tank (enemy ids are fixed: `2 − 2·team` and `3 − 2·team`);
- `shells[aliasId]`: shells you saw, including ones that left sight ("ghosts");
- `wrecks[smokeId]`: smokes already processed;
- `hp[4]`: last known HP of every tank;
- `ping`, `echoes`: recent pings;
- commitments that span ticks: planned volleys, held aim, current mode and its start tick.

## Enemy tracks

- Velocity by finite differences only if the previous sighting is ≤ 3-4 ticks old; otherwise assume 0.
  Never extrapolate stale velocity.
- Useful features: turn rate, a "smooth" counter (ticks without speed change, capped at ~12), a "rush"
  score (decays ×0.87, grows when closing faster than ~3.7 px/tick), reversal count, a velocity EMA.
- Ageing: only a track seen this tick is a live target. Dead-reckon a lost track for a few ticks at
  reduced speed (≈ 0.76 v for min(8, age + 4) ticks, with wall sliding) and **use the prediction only if
  that point is not currently visible** — if you should see it there and don't, it isn't there.
  Confidence decays like `1 / (1 + 0.12·age)`.

## Shell attribution and ammo ledger

Enemy shells carry `ownerId: −1`. Attribute them yourself:

```js
// For a newly seen enemy shell of age a ticks (a = round((shellTtl − ttl) / dt)) with bouncesLeft === 3:
const muzzle = { x: s.x - s.vx*dt*(a + 19.5/13.5), y: s.y - s.vy*dt*(a + 19.5/13.5) };
// candidate shooters: tracks within 19 + 6.5·(a + trackAge) px of the muzzle,
// excluding any enemy already credited with a shot in the last 8 ticks (cooldown) — this separates the two guns.
```

- For bounced shells, fall back to the nearest track within ~0.32 × distance.
- A back-projected muzzle is a better position fix than a ping; use it to refresh the track.
- Per enemy, keep: shots fired, shells alive (count as busy if > 8 ticks of life left), last fire tick.
- Derived states the winner acts on:
  - **locked**: 3 shells busy → its gun is down → close to ~59 px;
  - **window**: it fired within the last 4 ticks, or its turret points > 1.14 rad away;
  - **committed**: ≥ 2 shells busy or > 19 shots fired;
  - **bare**: ≥ 24 shots fired and quiet for 45 ticks → assume empty → push.
- Correct the ledger for reloading: −1 shot per 30 stationary ticks seen on a pad; after an unseen gap
  > 45 ticks near a pad, subtract floor(gap / 30).

Strategies written for the old rules indexed enemy data by `ownerId` and broke when it became −1
(crashes, phantom enemies, an ammo ledger that never triggers). Never index anything by an enemy
shell's `ownerId`.

## Ghost shells

When a shell leaves sight, keep propagating it with exact bounces through discovered walls for up to
~50 ticks, and include it in dodge planning while it is fresh (< ~25 ticks). Delete it when its predicted
position should be visible and isn't.

## Sound pings

- A fire ping means none of your tanks had a clear line to the shooter within 540 px: a wall or smoke
  was in the way, or it was farther than 540 px. A bush does not hide a tank that fires.
- Smooth jitter: a new ping within 19 ticks and 32 px of the previous one becomes 0.66·new + 0.34·old.
- Treat a fire ping that has a clear line to one of your tanks within ~390 px as a soft incoming threat
  for ~30 ticks, until a shell born on that tick appears.
- Snap a track to a ping newer than its last sighting within ~90 px; a ping with no nearby track is a
  low-confidence phantom (`0.53 / (1 + 0.1·age)`).
- Point an idle turret at the freshest ping (< 100 ticks).

## Kills and HP from wreck smoke

There is no kill event. A new smoke is born at tick `T − (10 − ttl)·20`.
- Skip smokes within ~9 px of your own dead tank.
- The victim is the nearest enemy track last seen before the birth tick within `6.5·age + 8` px (other
  strategies: `min(75, 12 + 7·Δ)` or 70 px). Set its HP to 0 and delete the track.
- Feed the result into your HP-lead calculation. A wrong match (choosing a phantom, or a stale track)
  overstates your lead and flips you into a passive mode; when both enemies are unseen, prefer "unknown"
  over a guess.
- Visible enemies show their HP; update `hp[]` whenever seen. Enemies burning in the zone out of sight
  lose HP you will not see.

## Map from discovered walls

- `discoveredWalls` only grows: process new indices only.
- Keep: axis-aligned segments; a coarse touch grid (e.g. 30 px) for fast wall sliding; per-cell lists of
  nearby walls (within ~100 px); the 96-cell BFS graph, rebuilt only when the wall count changes. Add the
  four border walls up front.
- Treat unknown space as open, and never mirror walls — maps are asymmetric.
- `exploredCells` per cell helps route toward unexplored areas.

## Concealment discipline

- Don't fire from a bush at targets beyond ~180 px unless you are already revealed
  (`concealmentBroken`): the shot breaks your cover for 2 s.
- Speculative fire at ghosts reveals you (540 px or a ping) and gives the enemy your position; weak
  strategies lost games this way.

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v2/references/05-information-under-fog.md -->
