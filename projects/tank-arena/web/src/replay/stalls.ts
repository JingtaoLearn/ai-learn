import type { MatchReplay } from "../../../src/shared/types";

export interface StallLookup {
  /** False for older replays whose participants stalled but whose tape lacks the per-tick runs. */
  recorded: boolean;
  /** Whether `actor` (Classic seat, Tactical team) coasted in step `step`, its decision still computing. */
  coasting: (actor: number, step: number) => boolean;
}

export function stallLookup(replay: MatchReplay): StallLookup {
  const runs = replay.actionTape?.stalls;
  const byActor = new Map<number, Array<[number, number]>>();
  for (const [actor, first, count] of runs ?? []) {
    const list = byActor.get(actor) ?? [];
    list.push([first, first + count]);
    byActor.set(actor, list);
  }
  for (const list of byActor.values()) list.sort((a, b) => a[0] - b[0]);
  return {
    recorded: Boolean(runs) || replay.participants.every((p) => !p.stalledTicks),
    coasting(actor, step) {
      const list = byActor.get(actor);
      if (!list) return false;
      let lo = 0;
      let hi = list.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (step < list[mid][0]) hi = mid - 1;
        else if (step >= list[mid][1]) lo = mid + 1;
        else return true;
      }
      return false;
    }
  };
}
