# 07 — Pitfalls: what the 0.06-0.47 strategies did

Each item cost real games in the final evaluations. Check your strategy against all of them.

## Firing

- **Long-range fire.** Firing at visible targets out to 300-820 px. Measured hit rates at 180-330 px:
  0-6 %. Every miss holds a shell slot for up to 6 s; one parent had all three slots busy on 170 of 181
  tank-ticks, the champion on 26. In another, 7 of 12 tanks died with full slots.
- **No response model.** Firing whenever the turret is aligned, or at a single linear-lead point.
- **Full linear lead.** Overshoots dodging targets.
- **Random lead jitter** in place of coverage ("alternating-lead volleys" were rejected in A/B tests).
- **Gate too strict, no close-range fallback.** A parent "died at 80-170 px with perfect aim but never
  firing"; adding free fire under 120 px took it from 0.32 to 0.40.
- **Coarse hypothesis sets** (10-15) with a fixed probability threshold: stuck at 0.41-0.47.
- **Cooldown read one tick late** (`cooldown <= 1e-6`), losing a tick per shot.
- **Ghost shots** at tracks up to 8 ticks old: each reveals you (540 px for 2 s, or a ping).
- **Self and friendly fire:** 13-23 own kills per 100 games before shots were traced against allies.

## Movement and positioning

- **Fixed stance angles:** hull 35-46° to the threat, a ±39° clamp, or permanent perpendicular orbit.
  Facing head-on: "rivals hit us 85 % of the time".
- **Dodge simulation without walls.**
- **Engagement band too far:** 165-330 px rings, kiting to 255-430 px.
- **Castling at spawn** (scored 0.06) and **bush camping** ("executed point-blank while holding still in
  a bush").
- **Splitting the pair:** 226 px spacing at contact; isolated tanks caught 2v1.
- **Frozen planner:** treating friendly shells as threats froze tanks for 20+ ticks mid-brawl.
- **Fighting with a wall at your back:** no room to dodge.

## Information

- **Shell attribution by current position** (nearest track to where the shell is now) instead of
  back-projection to the muzzle.
- **Kill inference too narrow** (requires HP ≤ 2, fresh smoke, last seen within 40 px): misses one-hit
  rear kills and moving victims, so the strategy never knows it is ahead.
- **Ghost targets used for 260 ticks** without propagation or negative-information pruning.
- **Indexing by enemy shell `ownerId`**, or **assuming a map seed or symmetric maps**: these broke when
  the rules changed (crashes, a fixed wrong map, phantom walls). Use only what the state gives you.

## Engineering

- **CPU stalls** from unbounded searches, per-tick allocation, or rebuilding the whole map each tick.
- **Faults:** NaN outputs, non-boolean `fire`, uncaught exceptions on rare states (no visible enemy, one
  tank left).

## Process

- **Shipping on weak evidence:** a child at ~50 % against its parent, or a 95-100 % record against
  built-ins (one such strategy scored 0.06), predicts nothing.
- **Many games, little diagnosis:** running 60-190 games per comparison without measuring why games are
  lost (hit rate by range, slots at death, death causes, spacing, stalls).

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v1/references/07-pitfalls.md -->
