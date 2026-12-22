# 04 — Positioning and game plan

## Engagement distance

The single strongest positional variable. Losers sat at 165-430 px and traded shots that could always
be dodged; winners fight at 80-130 px, where shots land.

Desired range used by top strategies:

| Situation | Desired range |
|---|---|
| Normal, both guns available | 86-127 px |
| Pressing, or the enemy's gun is down (all 3 shells flying, just fired, turret turned away, out of ammo) | 55-85 px |
| Your own gun is down (slots busy, reloading) | 138-155 px |
| Alone against two, or a second enemy close without support | 122-175 px |
| Protecting an HP lead | 155-190 px |
| Low ammo (< 3) | ~154 px |

- Close in when their gun is down; open up when yours is.
- Add ~10 px when two of your own shells are in flight.
- The best non-Astra strategy gained +0.18 just by rushing to ~90 px and refusing shots beyond 150 px.
- Range and aggression behave like rock-paper-scissors among strong strategies: a heavy slot penalty
  "helped against rushers but made it passive against mid-range shooters". Test against both styles.

## Formation

- Keep the two tanks 90-180 px apart (the 0.90 winner: 128-179, 143 when converging on one target).
  Hard penalty under ~30 px (ally ram) and for any first-tick ally collision.
- Losing notes: "ally spacing at contact 226 px vs the leader's 77"; "19 of 20 losses began with an
  isolated tank caught 2v1"; "the pair split and fired just once".
- Seek angular separation up to ~90° as seen from the target (crossfire geometry), and stay out of your
  ally's line of fire.
- Plan the more exposed tank first; plan the other around its predicted path.
- In the opening, slow the lead tank so the rear gun catches up.

## Focus fire

Pick one joint target for both tanks (prefer: visible, low HP, close to both, in a crossfire position,
recently seen) and keep it unless another enemy becomes much more dangerous. Two guns on one tank win the
2v1 that decides most games.

## Opening and search

- Move to your own side of the centre in two lanes ~90 px apart (the 0.90 winner targeted about
  (540 ∓ 84-100, 360 ± 45) for the first 320 ticks). Do not castle at spawn (a castle opener scored 0.06).
- With no contact: patrol a small loop of points around the centre, changing point every ~125-210 ticks,
  with per-tank offsets so the pair covers two lanes. Prefer cells with open sight lines toward the enemy
  side; avoid recently visited cells.
- Chase cues: a fresh fire ping (< 70 ticks, > 225 px away); a recent sighting if your side is behind;
  regroup when your ally is > 200 px away.
- Probe undiscovered mid depots when quiet and well supplied.

## Depots

- Refill when ammo ≤ 9 (hysteresis: stop at ≥ 17); stop refilling after ~tick 2170.
- Top up opportunistically only at the mid depots and only when no enemy is within ~150 px and your ally
  is not on the same pad.
- Never fire or move while reloading (it resets progress); turning the turret is fine, so keep it aimed.
- Skip depots that will be outside the zone within ~180 ticks.
- A tank on a pad for 7+ ticks is a still target — punish enemy pad campers with a speculative shot.

## Zone

- Simulate the burn counter inside the movement search: being outside costs nothing until 30 ticks
  accumulate, and the counter resets on re-entry. Ignore the zone when a burn cannot complete before
  tick 2400.
- Bias toward the centre all game; strengthen the bias as time passes. After the shrink starts, route
  with a zone-debt term and clamp posts to the future box.
- A leading tank may sit just outside (≤ ~12 px) late if the burn cannot complete — "use zone grace to
  defend a lead".

## Score and endgame

The result at tick 2400 is total HP first, so every point counts.

- Ignore an early lead: keep two-gun pressure until roughly tick 1150-1640.
- Protect a lead: back off to ~155-190 px, prefer cells out of the enemies' recent sight lines, keep the
  front toward the likely approach, keep slots free.
- When behind: shrink desired range over time (≈ 96 px after tick 2130, 75 after 2260, 55 after 2350);
  after ~2315 drive to the enemy's last known position even without sight. One strategy pushed in
  periodic waves (129 ticks every 291) once behind.
- In the last ticks, fire anything that can still land.

## One tank left

- Against two: stay at 122-175 px, keep both threats lateral to your hull, avoid positions where both can
  see you, use walls to fight one at a time.
- Two against one with an HP advantage: push and crossfire.

## Breaking standoffs

Long mutual standoffs (both teams visible at 190-300 px, nobody firing or moving) waste the clock and end
in draws or HP coin flips. Break them deliberately:

- if there is no HP lead, contact was recent, and no HP has changed for ~120 ticks: one tank (alternate
  every ~90 ticks) flanks to 100-130 px while the other guards;
- probe still targets with cheap shots; pair a direct and a bank shot;
- avoid planners that freeze when every option looks risky (one froze tanks mid-brawl for 20+ ticks
  because it treated friendly shells as threats).

Sun Tzu's "engage with the orthodox, win with the unorthodox" and "ground" read the same ideas from
another angle: [09](09-sun-tzu-applied.md#6-orthodox-and-unorthodox-forces) and
[09](09-sun-tzu-applied.md#8-ground).

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v2/references/04-positioning-and-game-plan.md -->
