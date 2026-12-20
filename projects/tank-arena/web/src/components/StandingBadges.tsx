import React from "react";
import type { RatingEntry, TournamentSummary } from "../../../src/shared/types";
import { ENV_ID_PUBLIC } from "../../../src/shared/variants";

export const PARENT_DELTA_HINT = "Child minus parent BT rating, both rated in this tournament";

/** Above this many entries a matrix uses compact cells and rank-only column headers. */
export const COMPACT_MATRIX_ENTRIES = 12;

export function signedDelta(delta: number): string {
  return delta >= 0 ? `+${delta}` : String(delta);
}

/** "#n" by position in the shown list, or "=n" for entries tied on the server's rank. */
export function rankLabels(entries: ReadonlyArray<{ rank?: number }>): string[] {
  const same = (i: number, j: number) => entries[i]?.rank !== undefined && entries[i].rank === entries[j]?.rank;
  return entries.map((_, i) => {
    let first = i;
    while (first > 0 && same(first - 1, i)) first--;
    return `${same(i - 1, i) || same(i, i + 1) ? "=" : "#"}${first + 1}`;
  });
}

/** Mean score from 0 to 1; standings stored before it carry only the percentage. */
export function meanScore(entry: Pick<RatingEntry, "score" | "winRate">): string {
  return (entry.score ?? entry.winRate / 100).toFixed(3);
}

export const FEEDBACK_HINT = "Feedback for the agents during the run. Only the final evaluation is official.";

/** Auto Eval, which runs only in private environments, seats the previous round's strategies again from R2. */
export function isCarried(tour: Pick<TournamentSummary, "envId" | "standings">, entry: RatingEntry): boolean {
  if (tour.envId === ENV_ID_PUBLIC || entry.isBuiltin) return false;
  return tour.standings.some((s) => !s.isBuiltin && s.iterationRound > entry.iterationRound);
}

/** A carried entry was submitted in an earlier round and seated again in this tournament. */
export const RoundBadge: React.FC<{ round: number; carried?: boolean }> = ({ round, carried }) => carried
  ? <span className="badge badge-blue mono" title="Submitted in an earlier round and seated again">carried · R{round}</span>
  : <span className={`badge ${round > 1 ? "badge-green" : "badge-amber"} mono`}>R{round}</span>;

export const ParentDelta: React.FC<{ delta: number | null; bare?: boolean }> = ({ delta, bare }) => delta === null ? null : (
  <span className={`badge ${delta >= 0 ? "badge-green" : "badge-red"}`} title={PARENT_DELTA_HINT}>
    {signedDelta(delta)}{bare ? "" : " vs parent"}
  </span>
);
