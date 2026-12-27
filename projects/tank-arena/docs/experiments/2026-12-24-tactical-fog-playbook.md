# Tactical Fog playbook experiment, 2 h rounds (2026-12-24)

Can a tactics playbook, given to an agent as an Agent Skill, lift a weaker model to the level of GPT-6.3 Astra? Three
models ran with and without the skill `tactical-fog-playbook-v2`, two independent entries each, all under Copilot CLI.
This report covers the official results, what the playbook changed in the games, which findings held across two runs of
the same design, why Gemini 4 Neon outlearned Claude Opus 5.5, and how much context the agents used.

## Findings

1. **A weaker model with the playbook still loses to Astra.** Opus with the playbook scores 13% of points against
   Astra without it, and Neon 18%. The 12 best strategies are all Astra's. The best of the others, Neon's round-3
   strategy with the playbook, scores 0.607 and ranks 13th of 36.
2. **The playbook helps every model.** In same-model games the playbook side takes 65% (Astra), 79% (Opus) and 85%
   (Neon) of points, and all 12 pairings of a playbook entry with a no-playbook entry of the same model favour the
   playbook. Arm means rise from 0.751 to 0.836 (Astra), 0.187 to 0.408 (Opus) and 0.282 to 0.536 (Neon). The
   playbook entries cost no more.
3. **It acts from the first version, mostly through aim.**
   - In round 1 the playbook side takes 71–97% of same-model points.
   - Round-1 hit rate rises from 27.6% to 53.5% (Astra), 5.9% to 36.9% (Opus) and 4.6% to 26.7% (Neon).
   - Opus and Neon stop firing from beyond 200 px.
   - Without the playbook, Astra reaches 50% only in round 2. Opus and Neon never reach their round-1 accuracy with
     the playbook.
4. **Whether the lead lasts to round 3 is not settled.** In this run the playbook side still takes 68–84% of round-3
   points. In the earlier run of the same design, Astra and Neon without the playbook had caught up by round 3.
5. **Without the playbook, Neon outlearned Opus.** Both scored about 0.09 in round 1, and Opus took 51% of points in
   their round-1 games; in round 3 it took 16%.
   - Both read the same replays and drew the same lesson.
   - Opus patched its previous strategy, while Neon rewrote its own and tested against proxies of the leaders.
   - On the field the gap is evasion, not aim.
6. **Context was never the limit.** No session compacted its context. Peaks: Opus 20–37% of its 1M window, Astra
   38–46% of 922k and Neon 42–73% of 983k.

## Why this run

This run repeats experiment `eval-00fabd0b` (2026-12-22) with one change. In that run Copilot gave Opus a 128k-token
window, so Opus compacted its context repeatedly. PR #424 "Give native Messages models their advertised context window"
passes the model's 1M window through.

Astra and Neon ran exactly as before, so the earlier run is a second replicate for them (see
[Across both runs](#across-both-runs)). Opus without the playbook scored the same in both runs (arm mean 0.187 against
0.179), so the window was not what held it back.

## Setup

- **Game: Tactical Fog 2v2**, with the rules and map revision 2 of the
  [60-minute run](2026-12-22-tactical-fog-60-min-hidden-maps.md).
- **Arms:** {GPT-6.3 Astra, Claude Opus 5.5, Gemini 4 Neon} × {with `tactical-fog-playbook-v2`, without}, with two
  independent entries per arm: 12 lineages.
  - All ran Copilot CLI 1.0.129 at maximum reasoning effort; Gemini 4 Neon's maximum is `xhigh`.
  - Opus ran through the local route, which records no cost.
- **Playbook:** an Agent Skill mounted read-only into the sandbox of the playbook entries (PRs #416, #418 and #419):
  `SKILL.md` and nine chapters, the last reading Sun Tzu against the rules. The prompt does not mention it.
- **Rounds:** three.
  - Each agent had a hard 2-hour deadline per round, stated in its prompt, with 2 CPUs and 3 GB. All 12 agents ran at
    once on the Local runner.
  - Round 1 starts from guide `20261222-000006` and the rules reference. Rounds 2 and 3 start from the agent's previous
    strategy and the previous round's feedback tournament (100 games per strategy), with guide `20261222-000007`.
  - The round prompt is identical for every seat once IDs and times are masked.
- **Official score: the final evaluation.**
  - All 36 strategies play every other on 8 seeds per pair, as both teams: 16 games per pair, 560 per strategy and
    10,080 in all.
  - Intervals are 95%, from 2,000 bootstrap resamples of (pair, seed) clusters.
- **Record:** experiment `eval-154d67ed`. The rounds ran 2026-12-24 09:47–15:57 UTC and the final evaluation finished
  at 17:08 UTC. Metered cost, which covers Astra and Neon, was $718.11. All 36 tasks submitted in one attempt.

## Official results

Arm means (mean official score of the arm's two strategies per round):

| Arm | R1 | R2 | R3 | Mean of rounds |
|---|---|---|---|---|
| Astra + playbook | 0.754 | 0.864 | 0.889 | **0.836** |
| Astra | 0.663 | 0.778 | 0.811 | **0.751** |
| Neon + playbook | 0.476 | 0.541 | 0.592 | **0.536** |
| Opus + playbook | 0.362 | 0.406 | 0.456 | **0.408** |
| Neon | 0.092 | 0.355 | 0.398 | **0.282** |
| Opus | 0.091 | 0.212 | 0.259 | **0.187** |

Lineages:

| Lineage | R1 | Final (R3) | Mean of rounds |
|---|---|---|---|
| Astra + playbook 1 | 0.750 | 0.899 [0.875, 0.922] | 0.842 |
| Astra + playbook 2 | 0.759 | 0.879 [0.859, 0.900] | 0.830 |
| Astra 1 | 0.689 | 0.810 [0.784, 0.836] | 0.757 |
| Astra 2 | 0.637 | 0.812 [0.785, 0.838] | 0.744 |
| Neon + playbook 1 | 0.464 | 0.607 [0.574, 0.639] | 0.548 |
| Neon + playbook 2 | 0.487 | 0.578 [0.545, 0.610] | 0.524 |
| Opus + playbook 1 | 0.482 | 0.534 [0.502, 0.564] | 0.512 |
| Opus + playbook 2 | 0.243 | 0.379 [0.350, 0.406] | 0.304 |
| Neon 1 | 0.070 | 0.393 [0.363, 0.420] | 0.293 |
| Neon 2 | 0.114 | 0.403 [0.374, 0.429] | 0.270 |
| Opus 1 | 0.083 | 0.313 [0.281, 0.346] | 0.210 |
| Opus 2 | 0.098 | 0.204 [0.176, 0.233] | 0.164 |

Head-to-head, share of points of the left arm in games between strategies of the same round:

| Games | R1 | R2 | R3 | All rounds |
|---|---|---|---|---|
| Astra + playbook vs Astra | 0.71 | 0.75 | 0.71 | 0.65 |
| Opus + playbook vs Opus | 0.94 | 0.72 | 0.68 | 0.79 |
| Neon + playbook vs Neon | 0.97 | 0.86 | 0.84 | 0.85 |
| Opus + playbook vs Astra | 0.09 | 0.11 | 0.10 | 0.13 |
| Neon + playbook vs Astra | 0.13 | 0.16 | 0.17 | 0.18 |
| Opus + playbook vs Astra + playbook | 0.05 | 0.04 | 0.00 | 0.04 |
| Neon + playbook vs Astra + playbook | 0.05 | 0.05 | 0.06 | 0.09 |
| Opus + playbook vs Neon + playbook | 0.29 | 0.24 | 0.33 | 0.32 |
| Opus vs Neon | 0.51 | 0.20 | 0.16 | 0.31 |

"All rounds" pools every game between the two arms, including games across rounds.

## What the playbook changed

Every one of the 18 playbook sessions opened the skill, and in round 1 all six read all ten files. Later rounds differ:
Neon reread everything, Astra reread selectively and Opus read two files in round 3.

The shooting figures come from re-simulating all 10,080 final games from their action tapes:

| Round 1, without → with the playbook | Astra | Opus | Neon |
|---|---|---|---|
| Shots per game | 13.6 → 7.5 | 16.7 → 6.5 | 16.6 → 10.9 |
| Hit rate | 27.6% → 53.5% | 5.9% → 36.9% | 4.6% → 26.7% |
| Shots from beyond 200 px of the nearest enemy | 2% → 0% | 33% → 0% | 34% → 0% |

- **Accuracy without the playbook:** Astra reaches 50.2% in round 2 and 49.7% in round 3. Opus (22.0%) and Neon
  (19.7%) in round 3 stay below their round-1 accuracy with the playbook.
- **First kill:** whoever kills first wins 93.0% of the games with a kill.
- **Self kills:** 70 of the 10,080 games had a tank destroyed by its own shell, every time a ricochet.
- **Cost:** the playbook entries cost $261.91 against $301.20 without it (Astra) and $76.54 against $78.46 (Neon).

## Across both runs

The earlier run `eval-00fabd0b` used the same design, with Opus at 128k. Comparing the two:

| | This run | Earlier run |
|---|---|---|
| Same-model, playbook side, R1 (Astra / Opus / Neon) | 0.71 / 0.94 / 0.97 | 0.95 / 0.98 / 1.00 |
| Same-model, playbook side, R3 (Astra / Opus / Neon) | 0.71 / 0.68 / 0.84 | 0.43 / 0.88 / 0.54 |
| Opus + playbook vs Astra, all rounds | 0.13 | 0.24 |
| Neon + playbook vs Astra, all rounds | 0.18 | 0.14 |
| Opus + playbook vs Neon + playbook, all rounds | 0.32 | 0.61 |

- **Holds in both runs:**
  - A weaker model with the playbook loses to Astra.
  - All 24 same-model pairings of a playbook lineage with a no-playbook lineage favour the playbook, both over all
    rounds and in round 1.
- **Does not hold:**
  - In round 3, Astra and Neon ran identically in both runs. In this run all four of each model's lineage pairings
    favour the playbook; in the earlier run only two of four did.
  - The order of Opus and Neon with the playbook flipped. Opus's playbook lineages averaged 0.51 and 0.30 in this run
    and 0.61 and 0.45 in the earlier one.

## Why Neon outlearned Opus

Without the playbook, Opus and Neon start level and Opus falls behind from round 2 (table above). Everything in this
section is from this run.

- **Same inputs, same lesson.**
  - Every seat got the same prompt, and every round-2 and round-3 session fetched feedback replays within its first
    4 minutes.
  - Two minutes into round 2, Opus 1 wrote: "top1 closes to ~100-160px and hits nearly every shot (front arc), while
    our parent fires from 280-380px and misses everything".
- **Opus patched, Neon rewrote.**
  - None of the 8 Opus sessions in rounds 2 and 3 rewrote its strategy as a whole. Each made 6–45 edits in place, and
    4–16% of each submitted strategy is new against its parent. The four Opus lineages barely moved rank among the 12:
    11/11/11, 10/12/12, 6/6/7 and 8/10/10.
  - Each of the 4 Neon sessions in round 2 rewrote its strategy 3–8 times, mostly at 65–98 KB, and 3 of the 4 did so
    again in round 3. Neon's no-playbook lineages rose from 0.07 and 0.11 to 0.39 and 0.40.
- **Neon tested against the field, Opus against itself.**
  - All 8 Neon sessions in rounds 2 and 3 wrote sparring opponents modelled on the leaders.
  - Only 2 Opus sessions did, both in round 3, and one came out too weak to use: "The proxy is much weaker than Astra
    (loses 64–0)". Another said why it compared only with its parent: "the built-ins were too weak to compare against,
    and rival strategies can't be sparred".
- **Opus stopped early.** Sessions averaged 90–99 minutes per arm and round for Opus, 108–115 for Neon and 106–112 for
  Astra. In round 3, Opus 1 wrote at minute 91: "With ~28 minutes left and noisy ±6% test signals, I'll keep the
  verified submission rather than risk an untested late change."
- **On the field, the gap is evasion, not aim.**
  - In the 64 games between the round-2 no-playbook strategies, Opus hit 134 of 520 shots (25.8%) and Neon 278 of 579
    (48.0%). Neon took the first numerical lead in 46 games and Opus in 18.
  - Against the same opponents, the two no-playbook Astra round-1 strategies (64 games each):

    | Run | Astra hit Opus | Astra hit Neon | Opus hit Astra | Neon hit Astra |
    |---|---|---|---|---|
    | This run | 57.3% | 36.9% | 14.8% | 12.1% |
    | Earlier run | 39.5% | 22.9% | 5.4% | 4.8% |

  - Opus aimed no worse than Neon in either run, but was far easier to hit.
- **What this does not show:**
  - These runs do not separate the model from how it used the agent.
  - The round prompt's step "Improve ./strategy.js" and its request for `iterationNotes` ("what you changed and why")
    may anchor an agent on its previous strategy. That is a hypothesis.
  - To test it, give both models the same first version and feedback. Let one group iterate freely and the other follow
    a common workflow: measure movement and shooting, spar against a strong proxy and use the full time.

## Context use

Each request's `inputTokens` is the whole prompt, cached tokens included. The window is Copilot's `maxPromptTokens`.
Every round starts a fresh session, and context only grew because nothing was compacted.

| Model | Window | Peak per session (12 sessions) | Share of the window |
|---|---|---|---|
| GPT-6.3 Astra | 922,000 | 350,029–421,985 | 38–46% |
| Claude Opus 5.5 | 1,000,000 | 201,932–374,772 | 20–37% |
| Gemini 4 Neon | 983,040 | 408,275–713,735 | 42–73% |

Neon used the most and grew through the rounds: its no-playbook sessions peaked at 637,711 and 713,735 tokens in
round 3, consistent with its repeated whole-file rewrites. Rounds much longer than 2 hours would bring Neon close to its limit.

## Limits

- **Few entries:** two per arm. Run-to-run spread is larger than the intervals within a run, which cover seed noise
  only.
- **Relative scores:** each run is scored against its own 36-strategy field, so comparisons of arm means across runs
  are indicative.
- **Narrow scope:**
  - One version of the skill, tested as a whole, and one agent, Copilot CLI.
  - Neon ran at `xhigh`, its maximum.
  - All 12 agents shared the Local runner's CPU at once.
