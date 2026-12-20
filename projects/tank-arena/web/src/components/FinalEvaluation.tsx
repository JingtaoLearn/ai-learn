import React from "react";
import type { EvalEstimate, EvalExperimentRecord, TournamentSummary } from "../../../src/shared/types";
import { DEFAULT_FINAL_SEED_COUNT } from "../../../src/shared/evaluation";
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

/** The final evaluation seats every submission of every round, on each seed in both seats. */
export function finalEvaluationSize(experiment: Pick<EvalExperimentRecord, "rounds" | "finalSeedCount" | "finalEvaluation">) {
  const fe = experiment.finalEvaluation;
  const entrants = fe?.strategyIds.length ?? new Set(experiment.rounds.flatMap((r) =>
    r.tasks.flatMap((t) => (t.status === "submitted" && t.strategyId ? [t.strategyId] : [])))).size;
  const seeds = fe?.seeds.length ?? experiment.finalSeedCount ?? DEFAULT_FINAL_SEED_COUNT;
  return { entrants, seeds, games: (entrants * (entrants - 1) / 2) * seeds * 2 };
}

/** `onRun` and `onCancel` are for operators who can manage the experiment. */
export const EvalFinalSection: React.FC<{
  experiment: EvalExperimentRecord;
  tournament?: TournamentSummary;
  onRun?: () => void;
  onCancel?: () => void;
  pending?: boolean;
}> = ({ experiment, tournament, onRun, onCancel, pending = false }) => {
  const fe = experiment.finalEvaluation;
  if (!fe && experiment.status !== "completed") return null;
  const { entrants, seeds, games } = finalEvaluationSize(experiment);
  const results = fe?.status === "completed" ? fe.results : undefined;
  const canRun = experiment.status === "completed" && (!fe || fe.status === "failed" || fe.status === "cancelled");
  const progress = tournament && tournament.totalMatches > 0
    ? Math.round((tournament.completedMatches / tournament.totalMatches) * 100)
    : 0;
  const scoring = fe?.status === "running" && tournament?.status === "completed";
  const tourPath = envGamePath(experiment.envId, experiment.gameVariant, `tournaments/${fe?.tournamentId}`);
  const rounds = Array.from({ length: Math.max(0, experiment.totalRounds - 1) }, (_, i) => i + 2);

  return (
    <div className="card" aria-label="Final evaluation">
      <div className="card-title">
        <div className="row" style={{ gap: 8 }}>
          <span>Final evaluation</span>
          <span className="badge badge-blue mono">OFFICIAL</span>
          {fe && (
            <span className={`badge ${fe.status === "completed" ? "badge-green" : fe.status === "running" ? "badge-amber" : "badge-red"} mono`}>
              {scoring ? "SCORING" : fe.status === "running" ? "EVALUATING" : fe.status.toUpperCase()}
            </span>
          )}
        </div>
        {fe && (
          <a className="btn btn-sm" href={tourPath} onClick={(e) => { e.preventDefault(); navigateTo(tourPath); }}>
            Tournament{tournament ? `: ${tournament.completedMatches}/${tournament.totalMatches}` : ""} →
          </a>
        )}
      </div>
      <small>
        Every strategy from every round plays every other on {seeds} fresh seeds, both seats ({entrants} strategies,{" "}
        {games} games). Score is the mean result (win 1, draw ½, loss 0) against all of them; [brackets] are 95%
        intervals from {results ? `${results.replicates} ` : ""}bootstrap resamples of whole seeds. BT is the
        companion Bradley-Terry scale.
      </small>

      {seeds < DEFAULT_FINAL_SEED_COUNT && (
        <div style={{ marginTop: 6 }}><small>Fewer than {DEFAULT_FINAL_SEED_COUNT} seeds give wide intervals.</small></div>
      )}
      {fe?.status === "running" && (
        <div className="alert alert-info" role="status" style={{ marginTop: 10 }}>
          <div>
            {scoring
              ? "All games are played; scoring them…"
              : <>Running on the server, no Runner needed: {tournament ? `${tournament.completedMatches} of ${tournament.totalMatches}` : "0"} games
                ({progress}%){fe.attempts > 1 ? ` · run ${fe.attempts}, same seeds` : ""}.</>}
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>
          {onCancel && (
            <button className="btn btn-sm btn-danger" disabled={pending} onClick={onCancel}>Cancel final evaluation</button>
          )}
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
          <small>R1 is the starting level; each gain is the child&apos;s score minus its parent&apos;s, with a seed-paired interval.</small>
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
                that reached the last round have a final and a gain. Intervals resample those lineages and the seeds.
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
