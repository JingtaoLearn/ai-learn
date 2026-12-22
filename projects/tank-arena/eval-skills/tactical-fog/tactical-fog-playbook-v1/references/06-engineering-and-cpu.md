# 06 — Engineering, robustness and the CPU budget

## Shape of a winning strategy

The top strategies are 1,300-1,650 lines in one file: an IIFE closure with ~45 small functions,
module-level scratch state, and a short `decideSquad` wrapper. The per-tick pipeline of the 0.90 winner:

```
mapUpdate      incremental wall index, cell graph
see            tracks, shell attribution, smoke kills, HP ledger, pings
predict        all known shells (visible + ghosts) traced 14 ticks with bounces
designate      joint target and team mode (lead / behind / refill / patrol)
per tank       goal → maneuver search (the more exposed tank first; the other plans around its path)
crossfire      joint two-gun solution, may override single-tank aims
aim / fire     escape-aware aim, permission check, turret pre-aim
sanitize       finite numbers, boolean fire, a default action for every ally
```

Learned networks, `try/catch` wrappers and telemetry-driven throttling are not needed to reach 0.90;
careful geometry and guarded code are.

## Robustness

- Wrap angles in O(1): `a - 2π·Math.floor((a + π) / (2π))`. A `while` loop can hang on ±Infinity.
- Guard denominators (`Math.max(1, d)`, `+ 1e-10`) and clamp `acos`/`asin` arguments to [−1, 1].
- Use `?.` / `??` on optional memory; never index by enemy shell `ownerId` (it is −1).
- Sanitize the output every tick: `Number.isFinite` for `drive`, `turn`, `turretTurn` (else 0), `!!fire`,
  and an entry for every ally, dead or alive. Three faults in a row lose the match.
- Handle missing allies, zero visible enemies, and one tank left without special cases breaking.

## CPU budget

One `decideSquad` call for both tanks; above 12 normalized ms per call your tanks coast with turrets
frozen and guns off. On a typical host 12 normalized ms is only ~4-5 ms of raw CPU.

Techniques that kept the winners fast:
- Fixed horizons (shells 14 ticks; planning 14-16 ticks) and fixed candidate counts.
- Incremental map updates; rebuild graphs only when walls change.
- Cache rollout prefixes shared by candidates.
- Throttle expensive fire searches (retry a failed solution only every 2-5 ticks; speculative "barrage"
  checks every 70-90 ticks).
- Preallocate typed arrays and object pools in `init()`; avoid per-tick allocation (GC pauses showed up
  as stalls in one strategy).
- Idle cache: if the full situation key is unchanged for many ticks, reuse the last plan.
- Optional: read `telemetry.lastCpuMs` and degrade (smaller candidate sets, no bank-shot search) when a
  smoothed load exceeds a threshold. This works only if your fast mode is still good; one strategy with
  such code still scored 0.07.
- Use the first call (charged ×0.35) to warm up the JIT on a synthetic state, capped at a few ms.

Evidence: "an unoptimized draft lost to the parent purely from thinking-latency stalls"; another cut
stalls from 385 to 56 ticks per 12 games. Measure p99 decision time, not the mean; a 60 ms spike during a
shell exchange is a lost tank.

<!-- ai-sandbox-skill-read: tactical-fog-playbook-v1/references/06-engineering-and-cpu.md -->
