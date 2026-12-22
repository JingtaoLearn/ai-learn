# 02 — Fire control: when to fire and where to aim

Every top strategy treats firing as "is there an angle that hits however the target reacts?", not
"is the target in range?". The low scorers fired at anything visible and hit almost nothing.

Measured in iteration notes: top strategies hit 44-75 % of shots at 50-150 px; weak ones hit 0-8 % at
150-300 px, and one weak strategy fired 130 shots from ≥ 180 px without a single hit.

## Shot origin: aim from where you will be

Within a tick the hull and turret move before the shot leaves. Solve the aim from this tick's
post-move position, with the turret angle after the hull carries it:

```js
const hullTurn = turn * 0.13 * (1 - 0.25 * Math.abs(drive));        // rad this tick
const turretAfter = wrap(turretAngle + hullTurn + turretTurn * 0.19);
const muzzle = { x: x + vx*dt + Math.cos(turretAfter) * 19.5, y: ... };
```

Treat `cooldown <= 0.05` (one tick) as ready, so you fire on the tick the cooldown expires. Two weak
strategies lost a tick on every shot by testing `cooldown <= 1e-6`.

## Escape-aware aiming

This is the core technique; every strategy scoring ≥ 0.79 has a version of it.

1. **Enumerate the target's responses.** The target's first tick is blind (it moves simultaneously with
   your shot), so roll it forward with its observed velocity and turn. Then branch into evasions:
   drive ∈ {forward, stop, reverse} × turn ∈ {left, straight, right}, plus partial speed (±0.5),
   delayed stops and mid-flight reversals. Apply wall sliding (centre ≥ 17 px from walls) to every
   path. The 0.90 winner used 64 paths for normal shots and 136 for follow-up shots.
2. **Per path, compute the interval of muzzle angles that hit.** On tick i the shell sweeps the radial
   band `[19.5 + 13.5(i−1), 19.5 + 13.5·i]` from the muzzle. If the target centre is at distance t and
   angle φ from the muzzle, the half-width of hitting angles is
   - `asin(17.5 / t)` if t lies inside the band,
   - otherwise `acos((r² + t² − 17.5²) / (2·r·t))` with r the nearest band edge (no hit if the argument
     is outside [−1, 1]).
   Union the intervals over the ticks of the path (until the shell would hit a wall).
3. **Intersect across paths.** An angle inside every path's interval cannot be dodged. If no angle is
   common to all, weight the paths (likely ones higher) and take the angle with the highest covered
   weight.
4. **Value the shot,** not just the hit chance: Σ over paths of weight × damage (by the armor arc it
   would hit, +1 if bounced), plus a bonus when it would kill; penalize thin margins and long flight.
5. **Fire if value exceeds a price** that rises with range and with your shells already in flight.

Weak versions that lost: 10-15 coarse hypotheses with a fixed "≥ 75 % hit" gate (0.41-0.47); no
response model at all (≤ 0.1).

### Pin: the unavoidable-range rule

A target pointing at you must turn before it can move sideways. The winner's estimate of the range
inside which a 1-tick-reaction target cannot escape (`yaw` = angle between its hull and the line to
you):

```js
// yaw: angle between the target's hull axis and its line to you, in [0, π]. ≈129 px nose-on, ≈79 broadside.
function strikeRange(yaw) {
  return yaw < 0.32 ? 129 - 38 * yaw
       : yaw < 0.68 ? 117 - 61 * (yaw - 0.32)
       : yaw < 1.32 ? 95 - 25 * (yaw - 0.68)
       : 79 + 12 * Math.max(0, yaw - 1.77);
}
```

Inside 158 px it evaluated 9 first moves × 6 evasive replies and fired when the weighted coverage beat
0.35 (0.53 when leading, 0.74 with two of its own shells already flying; almost always inside 81 px).

## Damped lead

Never lead a moving target by the full linear flight time — dodging targets stop or turn, and full lead
overshoots. Used variants: lead time `clamp((d − 58) / 85, 0, 1.65) + 0.6·min(5, ticksSinceSeen)` ticks;
velocity scaled by 0.33-0.65;
`τ(1 − e^(−t/τ))` with τ = 0.6 s. One lineage measured +4-14 percentage points of hit rate from damping.

## Fire permission

Missed shells hold slots for up to 6 s, and a tank with all 3 slots busy is defenceless. Rules that
worked:

- Always fire inside ~80 px, or when the shot is certain.
- With two shells already flying, don't fire beyond ~90 px; keep the last slot for a sure shot (needed
  hit probability ≥ 0.93 in one winner).
- Count a slot as busy only if its shell has > 8 ticks of life left.
- Price example (0.84 strategy): maximum range 218 / 159 / 122 px with 0 / 1 / 2 slots busy; base price
  0.275 / 0.44 / 0.62, + 0.0027 per px beyond 120, + a penalty when ammo < 12.
- Speculative shots at a still target only with ample ammo (> 14), under ~195 px, and at most once per
  ~10-17 s.

Raising thresholds took one lineage from 0.74 to 0.86 ("we fired 263 shots to their 168; 7 of 12 of our
tanks died with empty slots").

## Crossfire

Two guns whose shots together cover all escapes are the strongest weapon in the game; no low scorer had
it, every top strategy did.

- For each candidate angle of gun A, compute the set of target paths it hits (a 64-bit mask over the
  enumerated paths); do the same for gun B; pick the pair whose union covers ≥ 61-64 of 64 paths.
  Alternative: for each angle of A, intersect B's intervals over only the paths A misses.
- Require both guns within ~200 px and both with a clear line.
- **Stagger by flight time** so both shells arrive together: delay the nearer gun by
  `clamp(round(|dA − dB| / 13.5), 2, 5)` ticks. Or fire the far gun first and let the near gun re-solve
  against the dodge it actually sees ("follow-up" with 136 paths, needing all but one covered).
- Recheck the pair against braking, reversal and partial-speed escapes before firing.

Notes from the data: leaders fired 54 same-tick volleys against 22 for the side they beat; another
lineage 39 vs 9.

## Herding with shells already in flight

When computing coverage, down-weight escape paths that a shell already in flight blocks (×0.05-0.13).
The next shot then covers the exits that remain. Also fire at a target visibly swerving from a near
miss (82-179 px) when the new shot covers all but one path.

## Bank shots

A bounced hit does +1 damage; into a side it kills a full-HP tank. Reflect the target across a discovered
wall line and aim at the image (one bounce); for more bounces unfold the 90 px grid. Always verify by
tracing the shell through the discovered walls, and check the trace against your own and your ally's
planned positions. Weight side hits higher (+0.43 in one strategy).

## Safety

Trace your own candidate shell, with bounces, against your ally's planned path and your own; skip your
own tank for the first 4 ticks (the 0.22 s grace). Losers recorded 13-23 self or friendly kills per 100
games before adding this.

## Smoke and blind fire

- Shells pass through smoke. Fire through wreck smoke while your ally still sees the target.
- Return fire at a fresh ping or a dead-reckoned track only when cheap: close (< ~190 px), a bank-shot
  angle, rate-limited. Every shot reveals you (540 px for 2 s or a ping).

## Breaking standoffs

- Shoot a target that has been still for ≥ 6 ticks: its first evasive tick is lost.
- Pair a direct shot with a bank shot one reload longer, so one tank's two shells arrive together.
- Near the end, drop the price so a shot can still land before tick 2400:
  fire freely if `2400 − tick ≤ (d − 22) / 13.5 + 2.45`.

## Turret discipline when not firing

Keep the turret pointed where the next shot will be needed: hold the chosen aim for a few ticks, rotate
toward a planned crossfire angle, or toward the freshest ping or the most likely approach lane.

## Per-enemy learning (optional)

Weight the target's first-move branches by its observed habits (decayed counts of drive transitions,
reversal counts). It helped some strategies; the 0.90 winner used hand-set weights only.

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v1/references/02-fire-control.md -->
