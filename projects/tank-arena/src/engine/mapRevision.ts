/**
 * How a seed becomes a map. 1: point-symmetric layouts, the only kind before replays recorded a revision. 2: walls and
 * bushes placed independently, then the whole layout turned half a turn on one coin draw, so a map and its turned twin
 * are equally likely and neither side is favoured by construction.
 */
export type MapRevision = 1 | 2;

/** The revision new matches are played on. */
export const MAP_REVISION: MapRevision = 2;

/** The revision a stored replay was played on: replays without one predate revision 2. */
export function recordedMapRevision(recorded: number | undefined): MapRevision {
  if (recorded === undefined || recorded === 1) return 1;
  if (recorded === 2) return 2;
  throw new Error(`Unknown map revision ${recorded}.`);
}
