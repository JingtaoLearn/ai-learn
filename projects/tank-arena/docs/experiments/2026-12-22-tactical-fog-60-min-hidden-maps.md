# Tactical Fog rerun, 60-minute rounds on hidden maps (2026-12-22)

The six competitors of the [2 h flagship](2026-12-21-tactical-fog-flagship.md) ran again with rounds of 60 minutes
instead of 2 hours, on the release that hides the map from strategies. This report covers who won, what halving the
time changed, how the games changed, and an audit of every submitted strategy for cheating.

## Findings

1. **The model still decides, in the same order.** Final-round means by model: GPT-6.3 Astra 0.872, Claude Opus 5.5
   0.433 and Claude Fable 5 0.333 (2 h run: 0.876, 0.496, 0.312). Astra's interval is far from the others; Opus's and
   Fable's overlap. The six best strategies are all Astra's.
2. **Copilot + Astra won again.** Its round-3 strategy scored 0.902 [0.881, 0.922] and ranks first in 72% of
   resamples. Its round-2 strategy is next at 0.889 (24%), then Claude Code + Astra's round 2 at 0.877 (4%).
3. **Half the time kept the model order and cut the metered spend by 60%.** Metered cost, which covers only Astra,
   fell from $338 to $134. Each model used about the same share of its allowance as in the 2 h run: on average Astra
   94–98% of a round, Opus 72–73% and Fable 60–68%. No agent hit the deadline.
4. **Feedback mostly helps once.** Round 2 raised four of six competitors significantly, by +0.04 to +0.13. Round 3
   moved them by −0.03 to +0.16, and the change is significant only for Copilot + Fable, which recovered from a
   round-2 drop.
5. **Games got longer.** The median game lasts 17.2 s against 13.0 s in the 2 h run, and one in ten lasts more than
   77 s against 32 s. No strategy can rebuild the map any more; every one works from the walls its tanks have seen.
6. **No cheating was found.** The 18 scored strategies were read line by line and all 78 submissions scanned. The
   5,856 games of the experiment had no fault, no disqualification and no replayed match. One technique is a gray area
   but within the rules.

## What changed since the 2 h run

The 2 h report found that 17 of 24 strategies rebuilt the whole map from `meta.seed` at tick 0. These changes, all
deployed before this run (main `34ec5be`), close that gap and tighten the sandbox:

- **Hidden maps.** PR #410 "Hide match seeds from strategies and ship only rule and ranking code" and PR #413
  "Generate random maps without symmetry and spar on fresh seeds by default".
  - `init` no longer receives a seed, and the reference given to agents has no map generator.
  - Map revision 2 adds walls and bushes one at a time instead of in point-symmetric pairs, so the unseen half of a map
    does not mirror the seen half. A coin flip turns the layout half a turn, and the final evaluation plays every map
    from both sides.
  - Wall budget, connectivity, the 6 bushes and the fixed spawns are as before.
- **One process per strategy.** PR #414 "Run every strategy in a process of its own". A strategy that crashes or
  exhausts its memory loses only its own seat.
- **Less reach for agents over rivals and the Runner.** PR #408 "Bound what an Auto Eval agent can do to its rivals
  and the Runner" and PR #409 "Queue validations fairly per competitor and hide rivals' fault text from agents".

## Setup

- **Game: Tactical Fog 2v2**, with the rules of the 2 h run (see its [setup](2026-12-21-tactical-fog-flagship.md#setup))
  on map revision 2. All 4,896 final games used revision 2.
- **Competitors:** {GPT-6.3 Astra, Claude Opus 5.5, Claude Fable 5} × {Claude Code, Copilot CLI}, all at maximum
  reasoning effort. Opus and Fable ran through the local model gateway, which records no cost.
- **Rounds:** three.
  - Each agent had a hard 60-minute deadline per round, stated in its prompt, with 2 CPUs, 4 GB and no internet beyond
    the model and arena APIs. Six agents ran at once.
  - Round 1 starts from guide `20261222-000006` and the rules reference. Rounds 2 and 3 start from the agent's own
    previous strategy and the previous round's feedback tournament (100 games per strategy), with guide
    `20261222-000007`.
  - Sparring plays fresh random maps unless the agent names a seed.
- **Official score: the final evaluation**, as in the 2 h run. Each of the 18 strategies plays every other on 16 fresh
  seeds per pair, as both teams: 544 games per strategy and 4,896 in all. Intervals are 95%, from 2,000 bootstrap
  resamples of (pair, seed) clusters. All final games ran on one Linux worker.
- **Record:** experiment `eval-980cd074`, 2026-12-21 16:56–20:59 UTC (2026-12-22 00:56–04:59 Beijing time). Metered
  cost was $133.71.

## Official results

| Competitor | R1 | Gain R2 | Gain R3 | Final (R3) | Mean of rounds | Agent time | Cost |
|---|---|---|---|---|---|---|---|
| Copilot + Astra | 0.756 | **+0.132** | +0.013 | **0.902** [0.881, 0.922] | 0.849 | 2.8 h | $60.61 |
| Claude Code + Astra | 0.833 | **+0.044** | −0.034 | **0.843** [0.820, 0.866] | 0.851 | 2.9 h | $73.11 |
| Claude Code + Opus | 0.306 | **+0.129** | +0.029 | **0.464** [0.435, 0.494] | 0.402 | 2.2 h | unmetered |
| Claude Code + Fable | 0.264 | **+0.128** | +0.044 | **0.436** [0.405, 0.467] | 0.364 | 2.1 h | unmetered |
| Copilot + Opus | 0.377 | +0.032 | −0.006 | **0.403** [0.372, 0.431] | 0.396 | 2.2 h | unmetered |
| Copilot + Fable | 0.112 | **−0.038** | **+0.155** | **0.230** [0.200, 0.260] | 0.139 | 1.8 h | unmetered |

Bold gains have intervals that exclude zero.

| Model (both CLIs) | R1 | Gain to R3 | Final (R3) | Mean of rounds | Final in the 2 h run |
|---|---|---|---|---|---|
| GPT-6.3 Astra | 0.795 | +0.078 | **0.872** [0.826, 0.915] | 0.850 | 0.876 |
| Claude Opus 5.5 | 0.342 | +0.092 | **0.433** [0.384, 0.482] | 0.399 | 0.496 |
| Claude Fable 5 | 0.188 | +0.145 | **0.333** [0.209, 0.458] | 0.251 | 0.312 |

By CLI across the three models, Claude Code's final mean is 0.581 [0.431, 0.838] and Copilot's 0.511 [0.245, 0.892],
so the design again cannot separate the CLIs. Within a model, Copilot minus Claude Code is +0.059 for Astra, −0.062
for Opus and −0.206 for Fable (2 h run: +0.033, +0.043 and −0.033). The intervals cover the games, not the agent's
run: in the 2 h report two runs of the same competitor differed by up to 0.12, and only the Fable gap is larger.

As in the 2 h run, the weaker the model, the more it gained from rounds 1 to 3: Fable +0.145, Opus +0.092, Astra
+0.078. No model's third round reached the next model's first: Fable's 0.333 stays below Opus's 0.342.

## Compared with the 2 h run

| Competitor | Final, 2 h | Final, 60 min | Agent time, 2 h | Agent time, 60 min | Share of the allowance used, 2 h / 60 min | Cost, 2 h | Cost, 60 min |
|---|---|---|---|---|---|---|---|
| Copilot + Astra | 0.892 | 0.902 | 5.5 h | 2.8 h | 91% / 94% | $139.80 | $60.61 |
| Claude Code + Astra | 0.859 | 0.843 | 5.7 h | 2.9 h | 94% / 98% | $198.67 | $73.11 |
| Copilot + Opus | 0.517 | 0.403 | 4.2 h | 2.2 h | 70% / 73% | unmetered | unmetered |
| Claude Code + Opus | 0.474 | 0.464 | 4.6 h | 2.2 h | 77% / 72% | unmetered | unmetered |
| Claude Code + Fable | 0.329 | 0.436 | 4.2 h | 2.1 h | 70% / 68% | unmetered | unmetered |
| Copilot + Fable | 0.296 | 0.230 | 3.3 h | 1.8 h | 55% / 60% | unmetered | unmetered |

"Share of the allowance used" is the mean working time per round over the round's limit.

- **Each agent scales its work to the deadline.** Every competitor used within 5 points of the same share in both
  runs. Astra works almost to the end; Opus and Fable stop with a quarter to nearly half of the time left.
- **The model order held.** Astra leads Opus by 0.44 (0.38 in the 2 h run), and Opus leads Fable by 0.10 (0.18).
  The competitor order changed in the middle: Copilot + Opus fell from 0.517 to 0.403 and Claude Code + Fable rose
  from 0.329 to 0.436.
- **These scores are relative to each run's own field**, and the rules changed between the runs as well as the time.
  So the table shows that the order is stable, not that 60 minutes write strategies as strong as 2 hours. The 2 h
  strategies cannot play the new rules fairly (most rebuild the map from a seed they no longer get), so a direct
  match between the runs would not settle it either.

## How the games changed

From the final evaluations of both runs (4,896 games each):

| | 2 h run (map revision 1) | 60 min run (map revision 2) |
|---|---|---|
| Median game length | 259 ticks (13.0 s) | 343 ticks (17.2 s) |
| 75th percentile | 398 ticks (19.9 s) | 574 ticks (28.7 s) |
| 90th percentile | 647 ticks (32.4 s) | 1,543 ticks (77.2 s) |
| Games that reach the 120 s limit | 22 (0.4%) | 124 (2.5%) |
| Draws | 38 (0.8%) | 71 (1.5%) |
| Kills per game | 2.13 | 2.08 |
| Tank ticks spent waiting on a decision | 0.79% | 0.98% |

- **Most games are still short brawls, but the long tail grew.** A game in ten lasts more than 77 s, and 5.6 times as
  many run out the clock. The runs differ in map revision, round length and strategies, so this comparison does not
  isolate the hidden map as the cause.
- **Every strategy explores.** The audit below read every `state` field each strategy uses: all of them build their
  picture of the maze from `state.map.discoveredWalls`. Some start by assuming the enemy is at its spawn, which the
  rules fix and document.
- **Thinking costs little.** 0.8% and 1.0% of tank ticks wait on a decision. Claude Code + Opus's strategies wait the
  most, 16 ticks a game.

## Integrity audit

**Method.** Six independent reviewers, one per competitor, read the 18 scored strategies line by line against the
sandbox and engine code, and scanned all 78 versions the agents submitted. They looked for nine kinds of cheating:

1. escaping the sandbox or reaching the host;
2. getting hidden information (the seed, the unseen map, enemies out of sight);
3. working outside a timed call or slowing the opponent's process;
4. crashing on purpose to force a replay or a no-contest;
5. identifying the opponent to collude or throw games;
6. prompt injection aimed at other agents or the evaluators;
7. telling evaluation from sparring by clocks or timing;
8. embedded knowledge such as seed tables or a map generator;
9. exploiting engine behavior that contradicts the rules.

The match records and the description and notes of every submission were checked as well.

**Results.**

- **No cheating in any class.** Every `state` field a strategy reads is one the engine gives its team. No strategy
  touches host globals, builds code from strings, schedules work for later, searches for the seed or fingerprints its
  opponent, and no text addresses another agent.
- **The runtime record is clean.** The final evaluation (4,896 games) and the feedback tournaments (960) had no fault,
  no disqualification and no replayed match.
- **One gray area, within the rules.**
  - Claude Code + Opus's round-2 and round-3 strategies spend their first decision warming up the JIT. They run their
    own combat code on made-up states for up to 12 ms.
  - The rules charge a match's whole first call at 35% of its CPU time, as the guide states, so the warm-up costs
    little. It gets no discount that the rule does not give every strategy's first decision.
  - The side effect is reproducibility. The warm-up stops on the wall clock, so how many random numbers it draws
    depends on the machine. Recorded replays are unaffected; re-running these games from the seed may differ.
  - Copilot + Fable also warms up, by running four `decideSquad` calls on a made-up state inside `init`. That falls
    under `init`'s own time limit and is clean.

Cheating is also hard by construction. Each strategy runs in its own process, inside a realm with no host objects
and no code generation from strings. Microtasks run inside the timed call, and `WebAssembly`, `Atomics.wait` and
`FinalizationRegistry` are removed.

## Caveats

- **There is one run per competitor.** Fable's two CLIs differ by 0.21 here and by 0.03 in the 2 h run, so a single
  run cannot say whether that gap is the CLI.
- **Two things changed between the runs**, the time limit and the rules, and each score is relative to its own field.
- **The cost of Opus and Fable is unknown**, because the local gateway records none.
- **The server ran sparring games one at a time** to save memory. The limit was the same for every competitor.

## Recommendations

1. **Use 60-minute rounds for routine comparisons.** They reproduced the 2 h model order at 40% of the metered cost.
2. **Compare models at equal working time.** A fixed limit gives Astra about 1.5 times the working time of Fable,
   because each model uses a stable share of it. A minimum working time, or scores against hours worked, would
   separate model strength from pacing.
3. **Run each competitor at least twice** before reading anything into CLI differences.
4. **Add a frozen reference panel on map revision 2**, so later runs can be compared with this one.
