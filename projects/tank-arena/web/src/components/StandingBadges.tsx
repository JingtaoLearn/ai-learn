import React from "react";
import type { RatingEntry, TournamentSummary } from "../../../src/shared/types";
import { ENV_ID_PUBLIC } from "../../../src/shared/variants";

export const PARENT_DELTA_HINT = "Child minus parent BT rating, both rated in this tournament";

/** Above this many entries a matrix uses compact cells and rank-only column headers. */
export const COMPACT_MATRIX_ENTRIES = 12;

export function signedDelta(delta: number): string {
  return delta >= 0 ? `+${delta}` : String(delta);
}

/**
 * "#n" by position among the shown ranked entries, "=n" for entries tied on the server's rank, "—" without games
 * or while provisional.
 */
export function rankLabels(entries: ReadonlyArray<{ rank?: number; games?: number; provisional?: boolean }>): string[] {
  const same = (i: number, j: number) => entries[i]?.rank !== undefined && entries[i].rank === entries[j]?.rank;
  const unranked = (e: { games?: number; provisional?: boolean }) => e.games === 0 || Boolean(e.provisional);
  let played = 0;
  const position = entries.map((e) => (unranked(e) ? 0 : ++played));
  return entries.map((e, i) => {
    if (unranked(e)) return "—";
    let first = i;
    while (first > 0 && same(first - 1, i)) first--;
    return `${same(i - 1, i) || same(i, i + 1) ? "=" : "#"}${position[first]}`;
  });
}

/** A dash before the entry's first game, when only the prior would set its rating; muted while provisional. */
export const RatingValue: React.FC<{ entry: Pick<RatingEntry, "rating" | "games" | "provisional"> }> = ({ entry }) => {
  if (entry.games === 0) return <span style={{ color: "var(--ink-subtle)" }} title="No games yet">—</span>;
  if (entry.provisional) {
    const games = `${entry.games} game${entry.games === 1 ? "" : "s"}`;
    return <span style={{ color: "var(--ink-subtle)" }} title={`Provisional: ${games}, too few to rank`}>{entry.rating}</span>;
  }
  return <strong>{entry.rating}</strong>;
};

export const SUPERSEDED_HINT = "Another submission of the same Auto Eval task replaced this one and counts instead.";

/** `version` names the submission that counts. */
export const SupersededBadge: React.FC<{ version?: string }> = ({ version }) => (
  <span className="badge badge-neutral" title={version ? `Replaced by version ${version}. ${SUPERSEDED_HINT}` : SUPERSEDED_HINT}>
    Superseded
  </span>
);

/** Hidden by default wherever strategies are listed; absent when nothing was superseded. */
export const SupersededToggle: React.FC<{ count: number; shown: boolean; onToggle: () => void }> = ({ count, shown, onToggle }) =>
  count > 0 ? (
    <button className="btn btn-sm" type="button" title={SUPERSEDED_HINT} onClick={onToggle}>
      {shown ? "Hide" : "Show"} Superseded ({count})
    </button>
  ) : null;

/** Mean score from 0 to 1; standings stored before it carry only the percentage. */
export const scoreOf = (entry: Pick<RatingEntry, "score" | "winRate">) => entry.score ?? entry.winRate / 100;

export function meanScore(entry: Pick<RatingEntry, "score" | "winRate">): string {
  return scoreOf(entry).toFixed(3);
}

type Scored = Pick<RatingEntry, "score" | "winRate" | "games">;

/** Highest mean score first, entries without games last; equal scores keep the given (rating) order. */
export function byScore<T extends Scored>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => Number(b.games !== 0) - Number(a.games !== 0) || scoreOf(b) - scoreOf(a));
}

/** For a list in `byScore` order: "#n" by position, "=n" for entries level on score, "—" without games. */
export function scoreLabels(entries: readonly Scored[]): string[] {
  const level = (i: number, j: number) =>
    entries[j] !== undefined && entries[i].games !== 0 && entries[j].games !== 0 && scoreOf(entries[i]) === scoreOf(entries[j]);
  return entries.map((e, i) => {
    if (e.games === 0) return "—";
    let first = i;
    while (first > 0 && level(first - 1, i)) first--;
    return `${(i > 0 && level(i - 1, i)) || level(i, i + 1) ? "=" : "#"}${first + 1}`;
  });
}

export const SCORE_DELTA_HINT = "Child minus parent mean score, both in this tournament";

/** A child's mean score minus its parent's in the same tournament, or null unless both played. */
export function parentScoreDelta(entry: Scored & Pick<RatingEntry, "parentStrategyId">, field: readonly (Scored & Pick<RatingEntry, "strategyId">)[]) {
  const parent = entry.parentStrategyId ? field.find((s) => s.strategyId === entry.parentStrategyId) : undefined;
  return parent && parent.games !== 0 && entry.games !== 0 ? scoreOf(entry) - scoreOf(parent) : null;
}

export const ScoreDelta: React.FC<{ delta: number | null; suffix?: string }> = ({ delta, suffix = "" }) => delta === null ? null : (
  <span className={`badge ${delta >= 0 ? "badge-green" : "badge-red"}`} title={SCORE_DELTA_HINT}>
    {delta >= 0 ? "+" : ""}{delta.toFixed(3)}{suffix}
  </span>
);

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
