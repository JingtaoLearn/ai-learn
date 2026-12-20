import React from "react";
import type { RatingEntry, TournamentSummary } from "../../../src/shared/types";
import { ENV_ID_PUBLIC } from "../../../src/shared/variants";

export const PARENT_DELTA_HINT = "Child minus parent BT rating, both rated in this tournament";

/** Above this many entries a matrix uses compact cells and rank-only column headers. */
export const COMPACT_MATRIX_ENTRIES = 12;

export function signedDelta(delta: number): string {
  return delta >= 0 ? `+${delta}` : String(delta);
}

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
