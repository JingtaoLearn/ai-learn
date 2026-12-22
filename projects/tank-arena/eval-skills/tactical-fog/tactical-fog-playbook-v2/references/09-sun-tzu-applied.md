# 09 — Sun Tzu applied to Tactical Fog

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v2/references/09-sun-tzu-applied.md -->

Sun Tzu's *Art of War* is about fighting with incomplete information, choosing when to fight and making
the enemy fight on your terms. Tactical Fog is the same problem at 20 ticks per second. This chapter
reads each principle against the rules in [01](01-rules-cheatsheet.md) and the measured findings in the
other chapters. It is an interpretation, not a measurement: where a principle and your local tests
disagree, trust the tests.

The opponents are programs, not people. Principles about morale, fear or pride do not transfer;
principles about information, timing, geometry and concentration transfer well, because the engine
makes them exact.

## 1. Make yourself unbeatable first, then wait for the enemy to be beatable

> 先为不可胜，以待敌之可胜。不可胜在己，可胜在敌。
> "First put yourself beyond defeat, then wait for the enemy to become defeatable. Being beyond defeat
> is in your own hands; the enemy's defeatability is in his."

The strongest single idea in this chapter, and it matches what separated 0.85 from 0.3 strategies.

- **"Beyond defeat" is a checklist you control:** at least one free shell slot; a dodge that survives
  every ready enemy gun (your escape band, [03](03-movement-and-dodging.md#dodge-before-the-shot)); the
  ally 90-180 px away and outside your line of fire; no wall within ~45 px behind you; inside the future
  zone; decision time under 12 ms.
- **"Defeatable" is a set of windows the enemy opens:** all 3 shells busy or just fired (8-tick
  cooldown); likely out of ammo (the "bare" state in [05](05-information-under-fog.md)); turret
  > ~1.1 rad off you; hull pointing at you inside ~130 px (it must turn before it can dodge); pinned
  against a wall; still for ≥ 6 ticks or sitting on a depot; isolated from its ally; side or rear toward
  a gun you can bring to bear; low HP.
- Steer every tick by these two lists: if you are not beyond defeat, fix that before anything else; if
  no window is open, keep moving and scouting and do not spend shells; when a window opens, commit.
- Limit: waiting is not camping. The zone and the clock force action; see section 7.

## 2. Win first, then fight

> 胜兵先胜而后求战，败兵先战而后求胜。
> "The victorious army wins first and then seeks battle; the defeated army fights first and then looks
> for victory."

- For a shot: decide the hit before the trigger. Fire when escape-aware coverage says the target cannot
  escape ([02](02-fire-control.md#escape-aware-aiming)), not when it is merely in range. Weak strategies
  fired 130 shots from ≥ 180 px without a hit: fighting first and hoping.
- For an engagement: enter only with a 2v1, a gun-state edge (theirs down, yours up) or a geometry edge
  (crossfire, their wall, your cover).
- For a round: a change is "won" only after the local A/B in [08](08-iteration-process.md); shipping and
  then hoping is the process version of fighting first.

## 3. Know the enemy and know yourself

> 知彼知己，百战不殆；不知彼而知己，一胜一负。
> "Know the enemy and know yourself, and a hundred battles hold no danger. Know yourself but not the
> enemy, and for every victory you will suffer a defeat."

- **Know the enemy in the match:** its ammo, cooldown and slots are hidden, so rebuild them: shell
  back-projection to the muzzle, a per-enemy shot ledger, depot-time corrections, kills from wreck smoke
  ([05](05-information-under-fog.md)). The "locked", "window" and "bare" states there are windows from
  section 1.
- **Know the enemy across rounds:** round feedback shows how the leaders play. Write a proxy of the
  strongest opponent and test against it, not only against built-ins (a 95-100 % record against
  built-ins once predicted a 0.06 score).
- **Know yourself:** measure your own hit rate by range, slots busy at death, spacing at first contact,
  and p99 decision time. A strategy that does not know it stalls cannot fix it.
- **Read the signs (相敌):** Sun Tzu reads dust and birds; here the signs are a fire ping, a shell's
  back-projected muzzle, a new wreck smoke, a track that vanished where you should still see it. Read
  them exactly: a fire ping means none of your tanks had a clear line to the shooter within 540 px (a
  wall or smoke was in the way, or it was farther), not that it sat in a bush — a bush does not hide a
  tank that fires.
  Discovery and sight are team-shared, so one tank can spot while the other stays hidden or fires.

## 4. Avoid strength, strike weakness

> 兵之形，避实而击虚。
> "An army avoids what is strong and strikes what is weak."

The damage table turns this into numbers: front 1, side 2, rear 3, +1 after a bounce, 3 HP per tank.

- **Where to hit:** a side or rear hit is worth 2-3 front hits; a bank shot into a side kills a
  full-HP tank. Move across the enemy's bow so its flank faces one of your guns.
- **Whom to hit:** the isolated tank, the low-HP tank, the one with its gun down, the one sitting on a
  depot. Leave the ready, front-on, well-supported tank alone until something changes.
- **Where to fight:** 190-300 px is neutral ground where both sides dodge every shot; the enemy is weak
  inside your sure-hit range (≈ 80-130 px) when its gun is down and yours is up.
- Turn it around for yourself: do not show your side to a ready gun at close range, and keep the front
  plate toward a ready gun inside ~100 px ([03](03-movement-and-dodging.md#hull-angle)).

## 5. Concentrate while the enemy is divided

> 我专为一，敌分为十，是以十攻其一也。
> "If we are concentrated into one and the enemy is divided into ten, we attack one with ten."

- Two guns on one target is the 2v1 that decides most games: one joint target, kept until another enemy
  becomes much more dangerous ([04](04-positioning-and-game-plan.md#focus-fire)).
- Concentration in space means 90-180 px between your tanks, not touching (ally rams) and not 226 px
  (caught one at a time).
- Concentration in time means volleys that arrive together, staggered by flight time
  ([02](02-fire-control.md#crossfire)).
- Divide the enemy: fight where a wall hides one enemy from the other; when alone against two, use walls
  to meet them one at a time.

## 6. Orthodox and unorthodox forces

> 凡战者，以正合，以奇胜。
> "In battle, use the orthodox force to engage and the unorthodox force to win."

- The orthodox tank (正) holds the enemy's attention: it keeps the range, draws the turret and threatens
  a direct shot. The unorthodox tank (奇) takes the angle: it moves toward ~90° from the first as seen
  from the target, where two escape directions conflict, or sets up the bank shot.
- This is the standoff breaker in [04](04-positioning-and-game-plan.md#breaking-standoffs): one tank
  guards while the other flanks to 100-130 px, alternating every ~90 ticks so neither role becomes a
  habit.
- Plan the more exposed tank first and the other around its predicted path; both come from one
  `decideSquad` call, so the two roles can be planned together every tick.

## 7. Speed and the clock

> 兵贵胜，不贵久。
> "In war, value victory, not prolonged campaigns."

- A match ends at tick 2400 on total HP, then tanks alive, then kills; equal means a draw. Long
  standoffs at 190-300 px end in draws or HP coin flips.
- When equal: break the standoff deliberately before the zone does it for you (section 6, plus probing
  still targets and paired direct and bank shots). Do this only once your close fight is sound: forcing
  contact you then lose turns draws into losses.
- When behind: time is the enemy. Shrink your desired range as the clock runs (≈ 96 px after tick 2130,
  75 after 2260, 55 after 2350) and force contact before ~tick 2100.
- When ahead after ~tick 1640: time is an ally; see section 9. An earlier lead is not yet worth
  protecting ([04](04-positioning-and-game-plan.md#score-and-endgame)).

## 8. Ground

> 地形者，兵之助也。
> "The lie of the land is the soldier's ally."

Sun Tzu classifies ground in his chapters on terrain (地形) and the nine grounds (九地), and warns about
ambush cover in the chapter on the march (行军). Five of these apply here:

| Ground | In Tactical Fog | What to do |
|---|---|---|
| Contested ground (争地): whoever holds it first gains; 争地则无攻, do not attack an enemy already holding it | The final zone box [420,660]×[270,450] and the two mid depots inside it | Get there first with ammo and keep moving inside it (posted is not parked). If the enemy holds it first, do not charge; let the zone bring them to you |
| Dispersive ground (散地): your own home | Spawn corners (outside the zone from about tick 1596) and the home depots (about tick 1789) | Do not castle there; a spawn castle scored 0.06 |
| Narrow passes (隘形): occupy them first and in strength, then await the enemy; if the enemy holds one in strength, do not follow it in | Corridors and wall corners that limit sideways movement | Cover the exit of a corridor with both guns from outside it, so the enemy must come through where it cannot dodge; never enter one the enemy covers |
| Death ground (死地): fight or perish | From about tick 2346 the box is small enough that everyone in open ground sees everyone; 30 ticks outside cost 1 HP | Bushes (180 px), walls and smoke are the only cover left; arrive with ammo, free slots and a plan, not by being pushed in |
| Ambush cover (行军: 葭苇、蘙荟……此伏奸之所处也, reeds and thickets are where ambushers hide) | Bushes: a tank in one is seen only within 180 px but sees 360 px | Use them to watch the 180-360 px band unseen; firing breaks cover for 2 s, so spring an ambush only with a shot that is already won. Treat unexplained bushes near your route as possibly occupied |

Limit: a bush is a post, not a home. "Executed point-blank while holding still in a bush" is in the
pitfalls; leave on a timer or when the zone requires it.

## 9. Do not press a desperate enemy

> 穷寇勿迫。
> "Do not press a desperate foe too hard."

Sun Tzu's reason is morale; here the reason is geometry. When you lead on HP after ~tick 1640, the
trailing team needs close range, because close shots cannot be dodged. Do not give it to them: back off
to ~155-190 px, keep the front toward the likely approach, keep slots free and let the clock work (as in
[04](04-positioning-and-game-plan.md#score-and-endgame)).

The companion line 围师必阙 ("leave an encircled army a way out") does **not** transfer: its only
reason is morale, and a program fights the same whether or not it has an exit. When the shot is yours,
close every escape: a crossfire that covers all escape paths is the goal, not a gap.

## 10. Deception and formlessness

> 兵者，诡道也。 (始计)
> "All warfare is based on deception."
>
> 形人而我无形。 (虚实)
> "Make the enemy show its shape while you show none."

Opponents are code that predicts you from what they see. Deny it good inputs:

- **Hide your position:** moving, reloading and sitting in a bush reveal nothing; firing reveals you
  (540 px for 2 s, or a ping at your position ±20 px for 12 ticks). After a shot from cover, move: a
  blind return shot aims at where the ping says you were, and in 12 ticks at full speed you are 75 px
  away.
- **Hide your gun state:** an enemy that keeps a ledger of your shots pushes when it thinks your gun is
  down. Do not let all 3 slots fill on low-value shots; that is the window it is waiting for.
- **Hide your habits:** strong opponents lead with damped velocity and weight your likely first move.
  Near a ready gun prefer reversals and turns over steady motion (and never stand still in front of
  it), and break ties between equally good dodges with variety rather than always the same choice.
- **Make the enemy show its shape:** watch from a bush (you see 360 px while showing only at 180);
  pings and the back-projected muzzle of its shells fix its position; a shell it fires tells you its gun
  is busy.

## 11. Wind, forest, fire, mountain

> 其疾如风，其徐如林，侵掠如火，不动如山。
> "Swift as the wind, measured as the forest, consuming as fire, unmoving as the mountain."

A compact way to structure team modes:

| Mode | When | Behaviour |
|---|---|---|
| Wind | Moving between posts, chasing a fresh ping, rotating toward the zone | Full speed by safe paths, pair together, turrets toward the likely threat |
| Forest | No window yet, enemy unseen or out of reach | Hold good ground quietly (cover, bush, out of known sight lines) while still moving within it, refill at a safe depot, no speculative fire |
| Fire | A window from section 1 opens | Both guns at once: close to 55-85 px against a downed gun, crossfire, volleys timed to arrive together |
| Mountain | Protecting an HP lead after ~tick 1640 | Keep range ~155-190 px, front toward the threat, free slots, refuse bait; fire only near-certain shots, which at this range means a pinned, still or gun-down target |

Keep hysteresis between modes (enter and leave at different thresholds) so the team does not flicker.
Modes organize a strategy that already fights well; they are a later iteration, not part of a first
version.

## 12. Reckon before the battle

> 夫未战而庙算胜者，得算多也……多算胜，少算不胜。
> "The general who wins makes many calculations before the battle is fought … more calculation wins,
> less calculation loses."

Sun Tzu means the estimate made before war, not computation during it. Here that is the round's work
before submitting: the diagnostics and A/B in [08](08-iteration-process.md) are the reckoning that tells
you whether a version wins before the official games do.

Inside a match, calculation is bounded: a decision occupies `max(1, ceil(ms / 12))` ticks, so each 12 ms
beyond the first is a tick with a frozen turret and no fire. Calculate more by calculating cheaper
([06](06-engineering-and-cpu.md#cpu-budget)), not by calculating longer.
