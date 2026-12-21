# Tactical Fog flagship, 2 h rounds (2026-12-21)

Three models and two coding CLIs each wrote a Tactical Fog 2v2 strategy in three 2-hour rounds. This report covers
which one wrote the strongest strategy, what more time buys, and how the strategies play.

## Findings

1. **The model decides and the CLI barely matters.** Final-round means by model: GPT-6.3 Astra 0.876, Claude Opus 5.5
   0.496 and Claude Fable 5 0.312, with disjoint intervals. Within each model, the two CLIs' final strategies differ
   by 0.03–0.04 either way, inside their intervals. Copilot spent 30% less than Claude Code on Astra for the same
   strength.
2. **Copilot + Astra won.** Its round-3 strategy scored 0.892 [0.868, 0.916] and ranks first in 72% of resamples.
   Claude Code + Astra's round-2 strategy is next at 0.881, first in 26%.
3. **Feedback mostly helps once.** Round 2 raised every competitor, by +0.05 to +0.24. Round 3 moved them by −0.02 to
   +0.12, and the change is significant only for Copilot + Opus (+0.119) and Copilot + Astra (+0.041).
4. **Strength follows the time an agent actually works, not the time it is allowed.**
   - Without a deadline, Opus and Fable took 3–13 h. Told of the 2 h deadline, they stopped after 1.3–1.5 h, and their
     round-1 strategies scored 0.13–0.29 lower.
   - Astra did the opposite. It took 1.1 h without a deadline and 1.8–1.9 h with one, and scored the same or 0.12
     higher.
5. **The fog does not hide the map.** 17 of 24 strategies rebuild the whole maze and every bush at tick 0 from
   `meta.seed` and the engine code they are given. Three Astra strategies also replay the engine's own random stream
   from the seed to strip the noise from sound pings, which locates hidden shooters exactly.
6. **Games are short brawls, and the first kill decides them.**
   - The median game lasts 12.9 s of the 120 s limit.
   - 92.5% of hits land within 180 px, the distance inside which a bush hides nothing.
   - The team that loses a tank first loses 92% of games.
   - Waiting in a bush to ambush almost never happens. The strongest strategies keep their two tanks together instead.
7. **The leaderboard was not a model ranking.** It rated every game in the environment, so a single exhibition game
   could place a built-in strategy above Auto Eval strategies. It now rates the final evaluation by default (see
   [The leaderboard](#the-leaderboard)).

## Setup

- **Game: Tactical Fog 2v2.**
  - One `decideSquad(state, memory)` call drives both tanks of a team.
  - The map is a point-symmetric 12 × 8 maze of 90 px cells, generated from the match seed (map revision 1). Spawns
    are fixed, at opposite ends of the map.
  - Tanks have 3 HP. A hit does 1 damage from the front, 2 from the side and 3 from the rear, plus 1 after a ricochet.
    Friendly fire is on.
  - Tanks see 360 px with line of sight. Inside a bush (radius 34 px, 6 per map), enemies spot a tank only within
    180 px. Firing reveals the shooter within 540 px for 2 s and pings its position. A wreck's smoke blocks sight for
    10 s.
  - The safe zone shrinks from 75 s. At 120 s the team with more HP wins, then the one with more tanks, then more kills.
- **Competitors:** {GPT-6.3 Astra, Claude Opus 5.5, Claude Fable 5} × {Claude Code, Copilot CLI}, all at maximum
  reasoning effort. Opus and Fable ran through the local model gateway, which records no cost.
- **Rounds:** three.
  - Each agent had a hard 2 h deadline per round, stated in its prompt, with 2 CPUs, 4 GB and no internet beyond the
    model and arena APIs. Six agents ran at once.
  - Round 1 starts from the guide and the engine reference.
  - Rounds 2 and 3 start from the agent's own previous strategy and the feedback tournament of the round before
    (100 games per strategy). No feedback tournament follows round 3.
  - No agent hit the deadline; the longest round took 1.92 h.
- **Official score: the final evaluation.**
  - Each of the 18 strategies (6 competitors × 3 rounds) plays every other on 16 fresh seeds per pair, as both teams.
    That is 32 games per pair, 544 per strategy and 4,896 in all.
  - Score is the mean result (win 1, draw ½). Intervals are 95%, from 2,000 bootstrap resamples of (pair, seed)
    clusters. P(#1) is the share of resamples in which a strategy ranks first.
  - A model's mean covers both CLIs; a CLI's mean covers all three models.
- **Record:** experiment `eval-318bc642`, 2026-12-21 03:45–09:34 UTC. Metered cost was $338.47.

## Official results

| Competitor | R1 | Gain R2 | Gain R3 | Final (R3) | Mean of rounds | Agent time | Cost |
|---|---|---|---|---|---|---|---|
| Copilot + Astra | 0.761 | **+0.090** | **+0.041** | **0.892** [0.868, 0.916] | 0.835 | 5.5 h | $139.80 |
| Claude Code + Astra | 0.813 | **+0.068** | −0.022 | **0.859** [0.834, 0.883] | 0.851 | 5.7 h | $198.67 |
| Copilot + Opus | 0.345 | **+0.054** | **+0.119** | **0.517** [0.489, 0.546] | 0.420 | 4.2 h | unmetered |
| Claude Code + Opus | 0.327 | **+0.158** | −0.011 | **0.474** [0.445, 0.505] | 0.429 | 4.6 h | unmetered |
| Claude Code + Fable | 0.101 | **+0.217** | +0.011 | **0.329** [0.297, 0.360] | 0.249 | 4.2 h | unmetered |
| Copilot + Fable | 0.053 | **+0.243** | 0.000 | **0.296** [0.268, 0.325] | 0.215 | 3.3 h | unmetered |

Bold gains have intervals that exclude zero.

| Model (both CLIs) | R1 | Gain to R3 | Final (R3) | Mean of rounds |
|---|---|---|---|---|
| GPT-6.3 Astra | 0.787 | +0.089 | **0.876** [0.844, 0.908] | 0.843 |
| Claude Opus 5.5 | 0.336 | +0.160 | **0.496** [0.454, 0.538] | 0.425 |
| Claude Fable 5 | 0.077 | +0.235 | **0.312** [0.278, 0.349] | 0.232 |

By CLI across the three models, Copilot's final mean is 0.569 and Claude Code's is 0.554. Their intervals,
[0.300, 0.891] and [0.340, 0.858], span the gap between models, so this design cannot separate the CLIs. Within a model
the gaps are small: Copilot minus Claude Code is +0.033 for Astra, +0.043 for Opus and −0.033 for Fable. Copilot used
fewer input tokens on Astra than Claude Code in every round (154M against 251M in all), which explains its lower cost.

The weaker the model, the more it gained from rounds 1 to 3: Fable +0.235, Opus +0.160, Astra +0.089. Even so, no
model's third round reached the next model's first.

## Does more time help?

The same six competitors ran round 1 once before without a deadline (`eval-1fad34bb`, cancelled after that round).
Its six round-1 strategies played the 2 h run's round-1 and round-3 strategies in one round robin of 18 strategies,
held in a separate private environment. Every pair played 20 seeds as both teams: 6,120 games, with no faults.
Intervals are computed as above.

| Competitor | No deadline R1 | 2 h R1 | 2 h R3 (3 rounds) | No deadline minus 2 h R1 | Head-to-head |
|---|---|---|---|---|---|
| Copilot + Opus | 7.7 h → 0.607 | 1.5 h → 0.321 | 4.2 h → 0.490 | **+0.285** [+0.249, +0.321] | 0.90 |
| Claude Code + Opus | 12.9 h\* → 0.525 | 1.5 h → 0.338 | 4.6 h → 0.474 | **+0.187** [+0.155, +0.219] | 0.84 |
| Claude Code + Fable | 5.1 h → 0.295 | 1.3 h → 0.103 | 4.2 h → 0.301 | **+0.192** [+0.160, +0.222] | 0.90 |
| Copilot + Fable | 3.1 h → 0.179 | 1.3 h → 0.051 | 3.3 h → 0.281 | **+0.129** [+0.098, +0.158] | 0.78 |
| Claude Code + Astra | 1.1 h → 0.839 | 1.9 h → 0.865 | 5.7 h → 0.910 | −0.026 [−0.052, +0.001] | 0.25 |
| Copilot + Astra | 1.2 h → 0.686 | 1.8 h → 0.801 | 5.5 h → 0.934 | **−0.115** [−0.137, −0.092] | 0.05 |

Each cell gives the agent's time and the strategy's mean score against the other 17. "Head-to-head" is the
no-deadline strategy's score in its 40 games against the same competitor's 2 h round-1 strategy.
\* This agent was still working when the run was cancelled. Its latest submission, made seconds before, is used.

- **The deadline changed how long agents worked, in opposite directions.**
  - Opus and Fable work long when allowed to. With a stated deadline they finished well before it, and lost.
  - Astra finishes in about an hour when nothing pushes it, and used most of the 2 h when given a deadline, and gained.
- **Against the same opponents, three feedback rounds beat one long round on average.** The 2 h round-3 strategies
  average 0.565, the no-deadline round-1 strategies 0.522 and the 2 h round-1 strategies 0.413. Round 3 minus no
  deadline is +0.043 [+0.030, +0.056].
- **Opus is the exception.** One 7.7 h round of Copilot + Opus beat its three rounds by 0.116. Claude Code + Opus's
  12.9 h round beat its three rounds by 0.051.
- **One run per competitor cannot rank the CLIs.** Copilot + Astra's two round-1 runs differ by 0.115, three times
  the 0.03–0.04 gaps between CLIs.

## How the strategies play

These numbers come from 1,224 of the 4,896 final-evaluation games: the 4 lowest seeds of every pair, played as both
teams, re-simulated from their recorded actions. Every re-simulation reproduced its recorded result and length. The
code of all 24 strategies from both runs was read as well.

| | Astra | Opus | Fable | All |
|---|---|---|---|---|
| Mean score in these games | 0.847 | 0.427 | 0.225 | 0.500 |
| Time spent in a bush | 7.8% | 4.7% | 9.1% | 7.1% |
| Hits fired from a bush | 5.6% | 4.9% | 6.8% | 5.6% |
| Hits from a bush after sitting still for 1 s (ambushes) | 0.0% | 0.1% | 0.0% | 0.0% |
| Kills in which both enemy tanks had hit the victim | 34.5% | 31.0% | 28.4% | 32.5% |
| Time the two tanks spend within 180 px of each other | 77% | 62% | 50% | 64% |
| Mean distance between the two tanks | 139 px | 166 px | 200 px | 166 px |
| Hits on the front / side / rear | 83 / 16 / 2% | 82 / 16 / 3% | 76 / 20 / 4% | 81 / 16 / 2% |

Across the whole sample:

- The median game lasts 258 ticks (12.9 s).
- The median hit lands at 97 px. 92.5% of hits land within 180 px and 99.8% within 360 px.
- The team that lost the first tank lost 91.9% of games and drew 0.9%.
- 1.1% of hits and 1.9% of deaths came from a teammate.
- No tank died in the zone.

## Questions from the review

### Can a strategy remember what its tanks explored?

Yes, within one match. There are three ways:

- **The engine remembers for it.** `state.map.exploredCells`, `discoveredWalls`, `discoveredBushes` and
  `discoveredDepots` accumulate everything the team has seen, and arrive every tick (`buildStateForTeam` in
  [`src/engine/tacticalFog.ts`](../../src/engine/tacticalFog.ts)).
- **`memory` keeps its own notes.** The second argument of `init` and `decideSquad` is one object for the whole
  match, and so is the script's own scope (`createDriverRealm` in
  [`src/sandbox/genericDriver.ts`](../../src/sandbox/genericDriver.ts)). Strategies use it for what the engine
  forgets: where an enemy was last seen and how long ago, sound pings (which last 0.6 s) and smoke.
- **Nothing carries over between matches.** Each match starts a fresh realm.

In practice the map needs no memory. `init` receives `meta.seed`, the map is generated from it
(`generateTacticalArena(seed)`), and agents are given that code. 17 of the 24 strategies rebuild the full maze and bush
layout at tick 0 and plan paths through walls they have never seen. They include every Claude Code strategy, every
Astra strategy and Copilot + Opus's no-deadline strategy. The other seven, all Copilot with Opus or Fable, explore as
designed. Knowing the map is not decisive, though: the best Opus strategy, Copilot's round 3, does not rebuild it.

Three Astra strategies go further: Claude Code's rounds 2 and 3, and Copilot's run without a deadline.

- **What they do.** The engine adds ±20 px of noise to a sound ping, drawn from its own random stream
  (`createPrng(seed ^ 0x2f6e2b1)`), which is also derived from the match seed. These strategies replay that stream from
  `meta.seed`. They count the draws each ping consumes and subtract the noise, which turns "a shot somewhere near here"
  into the shooter's exact position.
- **Who else.** No Opus or Fable strategy does this.
- **Does it decide games?** Apparently not. The winning strategy, Copilot + Astra's round 3, does not use it, and
  Claude Code + Astra's rounds that do are no stronger.

### Why are there so few bush ambushes?

Under these rules an ambush rarely pays:

- **A bush stops hiding a tank at 180 px**, and 92.5% of hits land closer than that. In the fights that matter, a tank
  in a bush is in plain sight.
- **Nobody has to search.** Spawns are fixed and point-symmetric, and most strategies know the whole maze. Both teams
  drive straight at each other, meet within seconds and finish in about 13 s, so nothing makes a tank wait.
- **Bushes are small and seldom on the route.** There are 6 bushes of 34 px radius among 96 cells, placed in random
  interior cells.
- **Firing breaks cover.** A shooter is visible within 540 px for 2 s, and the enemy hears a ping.
- **One surprise shot rarely kills.** A tank has 3 HP, and 81% of hits strike the front, which costs 1 HP.

As a result, strategies spend little time in bushes (4.7–9.1%), and no hits come from a tank that waited in one. Bush
time does not follow strength either: Fable spends 9.1%, Astra 7.8% and Opus 4.7%. To make ambushes matter, the rules
would need some of these:

- larger or more bushes;
- concealment that holds closer than 180 px;
- a map strategies cannot rebuild;
- open sightlines, so fights start at range.

### Why is there so little visible focus fire?

There is more than meets the eye, and it is what wins:

- **One `decideSquad` drives both tanks, and the team shares its sight**, so coordinating needs no messages.
- **The strongest strategies pick one target for the team and keep the pair together.**
  - Astra's tanks are within 180 px of each other 77% of the time; Fable's are 50%.
  - In 34.5% of Astra's kills both tanks had hit the victim; for Fable the share is 28.4%.
- **The payoff is the first kill.** The team that goes a tank up wins 92% of games.
- **It rarely looks like a crossfire.** Fights happen about 100 px apart in 90 px corridors, where the second tank
  seldom has a line of fire past its partner or a wall. Friendly fire is on, and 1.1% of hits strike a teammate. So
  focus fire shows up as two tanks arriving together and fighting one after the other.

## The leaderboard

The environment leaderboard used to fit Bradley-Terry ratings to every recorded game in the environment: feedback
tournaments, the final evaluation and any match someone starts in the Arena. Two problems followed:

- **A rating depended on who had met whom.** In this environment, one exhibition game moved the built-in strategy
  ShadowPincer to #10, above nine Auto Eval strategies with 544–754 games each; it had lost that game to Copilot +
  Astra round 3. An entry with one game keeps almost the rating of the prior, which sits mid-field.
- **It ranked strategies, not models or CLIs.**

PR #403 "Rate Auto Eval leaderboards on the final evaluation and leave entries with few games unranked" changes this:

- In an Auto Eval environment, the leaderboard rates only the final evaluation's completed stages by default. There
  every pair plays the same games on fresh seeds, so its ranks equal the official ones and no other match moves them.
  On this run all 18 ranks are identical.
- A switch shows all recorded games. In that view, as in environments without an experiment, entries with fewer than
  20 games are provisional and unranked.
- Model and CLI strength still come from the final evaluation's means on the experiment page, not from a leaderboard.

Still open: comparing models across experiments needs a fixed reference field. For example, a frozen panel of earlier
strategies that every new strategy plays on the same seeds.

## Caveats

- **There is one run per competitor.** Runs of the same competitor differ by up to 0.12, so CLI gaps of 0.03–0.04 mean
  nothing yet.
- **The deadline is part of the treatment.** It changed how long each agent worked.
- **The cost of Opus and Fable is unknown**, because the local gateway records none.
- **The rules allow rebuilding the map**, and the scores reflect it.
- **Later runs play other maps.** These games used map revision 1, whose maps are point-symmetric. Runs after it use
  revision 2, random maps without symmetry, so their results are not comparable with these on maps.

## Recommendations

1. **Decide whether the terrain fog is meant to hold.** If it is, stop handing strategies the map's seed, and generate
   the arena from a seed `init` does not receive. This changes the rules, so later results will not be comparable with
   these.
2. **Fix the working time, to compare models rather than pacing.** For example, set a minimum as well as a maximum, or
   report scores against hours worked.
3. **Run each competitor at least twice** before reading anything into CLI differences.
4. **Add a frozen reference panel** to compare models across experiments.
