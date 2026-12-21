import React from "react";
import type {
  EvalEstimate, EvalExperimentRecord, EvalFinalGroup, EvalFinalLineage, EvalFinalResults
} from "../../../src/shared/types";
import { formatDurationSec } from "../format";
import { CostDisplay } from "./CostDisplay";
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

/** A value over its interval, for the phone cards. */
const Metric: React.FC<{ label: string; e: EvalEstimate | null; signed?: boolean }> = ({ label, e, signed = false }) => (
  <div className="final-metric">
    <span className="final-metric-label">{label}</span>
    {e ? (
      <>
        <strong className="mono">{fixed(e.value, 3, signed)}</strong>
        <span className="final-metric-ci mono">
          [{fixed(e.lo, 3, signed)}, {fixed(e.hi, 3, signed)}]{e.n !== undefined && ` n=${e.n}`}
        </span>
      </>
    ) : <span style={{ color: "var(--ink-subtle)" }}>—</span>}
  </div>
);

const SubHead: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", margin: "14px 0 6px" }}>{children}</div>
);

/** Best final score first; whatever never reached the last round follows by its mean. */
const byFinal = <T extends { final: EvalEstimate | null; mean: EvalEstimate | null }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => (b.final?.value ?? -Infinity) - (a.final?.value ?? -Infinity) ||
    (b.mean?.value ?? -Infinity) - (a.mean?.value ?? -Infinity));

/** A competitor's active time and known spend over every round; a task that never ran adds nothing. */
export function competitorTotals(experiment: Pick<EvalExperimentRecord, "rounds">, key: string) {
  const tasks = experiment.rounds.flatMap((r) => r.tasks.filter((t) => t.competitorKey === key));
  return {
    durationSec: tasks.reduce((sum, t) => sum + (t.durationSec ?? 0), 0),
    costUsd: tasks.reduce((sum, t) => sum + (t.costUsd ?? 0), 0),
    costIncomplete: tasks.some((t) => t.costIncomplete)
  };
}

const gainAt = (l: EvalFinalLineage, round: number) => l.gains.find((g) => g.round === round)?.gain ?? null;

const CompetitorsTable: React.FC<{ experiment: EvalExperimentRecord; lineages: EvalFinalLineage[] }> = ({ experiment, lineages }) => {
  const rows = byFinal(lineages);
  const last = experiment.totalRounds;
  const rounds = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2);
  return (
    <>
      <SubHead>Competitors</SubHead>
      <small>
        R1 is the starting level; each gain is the child&apos;s score minus its parent&apos;s, both from the same resamples.
        Best final score first; time and cost add up every round.
      </small>
      <div className="table-wrap eval-desktop-only">
        <table aria-label="Competitors">
          <thead>
            <tr>
              <th>#</th>
              <th>Competitor</th>
              <th>R1</th>
              {rounds.map((r) => <th key={r}>Gain R{r}</th>)}
              <th>Final (R{last})</th>
              <th>Mean</th>
              <th>Time</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((l, i) => {
              const t = competitorTotals(experiment, l.lineage);
              return (
                <tr key={l.lineage}>
                  <td className="mono"><strong>#{i + 1}</strong></td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    <strong>{l.lineage}</strong>
                    <div style={{ color: "var(--ink-subtle)", fontSize: 11 }}>{l.harness}</div>
                  </td>
                  <td><Estimate e={l.r1} /></td>
                  {rounds.map((r) => <td key={r}><Estimate e={gainAt(l, r)} signed /></td>)}
                  <td><Estimate e={l.final} /></td>
                  <td><Estimate e={l.mean} /></td>
                  <td className="mono">{formatDurationSec(t.durationSec)}</td>
                  <td className="mono"><CostDisplay costUsd={t.costUsd} costIncomplete={t.costIncomplete} decimals={2} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="eval-mobile-only">
        {rows.map((l, i) => {
          const t = competitorTotals(experiment, l.lineage);
          return (
            <div key={l.lineage} className="final-card">
              <div className="final-card-head">
                <strong className="mono">#{i + 1} {l.lineage}</strong>
                <span className="mono">{l.harness}</span>
              </div>
              <div className="final-card-grid">
                <Metric label="R1" e={l.r1} />
                {rounds.map((r) => <Metric key={r} label={`Gain R${r}`} e={gainAt(l, r)} signed />)}
                <Metric label={`Final R${last}`} e={l.final} />
                <Metric label="Mean" e={l.mean} />
              </div>
              <div className="final-card-foot mono">
                ⏱ {formatDurationSec(t.durationSec)} · <CostDisplay costUsd={t.costUsd} costIncomplete={t.costIncomplete} decimals={2} />
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
};

const GroupTable: React.FC<{ title: string; head: string; groups: EvalFinalGroup[] }> = ({ title, head, groups }) => {
  const rows = byFinal(groups);
  return (
    <>
      <SubHead>{title}</SubHead>
      <div className="table-wrap eval-desktop-only">
        <table aria-label={title}>
          <thead>
            <tr>
              <th>{head}</th>
              <th>Competitors</th>
              <th>R1 (start)</th>
              <th>Gain (final − R1)</th>
              <th>Final</th>
              <th>Mean</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((g) => (
              <tr key={g.label}>
                <td className="mono"><strong>{g.label}</strong></td>
                <td className="mono">{g.lineages}</td>
                <td><Estimate e={g.r1} /></td>
                <td><Estimate e={g.gain} signed /></td>
                <td><Estimate e={g.final} /></td>
                <td><Estimate e={g.mean} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="eval-mobile-only">
        {rows.map((g) => (
          <div key={g.label} className="final-card">
            <div className="final-card-head">
              <strong className="mono">{g.label}</strong>
              <span className="mono">{g.lineages} competitor{g.lineages === 1 ? "" : "s"}</span>
            </div>
            <div className="final-card-grid">
              <Metric label="R1" e={g.r1} />
              <Metric label="Gain" e={g.gain} signed />
              <Metric label="Final" e={g.final} />
              <Metric label="Mean" e={g.mean} />
            </div>
          </div>
        ))}
      </div>
    </>
  );
};

/** The official results, headline first: competitors, then group means, then every strategy. */
export const EvalFinalResultsView: React.FC<{ experiment: EvalExperimentRecord; results: EvalFinalResults }> = ({ experiment, results }) => {
  const harnesses: EvalFinalGroup[] = results.harnesses.map(({ harness, ...rest }) => ({ label: harness, ...rest }));
  const groups = ([
    ["By model", "Model", results.models ?? []],
    ["By CLI", "CLI", results.clis ?? []],
    ["By harness", "Harness", harnesses]
  ] as const).filter(([, , g]) => g.length > 0);
  return (
    <>
      {experiment.piCatalog && (
        <div className="name-wrap">
          <small>
            Pinned image: Pi {experiment.piCatalog.piVersion} · Magic {experiment.piCatalog.magicVersion}.
            {" "}Each Pi profile is a separate CLI. Model averages span all CLIs and profiles.
          </small>
        </div>
      )}
      {results.btConverged === false && (
        <div className="alert alert-err" style={{ marginTop: 10 }}>Some Bradley-Terry fits did not converge; trust the scores, not BT.</div>
      )}
      <CompetitorsTable experiment={experiment} lineages={results.lineages} />
      {groups.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <small>
            Group means average their competitors: by model across CLIs, by CLI across models, by harness over replicates of one
            cli / model @ effort. n counts the competitors in a cell; only those that reached the last round have a final and a
            gain. Intervals resample those competitors and each pair&apos;s seeds. Best final first.
          </small>
        </div>
      )}
      {groups.map(([title, head, g]) => <GroupTable key={title} title={title} head={head} groups={g} />)}
      <details className="final-details">
        <summary>All {results.strategies.length} strategies: score, P(#1), BT</summary>
        <div className="table-wrap">
          <table aria-label="Strategies">
            <thead>
              <tr>
                <th>#</th>
                <th>Strategy</th>
                <th>Competitor</th>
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
      </details>
    </>
  );
};
