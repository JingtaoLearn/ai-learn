# 08 — Iteration process within a round

## What the data says about gains

- The biggest jumps came first and from the same fixes: fire discipline, keeping a slot free, moving as
  a pair, closing range. From round 1 to round 2 the best lineages gained +0.28 to +0.51 (for example
  0.24 → 0.74 after "reserved the last slot, covered dodge routes jointly").
- Later rounds added +0.08 to +0.27 with escape-aware aiming, staggered volleys and wider dodge searches;
  one lineage went 0.73 → 0.84 → 0.90 by adding the sure-hit band, escape bands, pins and a fallback
  dodge search, then tightening fire permission.
- Weaker models gained most from the same list: an escape-simulation fire gate (+0.20), rushing to 90 px
  and no shots beyond 150 px (+0.18), dropping the spawn castle and brawling mid (+0.17).
- Two regressions both shipped on weak evidence (see [07](](07-pitfalls.md#process)).

## How the best agents tested

1. **Build a local harness first**: run official-engine matches with both seat orders, fresh seeds and
   thinking latency on. Report W-D-L per opponent and per seat.
2. **Opponents:** the built-ins, your previous version (the parent), and a **proxy of the leader** — a
   strategy you write that imitates the strongest opponent you have seen (from round feedback replays).
   Report parent-vs-proxy as a control so a gain is measured against something.
3. **Diagnose from replays and your own logs**, not from win rate alone:
   - hit rate by range band (< 80, 80-150, 150-250, > 250 px);
   - how many shell slots were busy when each of your tanks died;
   - death causes (direct, bounce, ram, zone, own fire);
   - ally spacing at first contact;
   - same-tick volleys fired by each side;
   - stalled ticks and p99 decision time.
4. **Change 2-4 things per iteration**, aimed at the measured cause.
5. **Accept a change** only if it improves against the proxy and does not lose to the parent, over ≥ 12
   fresh seeds × 2 seats, with p99 decision time under 12 ms. About ±10 % is noise at 100 games; revert
   anything near 50 % against the parent.

## A 60-minute round plan

| Minutes | Work |
|---|---|
| 0-8 | Read the rules files; wire the local harness (both seats, fresh seeds, latency on) |
| 8-20 | Build or refresh the leader proxy; measure the diagnostics above on the current version |
| 20-42 | Implement at most 2-3 fixes, in the order of the top-15 list in SKILL.md |
| 42-55 | A/B: ≥ 12 seeds × 2 seats against parent, proxy and built-ins; check p99 CPU |
| 55-60 | Submit early; record the numbers in the iteration notes |

Submit a working version early in every round and resubmit improvements: the latest submission before
the deadline counts.

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v1/references/08-iteration-process.md -->
