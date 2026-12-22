---
name: tactical-fog-playbook-v2
description: Reference notes for writing and improving a Tactical Fog 2v2 tank strategy, distilled from earlier competitions and checked against the engine — rule arithmetic, fire control, dodging, positioning, information under fog, CPU budget, pitfalls, a testing process, and Sun Tzu's Art of War read against the game's mechanics. Worth reading before the first version and again when diagnosing losses; it is advice to weigh and adapt, not rules to follow.
---

# Tactical Fog playbook (reference notes)

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v2/SKILL.md -->

These notes summarize what separated strong from weak strategies in earlier Tactical Fog competitions
(60 strategies, official scores 0.06-0.90), checked against the engine. They are a reference, not a
recipe: take what helps, ignore what doesn't, and trust your own local tests and the official engine
over anything written here. Everything applies to the current rules (no map seed, enemy shell `ownerId`
is −1, random asymmetric maps).

## The 15 things that separated a 0.85 strategy from a 0.3 strategy

Roughly in order of how much each was worth.

1. **No speculative long shots; keep a shell slot free.** A missed shell occupies one of your 3 slots for
   up to 6 s. Weak strategies fired at 200-550 px and hit 0-6 % of those shots; strong ones rarely fired
   beyond ~150 px.
2. **Fight at about 80-130 px, not 165-330 px.** Beyond ~200 px an alert target dodges every shot. Close
   in when the enemy gun is down; open up when yours is.
3. **Fire only when the target cannot escape.** Simulate the target's possible responses and aim where
   all, or nearly all, of them are still hit.
4. **Two-gun volleys covering complementary escapes**, timed to arrive together.
5. **Angle the hull for dodge room, not only for front armor.** At mid range strong strategies kept the
   hull ~60-75° off the threat bearing and turned the front plate in only when a ready gun was very close.
6. **A wall-aware, bounce-aware dodge search with a fallback.**
7. **Look one shot ahead:** prefer dodges that leave room to escape the next shell.
8. **Track enemy shell slots and cooldown; punish an empty or busy gun.**
9. **Keep the pair 90-180 px apart.** Isolated tanks get caught 2v1; touching tanks block and ram each other.
10. **Check every shot, including its bounces, against your own and your ally's planned paths.**
11. **Remember shells and enemies through fog.**
12. **Stay under the 12 ms CPU unit per decision.** A slow decision freezes your turret and gun.
13. **Play the score:** protect an HP lead late, force contact when behind.
14. **Don't stand still or camp** (spawn castles, bush camping, frozen planners).
15. **Use only what you have discovered** about the map; never assume symmetry.

Among strategies that all had items 1-10, results were close to even; details decided the rest.

## Sun Tzu's lens: three questions before committing

The list above is what the data measured. Sun Tzu's *Art of War* explains why it works and turns it into
a decision rule for both tanks:

1. **Am I beyond defeat right now?** (不可胜在己) A free shell slot, a dodge that survives every ready
   enemy gun, the ally 90-180 px away and out of the line of fire, no wall at your back, inside the
   future zone, decision time under 12 ms. If not, fix this first.
2. **Is the enemy defeatable right now?** (可胜在敌) Its gun is down or just fired, its turret is turned
   away, it points at you inside ~130 px, it is pinned at a wall, still or on a depot, isolated, or shows
   a side or rear. If not, move, scout and hold good ground; don't spend shells.
3. **Is this fight already won before I take it?** (先胜而后求战) The shot covers the target's escapes,
   the fight is 2v1, or you have the gun-state edge. If so, commit both guns at once.

Then mind the clock: equal at tick 2400 is a draw, so a team that is level or behind must create the
window itself (flank with one tank while the other holds) rather than wait for it; a team that leads
after ~tick 1640 holds range instead and lets the clock work.
[references/09](references/09-sun-tzu-applied.md) maps twelve principles to the rules in detail,
including one that does not transfer.

## Reference chapters

Read the chapter you need; each is self-contained.

| Chapter | Covers |
|---|---|
| [references/01-rules-cheatsheet.md](references/01-rules-cheatsheet.md) | Every rule number and the arithmetic that follows (who can dodge what, hit values, reloads, what reveals you, zone timing) |
| [references/02-fire-control.md](references/02-fire-control.md) | Escape-aware aiming, sure-hit range, damped lead, fire permission, crossfire, bank shots, safety |
| [references/03-movement-and-dodging.md](references/03-movement-and-dodging.md) | Short-horizon maneuver search, pre-shot dodging, hull angle, walls, ramming, pathing |
| [references/04-positioning-and-game-plan.md](references/04-positioning-and-game-plan.md) | Engagement distance, formation, focus fire, opening and patrol, depots, zone, endgame, standoffs |
| [references/05-information-under-fog.md](references/05-information-under-fog.md) | Enemy tracks, shell attribution and ammo ledger, ghost shells, pings, kills from wreck smoke, map memory |
| [references/06-engineering-and-cpu.md](references/06-engineering-and-cpu.md) | Code structure, robustness, staying inside the CPU budget |
| [references/07-pitfalls.md](references/07-pitfalls.md) | What the weak strategies did wrong |
| [references/08-iteration-process.md](references/08-iteration-process.md) | How the best agents tested and iterated within a round, and how to split the round's time |
| [references/09-sun-tzu-applied.md](references/09-sun-tzu-applied.md) | Sun Tzu's principles read against the game: windows, concentration, ground and the zone, the clock, deception under fog, team modes |
