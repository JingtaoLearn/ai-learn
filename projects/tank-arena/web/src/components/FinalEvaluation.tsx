import React from "react";
import type { EvalEstimate, EvalExperimentRecord, EvalFinalStage, TournamentSummary } from "../../../src/shared/types";
import { DEFAULT_FINAL_SEED_COUNT, evalFinalStageGames } from "../../../src/shared/evaluation";
import { envGamePath, navigateTo } from "../router";
import { RoundBadge } from "./StandingBadges";

const fixed = (value: number, digits: number, signed: boolean) =>
  `${signed && value >= 0 ? "+" : ""}${value.toFixed(digits)}`;

function formatShare(p: number): string {
  if (p === 0) return "0%";
  return p < 0.001 ? "<0.1%" : `${(p * 100).toFixed(1)}%`;
}

const Estimate: React.FC<{ e: EvalEstimate | null; digits?: number; signed?: boolean }> = ({ e, digits = 3, signed = false }) => {
  if (!e) return <span style={{ color: "var(--ink-subtle)" }}>—</span>;
  return (
    <span className="mono" style={{ whiteSpace: "nowrap" }}>
      <strong>{fixed(e.value, digits, signed)}</strong>{" "}
      <span style={{ color: "var(--ink-subtle)", fontSize: 11.5 }}>
        [{fixed(e.lo, digits, signed)}, {fixed(e.hi, digits, signed)}]{e.n !== undefined && ` n=${e.n}`}
      </span>
    </span>
  );
};

type SizedExperiment = Pick<EvalExperimentRecord,
  "status" | "rounds" | "totalRounds" | "competitors" | "finalSeedCount" | "finalSeedsPerPair" | "finalEvaluation">;

/** The final evaluation seats every submission of every round, each pair on its own seeds in both seats. */
export function finalEvaluationSize(experiment: SizedExperiment) {
  const fe = experiment.finalEvaluation;
  const submitted = new Set(experiment.rounds.flatMap((r) =>
    r.tasks.flatMap((t) => (t.status === "submitted" && t.strategyId ? [t.strategyId] : [])))).size;
  const ended = experiment.status === "evaluating" || experiment.status === "completed";
  const covered = fe && fe.status !== "failed" && fe.status !== "cancelled" ? fe.strategyIds.length : 0;
  // Until the last round ends, plan for every competitor in every round.
  const entrants = !ended && experiment.finalSeedsPerPair !== undefined
    ? experiment.competitors.length * experiment.totalRounds
    : covered || submitted;
  const seeds = fe?.seeds?.length ?? experiment.finalSeedsPerPair ?? experiment.finalSeedCount ?? DEFAULT_FINAL_SEED_COUNT;
  return { entrants, seeds, games: (entrants * (entrants - 1) / 2) * seeds * 2 };
}

/** Each stage with its tournament, and the games played and planned across all of them. */
export function finalEvaluationProgress(experiment: SizedExperiment, tournaments: TournamentSummary[]) {
  const fe = experiment.finalEvaluation;
  const stages: EvalFinalStage[] = fe?.stages ?? (fe?.tournamentId ? [{
    round: experiment.totalRounds, tournamentId: fe.tournamentId, pairs: fe.strategyIds.length * (fe.strategyIds.length - 1) / 2,
    status: fe.status, attempts: fe.attempts ?? 1
  }] : []);
  const rows = stages.map((stage) => ({ stage, tournament: tournaments.find((t) => t.id === stage.tournamentId) }));
  const live = rows.filter((r) => r.stage.status !== "cancelled");
  const played = live.reduce((sum, r) => sum + (r.tournament?.completedMatches ?? 0), 0);
  const total = live.reduce((sum, r) => sum + (r.tournament?.totalMatches ?? 0), 0);
  return { rows, played, total };
}

const stageLabel = (stage: EvalFinalStage, totalRounds: number, count: number) =>
  stage.round < totalRounds ? `R${stage.round} pairs` : count > 1 ? "Remaining pairs" : "All pairs";

/** `onRun` and `onCancel` are for operators who can manage the experiment. */
export const EvalFinalSection: React.FC<{
  experiment: EvalExperimentRecord;
  tournaments?: TournamentSummary[];
  onRun?: () => void;
  onCancel?: () => void;
  pending?: boolean;
}> = ({ experiment, tournaments = [], onRun, onCancel, pending = false }) => {
  const fe = experiment.finalEvaluation;
  if (!fe && experiment.status !== "completed") return null;
  const { entrants, seeds, games } = finalEvaluationSize(experiment);
  const results = fe?.status === "completed" ? fe.results : undefined;
  const canRun = experiment.status === "completed" && (!fe || fe.status === "failed" || fe.status === "cancelled");
  const { rows, played, total } = finalEvaluationProgress(experiment, tournaments);
  const progress = total > 0 ? Math.round((played / total) * 100) : 0;
  const evaluating = experiment.status === "evaluating";
  const scoring = fe?.status === "running" && evaluating && rows.length > 0 && rows.every((r) => r.tournament?.status === "completed");
  const tourPath = (id: string) => envGamePath(experiment.envId, experiment.gameVariant, `tournaments/${id}`);
  const rounds = Array.from({ length: Math.max(0, experiment.totalRounds - 1) }, (_, i) => i + 2);
  // The plan for an automatic evaluation sized at creation; a rerun plays everything after the last round.
  const split = experiment.finalSeedsPerPair !== undefined && experiment.totalRounds > 1 && !results && fe?.trigger !== "manual"
    ? evalFinalStageGames(experiment.competitors.length, experiment.totalRounds, experiment.finalSeedsPerPair)
    : null;
  const reruns = rows.length === 1 && rows[0].stage.attempts > 1 ? ` · run ${rows[0].stage.attempts}, same seeds` : "";
  const label = !fe ? "" : scoring ? "SCORING" : fe.status !== "running" ? fe.status.toUpperCase() : evaluating ? "EVALUATING" : "DURING ROUNDS";

  return (
    <div className="card" aria-label="Final evaluation">
      <div className="card-title">
        <div className="row" style={{ gap: 8 }}>
          <span>Final evaluation</span>
          <span className="badge badge-blue mono">OFFICIAL</span>
          {fe && (
            <span className={`badge ${fe.status === "completed" ? "badge-green" : fe.status === "running" ? "badge-amber" : "badge-red"} mono`}>
              {label}
            </span>
          )}
        </div>
        {rows.length === 1 && (
          <a className="btn btn-sm" href={tourPath(rows[0].stage.tournamentId)}
            onClick={(e) => { e.preventDefault(); navigateTo(tourPath(rows[0].stage.tournamentId)); }}>
            Tournament{rows[0].tournament ? `: ${rows[0].tournament.completedMatches}/${rows[0].tournament.totalMatches}` : ""} →
          </a>
        )}
      </div>
      <small>
        Every strategy from every round plays every other in both seats, each pair on {seeds} fresh seeds of its own
        ({entrants} strategies, {games} games). Score is the mean result (win 1, draw ½, loss 0) against all of them;
        [brackets] are 95% intervals from {results ? `${results.replicates} ` : ""}bootstrap resamples of{" "}
        {results && results.clusters === undefined ? "whole seeds" : "each pair's seeds"}. BT is the companion Bradley-Terry scale.
      </small>
      {split && (
        <div style={{ marginTop: 6 }}>
          <small>
            Planned: {split.during} games run in the background while later rounds code, {split.after} after the last round.
          </small>
        </div>
      )}

      {fe?.status === "running" && (
        <div className="alert alert-info" role="status" style={{ marginTop: 10 }}>
          <div>
            {scoring
              ? "All games are played; scoring them…"
              : <>{evaluating ? "Running on the server, no Runner needed" : "Running in the background during later rounds"}:{" "}
                {played} of {total} games ({progress}%){reruns}.</>}
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>
          {onCancel && evaluating && (
            <button className="btn btn-sm btn-danger" disabled={pending} onClick={onCancel}>Cancel final evaluation</button>
          )}
        </div>
      )}
      {rows.length > 1 && (
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table aria-label="Final evaluation stages">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Pairs</th>
                <th>Games</th>
                <th>Status</th>
                <th>Run</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ stage, tournament }) => (
                <tr key={stage.tournamentId}>
                  <td>
                    <a href={tourPath(stage.tournamentId)} onClick={(e) => { e.preventDefault(); navigateTo(tourPath(stage.tournamentId)); }}>
                      {stageLabel(stage, experiment.totalRounds, rows.length)}
                    </a>
                  </td>
                  <td className="mono">{stage.pairs}</td>
                  <td className="mono">{tournament ? `${tournament.completedMatches}/${tournament.totalMatches}` : "—"}</td>
                  <td className="mono">{stage.status === "running" && tournament?.background ? "background" : stage.status}</td>
                  <td className="mono">{stage.attempts > 1 ? `${stage.attempts}, same seeds` : stage.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(fe?.status === "failed" || fe?.status === "cancelled") && (
        <div className="alert alert-err" role="alert" style={{ marginTop: 10 }}>{fe.errorMessage}</div>
      )}
      {canRun && (
        <div className="row" style={{ marginTop: 10 }}>
          {!fe && <span>This experiment has no official score yet.</span>}
          {onRun && (
            <button className="btn btn-primary btn-sm" disabled={pending || entrants < 2} onClick={onRun}>
              {pending ? "Starting…" : "Run final evaluation"}
            </button>
          )}
        </div>
      )}

      {results && (
        <>
          {results.btConverged === false && (
            <div className="alert alert-err" style={{ marginTop: 10 }}>Some Bradley-Terry fits did not converge; trust the scores, not BT.</div>
          )}
          <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", margin: "14px 0 6px" }}>Strategies</div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Strategy</th>
                  <th>Lineage</th>
                  <th title="Mean score against every other strategy, 95% interval">Score [95% CI]</th>
                  <th title="Share of bootstrap resamples in which it scores highest">P(#1)</th>
                  <th title="Bradley-Terry, 1000 + 400·log10(strength)">BT [95% CI]</th>
                  <th>W-D-L</th>
                </tr>
              </thead>
              <tbody>
                {results.strategies.map((s) => (
                  <tr key={s.strategyId}>
                    <td className="mono"><strong>{s.tied ? "=" : "#"}{s.rank}</strong></td>
                    <td className="name-wrap" style={{ minWidth: 150 }}>
                      <strong>{s.name}</strong> <RoundBadge round={s.round} />
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {s.lineage}
                      <div style={{ color: "var(--ink-subtle)", fontSize: 11 }}>{s.harness}</div>
                    </td>
                    <td><Estimate e={s.score} /></td>
                    <td className="mono">{formatShare(s.pFirst)}</td>
                    <td><Estimate e={s.bt} digits={0} /></td>
                    <td className="mono">{s.wins}-{s.draws}-{s.losses}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", margin: "14px 0 6px" }}>Lineages</div>
          <small>R1 is the starting level; each gain is the child&apos;s score minus its parent&apos;s, both from the same resamples.</small>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Lineage</th>
                  <th>R1</th>
                  {rounds.map((r) => <th key={r}>Gain R{r}</th>)}
                  <th>Final (R{experiment.totalRounds})</th>
                  <th>Lineage mean</th>
                </tr>
              </thead>
              <tbody>
                {results.lineages.map((l) => (
                  <tr key={l.lineage}>
                    <td className="mono" style={{ fontSize: 12 }}>
                      <strong>{l.lineage}</strong>
                      <div style={{ color: "var(--ink-subtle)", fontSize: 11 }}>{l.harness}</div>
                    </td>
                    <td><Estimate e={l.r1} /></td>
                    {rounds.map((r) => (
                      <td key={r}><Estimate e={l.gains.find((g) => g.round === r)?.gain ?? null} signed /></td>
                    ))}
                    <td><Estimate e={l.final} /></td>
                    <td><Estimate e={l.mean} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", margin: "14px 0 6px" }}>Harnesses</div>
          {results.harnesses.length === 0 ? (
            <small>Harness means need at least two lineages of the same harness and model.</small>
          ) : (
            <>
              <small>
                Means over each harness&apos;s lineages (cli / model @ effort); n counts the lineages in a cell, and only lineages
                that reached the last round have a final and a gain. Intervals resample those lineages and each pair&apos;s seeds.
              </small>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Harness</th>
                      <th>Lineages</th>
                      <th>R1 (start)</th>
                      <th>Gain (final − R1)</th>
                      <th>Final</th>
                      <th>Mean</th>
                    </tr>
                  </thead>
                  <tbody>
                    {results.harnesses.map((h) => (
                      <tr key={h.harness}>
                        <td className="mono"><strong>{h.harness}</strong></td>
                        <td className="mono">{h.lineages}</td>
                        <td><Estimate e={h.r1} /></td>
                        <td><Estimate e={h.gain} signed /></td>
                        <td><Estimate e={h.final} /></td>
                        <td><Estimate e={h.mean} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
};
