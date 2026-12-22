import React, { useEffect, useState } from "react";
import type {
  EvalCli,
  EvalCompetitorInput,
  EvalCompetitorRoundState,
  EvalExperimentRecord,
  EvalRoundSummary,
  EvalSkillInfo,
  EvalTarget,
  GameVariant,
  RatingEntry,
  StrategyRecord,
  TournamentSummary
} from "../../../src/shared/types";
import {
  allowedPiProfiles, DEFAULT_FEEDBACK_GAMES_PER_STRATEGY, DEFAULT_FINAL_GAMES_PER_STRATEGY, DEFAULT_SANDBOX_CPUS, evalFeedbackGames,
  evalFinalMatches, evalFinalStageGames, evalTopUp, FEEDBACK_GAMES_OPTIONS, feedbackEntries, feedbackSeedCount,
  FINAL_GAMES_OPTIONS, finalEvalSizeIssue, finalSeedsPerPair, isEvalModelCompatible, maxEvalCompetitors,
  MAX_EVAL_BUDGET_USD, piProfileLabel, SANDBOX_CPU_OPTIONS
} from "../../../src/shared/evaluation";
import { ENV_ID_PUBLIC } from "../../../src/shared/variants";
import { api, type EvalConsoleStatus, type EvalExperimentRunnerStatus, type EvalLaunchInput } from "../api";
import { formatDurationSec } from "../format";
import { envGamePath, experimentEvalPath, navigateTo } from "../router";
import { CostDisplay } from "./CostDisplay";
import { EvalFinalSection, finalEvaluationProgress, finalEvaluationSize } from "./FinalEvaluation";
import { LiveRefreshBadge } from "./LiveRefreshBadge";
import {
  byScore, FEEDBACK_HINT, meanScore, parentScoreDelta, RoundBadge, SCORE_DELTA_HINT, ScoreDelta, scoreLabels
} from "./StandingBadges";
import {
  clearRememberedConsoleToken,
  getRememberedConsoleToken,
  loadRecentLinks,
  saveRecentLink,
  saveRememberedConsoleToken,
  type SavedEvalLink
} from "../storage";
import { AutoResumes, TaskAttempts, TaskSubmissions, timeLimitLabel } from "./EvalAttempts";
import {
  DEFAULT_EVAL_TIME_LIMIT_SEC, DEFAULT_SANDBOX_MEMORY_GB, EVAL_TIME_LIMIT_OPTIONS_SEC, MAX_EVAL_TIME_LIMIT_SEC,
  MIN_EVAL_TIME_LIMIT_SEC, SANDBOX_MEMORY_GB_OPTIONS, sandboxMemoryFit
} from "../../../src/shared/evaluation";

interface Props {
  isCurrent: () => boolean;
  envId: string;
  variant: GameVariant;
  consoleToken?: string;
  onExperimentVariant?: (variant: GameVariant) => void;
}

const CLI_OPTIONS: EvalCli[] = ["pi", "codex", "copilot", "claude", "antigravity", "grok"];

const PRESET_MATRICES: Array<{ id: string; label: string; competitors: EvalCompetitorInput[] }> = [
  {
    id: "top-5-harness",
    label: "5-Harness × Top Models (including Antigravity)",
    competitors: [
      { key: "pi-gpt-6.3-astra", cli: "pi", model: "gpt-6.3-astra", reasoningEffort: "high" },
      { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "codex-gpt-6.3-astra", cli: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" },
      { key: "copilot-gemini-4-neon", cli: "copilot", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "antigravity-gemini-4-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" }
    ]
  },
  {
    id: "four-vendor-native",
    label: "4-Vendor First-Party (Codex · Agy · Copilot · Grok)",
    competitors: [
      { key: "codex-gpt-6.3-astra", cli: "codex", model: "gpt-6.3-astra", reasoningEffort: "xhigh" },
      { key: "antigravity-gemini-4-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "xhigh" },
      { key: "copilot-mai-code-2", cli: "copilot", model: "mai-code-2", reasoningEffort: "xhigh" },
      { key: "grok-grok-4.7", cli: "grok", model: "grok-4.7", reasoningEffort: "xhigh" }
    ]
  },
  {
    id: "pi-models",
    label: "Compare Models with Pi",
    competitors: [
      { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "pi-gpt-6.3-astra", cli: "pi", model: "gpt-6.3-astra", reasoningEffort: "high" },
      { key: "pi-gpt-6.2-sol", cli: "pi", model: "gpt-6.2-sol", reasoningEffort: "high" },
      { key: "pi-grok-4.7", cli: "pi", model: "grok-4.7", reasoningEffort: "high" }
    ]
  },
  {
    id: "neon-harnesses",
    label: "Gemini-4-Neon across 5 Harnesses",
    competitors: [
      { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "codex-gemini-4-neon", cli: "codex", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "copilot-gemini-4-neon", cli: "copilot", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "claude-gemini-4-neon", cli: "claude", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "antigravity-gemini-4-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" }
    ]
  }
];

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 });

function statusLabel(status: string): string {
  if (status === "awaiting_provider") return "Paused: provider interruption";
  if (status === "evaluating") return "Final evaluation";
  return status === "awaiting_budget" ? "Paused: awaiting budget" : status;
}

type EvalAction = "cancel" | "pause" | { sandboxCpus: number } | { concurrency: number; additionalUsd?: number };

// Up to one sandbox per competitor: the memory gate and the CPU limit protect the host.
function parallelOptions(max: number) {
  return Array.from({ length: Math.max(1, max) }, (_, i) => i + 1);
}

function runnerResumeIssue(experiment: Pick<EvalExperimentRecord, "executionTarget" | "piCatalog">, providersReady?: boolean) {
  if (experiment.piCatalog && !providersReady) return "Resume requires the pinned Pi image and a fresh Runner catalog.";
  return experiment.executionTarget === "local" && !providersReady
    ? "Resume requires the original Local Runner online with a fresh catalog covering every original harness and model."
    : null;
}

function ResumeConcurrency({ value, max, onChange, pending }: {
  value: number; max: number; onChange: (value: number) => void; pending: boolean;
}) {
  return (
    <>
      <label htmlFor="resume-concurrency">Parallel sandboxes on resume</label>
      <select id="resume-concurrency" value={value} disabled={pending} onChange={e => onChange(Number(e.target.value))}>
        {parallelOptions(Math.max(max, value)).map(n => <option key={n} value={n}>{n}</option>)}
      </select>
    </>
  );
}

export const EvalRunControls: React.FC<{
  experiment: Pick<EvalExperimentRecord,
    "executionTarget" | "status" | "concurrency" | "sandboxCpus" | "sandboxMemoryGb" | "cpuStatus" |
    "unavailableModels" | "unavailableProfiles" | "piCatalog"> &
    Partial<Pick<EvalExperimentRecord, "unavailableSkills">> &
    Partial<Pick<EvalExperimentRecord, "competitors">>;
  providersReady?: boolean;
  onAction?: (action: EvalAction) => void;
  pending: boolean;
}> = ({ experiment, onAction, pending, providersReady }) => {
  const [concurrency, setConcurrency] = useState(experiment.concurrency);
  const { status, cpuStatus, sandboxCpus = 2 } = experiment;
  const [cpus, setCpus] = useState(sandboxCpus);
  const canPause = status === "queued" || status === "running";
  const paused = status === "paused" || status === "awaiting_provider";
  const outage = status === "awaiting_provider" ||
    Boolean(experiment.unavailableModels?.length || experiment.unavailableProfiles?.length || experiment.unavailableSkills?.length);
  const resumeIssue = runnerResumeIssue(experiment, providersReady);
  if (!paused && status !== "pausing" && !(onAction && (canPause || status === "awaiting_budget"))) return null;

  return (
    <section className="eval-controls" aria-label="Experiment controls">
      {onAction && status !== "pausing" && (
        <div className="eval-controls-row">
          <div className="row">
            <label htmlFor="live-cpus">CPU per sandbox</label>
            <select id="live-cpus" value={cpus} disabled={pending} onChange={e => setCpus(Number(e.target.value))}>
              {SANDBOX_CPU_OPTIONS.map(n => <option key={n} value={n}>{n} vCPU</option>)}
            </select>
            <button className="btn btn-sm" disabled={pending || (cpus === sandboxCpus && cpuStatus !== "failed")}
              onClick={() => onAction({ sandboxCpus: cpus })}>
              {cpuStatus === "failed" ? "Retry CPU limit" : "Apply CPU limit"}
            </button>
          </div>
          <small role="status">
            Target: {experiment.concurrency} parallel × {sandboxCpus} vCPU = {experiment.concurrency * sandboxCpus} vCPU total
            {experiment.sandboxMemoryGb ? ` · ${experiment.sandboxMemoryGb} GB memory per sandbox` : null}
            {status === "running" && (cpuStatus === "pending" ? " · Waiting for Runner"
              : cpuStatus === "failed" ? " · Not applied to all sandboxes" : " · Applied")}
          </small>
        </div>
      )}
      <div role="status">
        {canPause && "CPU changes keep tasks running. Pausing stops AI tasks and saves their workspaces."}
        {status === "pausing" && "Stopping AI tasks and saving submissions and costs. Wait for Paused before changing resources."}
        {paused && "Progress saved. Only unfinished tasks restart, using their saved workspaces."}
        {paused && outage && <div>
          {experiment.unavailableProfiles?.length ? `Pi image unavailable: ${experiment.unavailableProfiles.map(piProfileLabel).join(", ")}. ` : ""}
          {experiment.unavailableModels?.length ? `Provider interruption: ${experiment.unavailableModels.join(", ")}. ` : ""}
          {experiment.unavailableSkills?.length ? `Skills unsupported by the images of: ${experiment.unavailableSkills.join(", ")}. ` : ""}
          {providersReady
          ? "Original configuration is available. Manual resume required."
          : resumeIssue ?? "Waiting for a fresh catalog with all original harnesses and models."}</div>}
        {paused && !outage && resumeIssue && <div>{resumeIssue}</div>}
      </div>
      {onAction && status !== "awaiting_budget" && (
        <div className="row">
          {canPause && <button className="btn btn-sm" disabled={pending} onClick={() => onAction("pause")}>Pause experiment</button>}
          {paused && <>
            <ResumeConcurrency value={concurrency} max={experiment.competitors?.length ?? 0} onChange={setConcurrency}
              pending={pending} />
            <button className="btn btn-primary btn-sm" disabled={pending || !!resumeIssue || (outage && !providersReady)}
              onClick={() => onAction({ concurrency })}>Resume experiment</button>
          </>}
          <button className="btn btn-sm btn-danger" disabled={pending} onClick={() => onAction("cancel")}>Cancel</button>
        </div>
      )}
    </section>
  );
};

export { CostDisplay };

function TaskHarness({ task }: { task: EvalCompetitorRoundState }) {
  const profile = task.cli === "pi" ? task.harnessProfile : undefined;
  return (
    <>
      <span className="badge badge-blue">{task.cli}{task.cliVersion && ` ${task.cliVersion}`}{profile && ` · ${piProfileLabel(profile)}`}</span>{" "}
      <span className="name-wrap">{task.model}</span>
      {profile && task.profileTools && (
        <details className="eval-attempts name-wrap">
          <summary>Observed tools ({task.profileTools.length})</summary>
          First primary request: {task.profileTools.join(", ") || "none"}
        </details>
      )}
      <TaskSkills task={task} />
    </>
  );
}

/** A seat's mounted skills and which of their files reached the model. */
export function TaskSkills({ task }: { task: Pick<EvalCompetitorRoundState, "skills" | "skillReads" | "attempts"> }) {
  if (!task.skills?.length) return null;
  return (
    <>
      {task.skills.map(skill => {
        const badge = <span className="badge badge-neutral" title={`sha256 ${skill.hash}`}>+{skill.id}</span>;
        if (!task.skillReads) {
          return <div key={skill.id} className="eval-attempts">{badge}{task.attempts ? " reads not reported" : ""}</div>;
        }
        const reads = task.skillReads.filter(r => r.marker.startsWith(`${skill.id}/`));
        const file = (marker: string) => marker.slice(skill.id.length + 1);
        const main = reads.some(r => file(r.marker) === "SKILL.md");
        const others = reads.length - Number(main);
        const state = main ? `SKILL.md read${others ? ` · ${others} reference${others > 1 ? "s" : ""}` : ""}`
          : reads.length ? `SKILL.md not read · ${reads.length} reference${reads.length > 1 ? "s" : ""}` : "not read";
        return (
          <details key={skill.id} className="eval-attempts name-wrap">
            <summary>{badge} {state}</summary>
            {reads.length ? (
              <ol>
                {reads.map(r => (
                  <li key={r.marker}>{file(r.marker)} · request {r.request}{r.attempt ? `, attempt ${r.attempt}` : ""}</li>
                ))}
              </ol>
            ) : "No file of this skill reached the model."}
          </details>
        );
      })}
    </>
  );
}

// The Runner's clock sets runningSince; clamp so a skewed browser clock never shows a negative time.
export const TaskDuration: React.FC<{
  task: Pick<EvalCompetitorRoundState, "status" | "durationSec" | "runningSince">;
  nowMs?: number;
  /** The round's time limit, shown after the time used. */
  limitSec?: number;
}> = ({ task, nowMs, limitSec }) => {
  const since = task.status === "coding" && nowMs !== undefined && task.runningSince ? Date.parse(task.runningSince) : NaN;
  const live = Number.isFinite(since);
  const sec = live ? Math.max(0, Math.floor((nowMs! - since) / 1000)) : task.durationSec;
  if (sec === null) return <>—</>;
  const label = `${formatDurationSec(sec)}${limitSec ? ` / ${formatDurationSec(limitSec)}` : ""}`;
  return live
    ? <span className="eval-duration-live" title={`Running: ${sec}s elapsed so far`}>{label}</span>
    : <span title={`${sec}s`}>{label}</span>;
};

/** Places the task's own strategy by mean score, never a carried entry from the same competitor. */
export const TaskResult: React.FC<{
  task: Pick<EvalCompetitorRoundState, "strategyId" | "error" | "summary">;
  standings?: RatingEntry[];
  fallback?: React.ReactNode;
}> = ({ task, standings = [], fallback = null }) => {
  const ordered = byScore(standings);
  const at = task.strategyId ? ordered.findIndex((s) => s.strategyId === task.strategyId) : -1;
  const own = ordered[at];
  const delta = own ? parentScoreDelta(own, standings) : null;
  if (!own && !task.error && !task.summary) return <>{fallback}</>;
  return (
    <div style={{ fontSize: 12 }}>
      {own && (
        <div className="mono" title={`This task's strategy in the round tournament${own.games === 0 ? "" : ` (BT ${own.rating})`}. ${FEEDBACK_HINT}`}>
          {own.games === 0 ? "Not played yet" : (
            <>
              score {meanScore(own)} · {scoreLabels(ordered)[at]}/{standings.length}
              {delta !== null && <span title={SCORE_DELTA_HINT}> · {delta >= 0 ? "+" : ""}{delta.toFixed(3)} vs parent</span>}
            </>
          )}
        </div>
      )}
      {(task.error || task.summary) && (
        <div style={{ color: task.error ? "var(--red)" : "var(--green)" }}>{task.error || task.summary}</div>
      )}
    </div>
  );
};

/** From R2 a round's tournament also seats every strategy submitted in the previous round. */
export const EvalRoundStandings: React.FC<{
  round: number;
  tour: TournamentSummary;
  rounds: EvalRoundSummary[];
  strategies: StrategyRecord[];
}> = ({ round, tour, rounds, strategies }) => {
  const submittedIn = new Map(rounds.flatMap((r) => r.tasks.flatMap((t) => (t.strategyId ? [[t.strategyId, r.round] as const] : []))));
  const fromRound = (s: RatingEntry) => submittedIn.get(s.strategyId) ?? s.iterationRound;
  const ordered = byScore(tour.standings);
  const labels = scoreLabels(ordered);
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }} title={FEEDBACK_HINT}>
        Round {round} feedback tournament — not official ({tour.completedMatches}/{tour.totalMatches} · {tour.status})
      </div>
      {tour.standings.some((s) => fromRound(s) < round) && (
        <small>Carried entries were submitted in round {round - 1}. Child − Parent is a child&apos;s mean score minus its parent&apos;s in this tournament.</small>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Strategy</th>
              <th title="Mean score against this tournament's field; the order">Score</th>
              <th title={SCORE_DELTA_HINT}>Child − Parent</th>
              <th>W-D-L</th>
              <th title="Bradley-Terry rating, a companion scale">BT</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((s, idx) => {
              const rec = strategies.find((x) => x.id === s.strategyId);
              const delta = parentScoreDelta(s, tour.standings);
              return (
                <tr key={s.strategyId}>
                  <td className="mono">
                    <strong>{labels[idx]}</strong>
                  </td>
                  <td className="name-wrap" style={{ minWidth: 150 }}>
                    <strong>{s.name}</strong> <RoundBadge round={fromRound(s)} carried={fromRound(s) < round} />
                  </td>
                  <td className="mono">
                    <strong>{s.games === 0 ? "—" : meanScore(s)}</strong>
                  </td>
                  <td className="mono">{delta === null ? "—" : <ScoreDelta delta={delta} />}</td>
                  <td className="mono">
                    {s.wins}-{s.draws}-{s.losses}
                  </td>
                  <td className="mono" style={{ color: "var(--ink-muted)" }}>{s.games === 0 ? "—" : s.rating}</td>
                  <td className="mono">
                    <CostDisplay
                      costUsd={rec?.telemetry?.costUsd}
                      costIncomplete={rec?.telemetry?.costIncomplete}
                      unmeteredRequests={rec?.telemetry?.unmeteredRequests}
                      totalRequests={rec?.telemetry?.totalRequests}
                      decimals={3}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

// Ticks once per second only while enabled, so idle pages do not re-render.
function useNowWhile(enabled: boolean): number | undefined {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return enabled ? nowMs : undefined;
}

export const EvalBudget: React.FC<{
  experiment: Pick<EvalExperimentRecord, "executionTarget" | "piCatalog" | "status" | "maxTotalCostUsd" | "totalCostUsd" | "costIncomplete"> &
    Partial<Pick<EvalExperimentRecord, "concurrency" | "competitors">>;
  providersReady?: boolean;
  amount: string;
  onAmountChange: (amount: string) => void;
  onAction?: (action: EvalAction) => void;
  pending: boolean;
}> = ({ experiment, amount, onAmountChange, onAction, pending, providersReady }) => {
  const [concurrency, setConcurrency] = useState(experiment.concurrency ?? 2);
  const { maxTotalCostUsd, totalCostUsd, costIncomplete } = experiment;
  const paused = experiment.status === "awaiting_budget";
  const overage = Math.max(0, totalCostUsd - maxTotalCostUsd);
  if (!paused && !costIncomplete && !overage) return null;

  const additionalUsd = Number(amount);
  const { maximum, nextThreshold, issue } = evalTopUp(maxTotalCostUsd, totalCostUsd, additionalUsd);
  const resumeIssue = runnerResumeIssue(experiment, providersReady);

  return (
    <div className="alert alert-info" style={{ marginTop: 12, marginBottom: 0 }}>
      {costIncomplete && <div>Some costs are unknown. Only the known subtotal counts toward the start threshold.</div>}
      {(paused || overage > 0) && (
        <div>
          <strong>Overage: {usd.format(overage)}</strong> · Running AI tasks finish even if they exceed the threshold.
        </div>
      )}
      {paused && <div>Only queued AI tasks resume. Completed work is kept and the runner has been released.</div>}
      {paused && onAction && (
        <>
          {resumeIssue && <div role="status">{resumeIssue}</div>}
          <div className="row" style={{ marginTop: 8 }}>
            <label htmlFor="eval-additional">Additional budget (USD)</label>
            <input
              id="eval-additional"
              style={{ width: 115 }}
              type="number"
              min={0.01}
              max={maximum}
              step="any"
              value={amount}
              disabled={pending}
              onChange={(e) => onAmountChange(e.target.value)}
            />
            <ResumeConcurrency value={concurrency} max={experiment.competitors?.length ?? 0} onChange={setConcurrency}
              pending={pending} />
            <button
              className="btn btn-primary btn-sm"
              disabled={pending || !!issue || !!resumeIssue}
              onClick={() => onAction({ additionalUsd, concurrency })}
            >
              Add budget &amp; resume
            </button>
            <button className="btn btn-sm btn-danger" disabled={pending} onClick={() => onAction("cancel")}>
              Cancel
            </button>
          </div>
          <small aria-live="polite">{issue ?? `New start threshold: ${usd.format(nextThreshold)}`}</small>
        </>
      )}
    </div>
  );
};

function PinnedRunner({ experiment }: { experiment: EvalExperimentRecord }) {
  const label = experiment.executionTarget === "local" ? `Local · ${experiment.targetRunnerId}` : "Cloud";
  return <span className="badge badge-blue name-wrap">Execution Runner: {label}</span>;
}

export const EvalExperimentControls: React.FC<{
  experiment: EvalExperimentRecord;
  runnerStatus?: EvalExperimentRunnerStatus;
  pending: boolean;
  onAction?: (action: EvalAction) => void;
  amount: string;
  onAmountChange: (amount: string) => void;
}> = ({ experiment, runnerStatus, pending, onAction, amount, onAmountChange }) => {
  const providersReady = runnerStatus?.online && runnerStatus.providersReady;
  const awaitingApproval = experiment.executionTarget === "local" && experiment.status === "queued";
  return (
    <>
      <div className="row" role="status" style={{ marginTop: 12 }}>
        <PinnedRunner experiment={experiment} />
        <small>
          {!runnerStatus ? "Runner status unavailable" : !runnerStatus.online ? "Offline · Waiting for runner heartbeat"
            : `Online · ${runnerStatus.busy ? "Busy" : "Idle"} · ${providersReady ? "Providers ready" : "Waiting for providers"}`}
          {experiment.status === "running" && Number.isInteger(experiment.liveSandboxes)
            ? ` · Live sandboxes: ${experiment.liveSandboxes} of ${experiment.concurrency}` : null}
        </small>
      </div>
      {awaitingApproval && (
        <div className="alert alert-info" role="status" style={{ marginTop: 12, marginBottom: 0 }}>
          <strong>Waiting for local approval</strong>
          {onAction && <>
            <div>After each launch or resume, run this in WSL on the original Local Runner:</div>
            <code className="mono name-wrap">~/.local/bin/tank-local approve {experiment.id}</code>
          </>}
        </div>
      )}
      <EvalRunControls
        key={`${experiment.id}:${experiment.status}:${experiment.cpuRevision}`}
        experiment={experiment}
        providersReady={providersReady}
        onAction={onAction}
        pending={pending}
      />
      <EvalBudget
        key={`${experiment.id}:${experiment.status}`}
        experiment={experiment}
        providersReady={providersReady}
        amount={amount}
        onAmountChange={onAmountChange}
        onAction={onAction}
        pending={pending}
      />
    </>
  );
};

export const EvalTab: React.FC<Props> = ({ envId, variant, consoleToken, onExperimentVariant, isCurrent }) => {
  const isPrivateEnv = envId !== ENV_ID_PUBLIC;
  const isConsoleMode = Boolean(consoleToken);

  const [runnerStatus, setRunnerStatus] = useState<EvalExperimentRunnerStatus>();
  const [canManage, setCanManage] = useState(false);
  const [consoleStatus, setConsoleStatus] = useState<EvalConsoleStatus | null>(null);
  const [executionTarget, setExecutionTarget] = useState<EvalTarget>("cloud");
  const [consoleDenied, setConsoleDenied] = useState(false);
  const [recentLinks, setRecentLinks] = useState<SavedEvalLink[]>(() => loadRecentLinks());

  const [runnerError, setRunnerError] = useState<string | null>(null);
  const [runnerSyncedAt, setRunnerSyncedAt] = useState<number | null>(null);

  // Active Private Experiment Progress state
  const [experiment, setExperiment] = useState<EvalExperimentRecord | null>(null);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [strategies, setStrategies] = useState<StrategyRecord[]>([]);
  const [loadingExp, setLoadingExp] = useState(false);
  const [expError, setExpError] = useState<string | null>(null);
  const [expSyncedAt, setExpSyncedAt] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const [additionalBudget, setAdditionalBudget] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);

  const rememberedConsoleToken = consoleToken || getRememberedConsoleToken();
  const liveNowMs = useNowWhile(Boolean(
    (experiment?.status === "running" || experiment?.status === "pausing") &&
    experiment.rounds.some((r) => r.tasks.some((t) => t.status === "coding"))
  ));

  // Poll runner status & server-side experiment list when inside Private Console (`/console/:token`)
  useEffect(() => {
    if (!consoleToken) return;
    const ac = new AbortController();
    let pending = false;
    const load = async () => {
      if (pending || !isCurrent()) return;
      pending = true;
      try {
        const res = await api.getConsoleStatus(consoleToken, ac.signal);
        if (ac.signal.aborted || !isCurrent()) return;
        saveRememberedConsoleToken(consoleToken);
        setConsoleDenied(false);
        setRunnerError(null);
        setRunnerSyncedAt(Date.now());
        setConsoleStatus(res);
      } catch (err) {
        if (ac.signal.aborted || !isCurrent()) return;
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403 || status === 404) {
          if (getRememberedConsoleToken() === consoleToken) clearRememberedConsoleToken();
          setConsoleDenied(true);
        } else {
          setRunnerError(`Cannot reach runner (${err instanceof Error ? err.message : String(err)}). Retrying…`);
        }
      } finally {
        pending = false;
      }
    };
    load();
    const timer = window.setInterval(load, 6000);
    return () => {
      ac.abort();
      window.clearInterval(timer);
    };
  }, [consoleToken, isCurrent]);

  // Published skills change only with a deployment: one read per Console visit.
  const [skillCatalog, setSkillCatalog] = useState<EvalSkillInfo[]>([]);
  useEffect(() => {
    if (!consoleToken) return;
    const ac = new AbortController();
    api.listEvalSkills(ac.signal)
      .then(res => { if (!ac.signal.aborted && isCurrent()) setSkillCatalog(res.skills); })
      .catch(() => {});
    return () => ac.abort();
  }, [consoleToken, isCurrent]);

  // Poll active private experiment progress every 3s
  useEffect(() => {
    if (!isPrivateEnv) {
      setExperiment(null);
      setCanManage(false);
      setRunnerStatus(undefined);
      setTournaments([]);
      setStrategies([]);
      return;
    }
    if (actionPending) return;
    const ac = new AbortController();
    let pending = false;
    setLoadingExp(true);
    setExpError(null);

    let stopped = false;
    let timer: number | undefined;
    const fetchProgress = () => {
      if (pending || stopped || !isCurrent()) return;
      pending = true;
      api
        .getEvalExperimentByEnv(envId, ac.signal)
        .then((res) => {
          if (ac.signal.aborted || !isCurrent()) return;
          setExperiment(res.experiment);
          setRunnerStatus(res.runnerStatus);
          setCanManage(res.canManage);
          if (res.experiment.status !== "awaiting_budget") setAdditionalBudget("");
          onExperimentVariant?.(res.experiment.gameVariant);
          setTournaments(res.tournaments);
          setStrategies(res.strategies);
          setLoadingExp(false);
          setExpError(null);
          setExpSyncedAt(Date.now());
          if (
            res.experiment.status === "completed" ||
            res.experiment.status === "failed" ||
            res.experiment.status === "cancelled"
          ) {
            stopped = true;
            if (timer !== undefined) window.clearInterval(timer);
          }
          setRecentLinks(
            saveRecentLink({
              envId: res.experiment.envId,
              name: res.experiment.name,
              gameVariant: res.experiment.gameVariant,
              createdAt: res.experiment.createdAt
            })
          );
        })
        .catch((err) => {
          if (ac.signal.aborted || !isCurrent()) return;
          setLoadingExp(false);
          setRunnerStatus(undefined);
          setExpError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => { pending = false; });
    };

    fetchProgress();
    timer = window.setInterval(fetchProgress, 3000);
    return () => {
      ac.abort();
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [envId, isPrivateEnv, onExperimentVariant, isCurrent, actionPending]);

  const handleCreate = async (input: EvalLaunchInput) => {
    if (!consoleToken || !isCurrent()) return;
    const { experiment } = await api.createConsoleExperiment(consoleToken, input);
    if (!isCurrent()) return;
    setRecentLinks(saveRecentLink({
      envId: experiment.envId, name: experiment.name, gameVariant: experiment.gameVariant, createdAt: experiment.createdAt
    }));
    navigateTo(envGamePath(experiment.envId, experiment.gameVariant, "eval"));
  };

  const handleAction = async (action: EvalAction) => {
    if (!experiment || !canManage || !rememberedConsoleToken || actionPending || !isCurrent()) return;
    if (typeof action === "object" && "concurrency" in action &&
        runnerResumeIssue(experiment, runnerStatus?.online && runnerStatus.providersReady)) return;
    setActionPending(true);
    setRunnerStatus(undefined);
    setActionError(null);
    try {
      let res;
      if (action === "cancel") {
        res = await api.cancelConsoleExperiment(rememberedConsoleToken, experiment.envId);
      } else if (action === "pause") {
        res = await api.pauseConsoleExperiment(rememberedConsoleToken, experiment.envId);
      } else if ("sandboxCpus" in action) {
        res = await api.updateConsoleCpu(rememberedConsoleToken, experiment.envId, action.sandboxCpus, experiment.cpuRevision ?? 0);
      } else {
        const change = action.additionalUsd === undefined
          ? { expectedUpdatedAt: experiment.updatedAt, concurrency: action.concurrency }
          : { additionalUsd: action.additionalUsd, concurrency: action.concurrency };
        res = await api.resumeConsoleExperiment(rememberedConsoleToken, experiment, change);
      }
      if (!isCurrent()) return;
      setExperiment(res.experiment);
      if (typeof action !== "object" || !("sandboxCpus" in action)) setAdditionalBudget("");
    } catch (err) {
      const label = action === "cancel" ? "Cancel" : action === "pause" ? "Pause" : "sandboxCpus" in action ? "CPU update" : "Resume";
      if (isCurrent()) setActionError(`${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setActionPending(false);
    }
  };

  const handleFinalEvaluation = async () => {
    if (!experiment || !canManage || actionPending || !isCurrent()) return;
    setActionPending(true);
    setActionError(null);
    try {
      const res = await api.startFinalEvaluation(experiment.envId);
      if (isCurrent()) setExperiment(res.experiment);
    } catch (err) {
      // A second click, or another tab, already started it.
      const running = (err as { payload?: { experiment?: EvalExperimentRecord } }).payload?.experiment;
      if (isCurrent() && running?.status === "evaluating") setExperiment(running);
      else if (isCurrent()) setActionError(`Final evaluation failed to start: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setActionPending(false);
    }
  };

  const handleCopyEnvLink = async () => {
    if (!experiment) return;
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${envGamePath(experiment.envId, experiment.gameVariant, "eval")}`);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore
    }
  };

  // ---- 1. Active Private Experiment Progress View (`/env/<64-hex>/eval`) ----
  if (isPrivateEnv) {
    if (loadingExp && !experiment) {
      return <div className="card">Loading isolated experiment {envId.slice(0, 12)}…</div>;
    }
    if (expError && !experiment) {
      return (
        <div className="card">
          <div className="alert alert-err">{expError}</div>
          <button
            className="btn"
            onClick={() =>
              navigateTo(
                rememberedConsoleToken
                  ? `/console/${rememberedConsoleToken}`
                  : envGamePath(ENV_ID_PUBLIC, variant, "arena")
              )
            }
          >
            {rememberedConsoleToken ? "Back to Private Eval Console" : "Back to Public Arena"}
          </button>
        </div>
      );
    }
    if (!experiment) return null;

    const statusBadge =
      experiment.status === "completed"
        ? "badge-green"
        : experiment.status === "failed" || experiment.status === "cancelled"
          ? "badge-red"
          : "badge-amber";

    const round = Math.max(1, experiment.currentRound);
    const currentTourId = experiment.rounds.find((r) => r.round === round)?.tournamentId;
    const currentTour = tournaments.find((t) => t.id === currentTourId);
    const roundEstimate = (n: number) => evalFeedbackGames({ ...experiment, players: experiment.competitors.length }, n);
    // Experiments sized by games per strategy hold no feedback tournament after their last round.
    const noFeedback = (n: number) => experiment.feedbackGamesPerStrategy !== undefined && n >= experiment.totalRounds;
    const finalProgress = finalEvaluationProgress(experiment, tournaments);
    const showFinal = experiment.status === "evaluating" || experiment.status === "completed" || (noFeedback(round) && !currentTour);

    const isExpTerminal =
      experiment.status === "completed" || experiment.status === "failed" || experiment.status === "cancelled";
    const expLiveActive = !isExpTerminal && !expError && !actionPending;

    return (
      <div className="eval-shell">
        <div className="card eval-hero-card">
          <div className="card-title" style={{ marginBottom: 10 }}>
            <div className="row" style={{ gap: 8, minWidth: 0 }}>
              <span className="name-wrap" style={{ fontSize: 17 }}>{experiment.name}</span>
              <LiveRefreshBadge
                active={expLiveActive}
                intervalSec={3}
                lastSyncedAt={expSyncedAt}
                inactiveLabel={expError ? "Refresh stalled" : isExpTerminal ? "Finished · idle" : "Paused"}
              />
              <span className={`badge ${statusBadge} mono`}>{statusLabel(experiment.status).toUpperCase()}</span>
              <span className="badge badge-blue mono">
                Round {experiment.currentRound}/{experiment.totalRounds}
              </span>
              {experiment.promptVersions ? (
                <span className="badge badge-neutral mono" title="Guide revisions pinned for every round">
                  Guides {experiment.promptVersions.initial} / {experiment.promptVersions.iterate}
                </span>
              ) : (
                <span className="badge badge-amber mono" title="Created before guide pinning; each task records its own guide">
                  Guides not pinned
                </span>
              )}
            </div>
            <div className="eval-action-bar">
              {rememberedConsoleToken && (
                <button
                  className="btn btn-sm"
                  onClick={() => navigateTo(`/console/${rememberedConsoleToken}`)}
                >
                  ← Console
                </button>
              )}
              <button className="btn btn-sm" onClick={handleCopyEnvLink}>
                {copiedUrl ? "Link Copied!" : "Copy 64-Hex Link"}
              </button>
              <a
                className="btn btn-sm btn-secondary"
                href={envGamePath(experiment.envId, experiment.gameVariant, "leaderboard")}
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo(envGamePath(experiment.envId, experiment.gameVariant, "leaderboard"));
                }}
              >
                Leaderboard
              </a>
              <a
                className="btn btn-sm btn-primary"
                href={envGamePath(experiment.envId, experiment.gameVariant, "arena")}
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo(envGamePath(experiment.envId, experiment.gameVariant, "arena"));
                }}
              >
                Watch Replays
              </a>
            </div>
          </div>

          <div className="eval-kpi-grid">
            <div className="metric-box">
              <div className="metric-val">{experiment.gameVariant === "tactical-fog" ? "Tactical Fog" : "Classic"}</div>
              <div className="metric-lbl">Game Variant</div>
            </div>
            <div className="metric-box">
              <div className="metric-val">{usd.format(experiment.totalCostUsd)}</div>
              <div className="metric-lbl">
                {experiment.costIncomplete ? "Known subtotal" : "Spent"} / {usd.format(experiment.maxTotalCostUsd)} start threshold
              </div>
            </div>
            <div className="metric-box">
              <div className="metric-val">{experiment.competitors.length}</div>
              <div className="metric-lbl">Competitors</div>
            </div>
            <div className="metric-box">
              <div className="metric-val">{timeLimitLabel(experiment.timeoutSec)}</div>
              <div className="metric-lbl">Time Limit per Round</div>
            </div>
            {showFinal ? (
              <div className="metric-box">
                <div className="metric-val">
                  {finalProgress.total ? `${finalProgress.played}/${finalProgress.total}` : finalEvaluationSize(experiment).games}
                </div>
                <div className="metric-lbl">{!finalProgress.total && "Est. "}Final Evaluation Games</div>
              </div>
            ) : (
              <div className="metric-box">
                <div className="metric-val">{currentTour?.totalMatches ?? roundEstimate(round)}</div>
                <div className="metric-lbl">{!currentTour && "Est. "}Round {round} Matches</div>
              </div>
            )}
          </div>

          <EvalExperimentControls
            experiment={experiment}
            runnerStatus={runnerStatus}
            amount={additionalBudget}
            onAmountChange={setAdditionalBudget}
            onAction={canManage && rememberedConsoleToken ? handleAction : undefined}
            pending={actionPending}
          />
          <div className="alert alert-info" style={{ marginTop: 12, marginBottom: 0 }}>
            <strong>Isolated Blind Environment</strong> ·{" "}
            <code className="mono">{experiment.envId.slice(0, 12)}…{experiment.envId.slice(-6)}</code> ·
            Competitor source code is hidden. Agents spar only against built-ins and their own code; they study rivals through earlier rounds' feedback replays.
          </div>

          {actionError && <div className="alert alert-err" role="alert">{actionError}</div>}
          {expError && <div className="alert alert-err" role="alert">{expError}</div>}
          <AutoResumes experiment={experiment} />
          {experiment.errorMessage && (
            <div className="alert alert-err" style={{ marginTop: 10, marginBottom: 0 }}>
              {experiment.errorMessage}
            </div>
          )}
        </div>

        <EvalFinalSection
          experiment={experiment}
          tournaments={tournaments}
          onRun={canManage ? handleFinalEvaluation : undefined}
          onCancel={canManage && rememberedConsoleToken ? () => handleAction("cancel") : undefined}
          pending={actionPending}
        />

        {/* Per-Round Progress: Desktop table + Mobile card stack */}
        {experiment.rounds.map((r) => {
          const tour = r.tournamentId ? tournaments.find((t) => t.id === r.tournamentId) : null;
          return (
            <div key={r.round} className="card">
              <div className="card-title">
                <div className="row" style={{ gap: 8 }}>
                  <span>Round {r.round}</span>
                  <span className="badge badge-neutral" title={FEEDBACK_HINT}>Feedback — not official</span>
                  <span
                    className={`badge ${
                      r.status === "completed"
                        ? "badge-green"
                        : r.status === "failed" || r.status === "cancelled"
                          ? "badge-red"
                          : r.status === "pending"
                            ? "badge-neutral"
                            : "badge-amber"
                    } mono`}
                  >
                    {statusLabel(r.status).toUpperCase()}
                  </span>
                </div>
                {tour ? (
                  <a
                    className="btn btn-sm"
                    href={envGamePath(experiment.envId, experiment.gameVariant, `tournaments/${tour.id}`)}
                    onClick={(e) => {
                      e.preventDefault();
                      navigateTo(envGamePath(experiment.envId, experiment.gameVariant, `tournaments/${tour.id}`));
                    }}
                  >
                    Feedback tournament: {tour.completedMatches}/{tour.totalMatches} →
                  </a>
                ) : noFeedback(r.round) ? (
                  <span className="badge badge-neutral" title="Feedback informs the next round; the final evaluation follows the last round.">
                    No feedback tournament: the final evaluation follows
                  </span>
                ) : (
                  <span className="badge badge-neutral">Est. {roundEstimate(r.round)} matches</span>
                )}
              </div>

              {/* Desktop table */}
              <div className="table-wrap eval-desktop-only">
                <table>
                  <thead>
                    <tr>
                      <th>Competitor</th>
                      <th>Harness / Model</th>
                      <th>Effort</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Tokens / Cache</th>
                      <th>Cost (USD)</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.tasks.map((t) => (
                      <tr key={`${r.round}-${t.competitorKey}`}>
                        <td className="name-wrap" style={{ minWidth: 165 }}>
                          <strong>{t.strategyName}</strong>
                          {t.strategyId && (
                            <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                              {t.strategyId}
                            </div>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          <TaskHarness task={t} />
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {t.effortsObserved.length > 0 ? t.effortsObserved.join(",") : t.reasoningEffort}
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              t.status === "submitted"
                                ? "badge-green"
                                : t.status === "coding"
                                  ? "badge-amber"
                                  : t.status === "failed" || t.status === "cancelled"
                                    ? "badge-red"
                                    : "badge-neutral"
                            } mono`}
                          >
                            {t.status}
                          </span>
                        </td>
                        <td className="mono">
                          <TaskDuration task={t} nowMs={liveNowMs} limitSec={experiment.timeoutSec} />
                          <TaskSubmissions task={t} strategies={strategies} /><TaskAttempts task={t} />
                        </td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {t.inputTokens !== null
                            ? `${Math.round(t.inputTokens / 1000)}k in / ${Math.round((t.outputTokens || 0) / 1000)}k out${
                                t.cacheHitRate !== null ? ` (${Math.round(t.cacheHitRate)}%)` : ""
                              }`
                            : "—"}
                        </td>
                        <td className="mono">
                          <CostDisplay
                            costUsd={t.costUsd}
                            costIncomplete={t.costIncomplete}
                            unmeteredRequests={t.unmeteredRequests}
                            totalRequests={t.totalRequests}
                            decimals={4}
                          />
                        </td>
                        <td style={{ fontSize: 12 }}>
                          <TaskResult task={t} standings={tour?.standings} fallback="—" />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile card stack */}
              <div className="eval-mobile-only">
                {r.tasks.map((t) => (
                  <div key={`m-${r.round}-${t.competitorKey}`} className="eval-mobile-task-card">
                    <div className="eval-mobile-task-head">
                      <strong className="name-wrap">{t.strategyName}</strong>
                      <span
                        className={`badge ${
                          t.status === "submitted"
                            ? "badge-green"
                            : t.status === "coding"
                              ? "badge-amber"
                              : t.status === "failed" || t.status === "cancelled"
                                ? "badge-red"
                                : "badge-neutral"
                        } mono`}
                      >
                        {t.status}
                      </span>
                    </div>
                    <div className="eval-mobile-task-meta mono">
                      <TaskHarness task={t} />
                      <span>· effort: {t.effortsObserved.length > 0 ? t.effortsObserved.join(",") : t.reasoningEffort}</span>
                    </div>
                    <div className="eval-mobile-task-stats mono">
                      <span>⏱ <TaskDuration task={t} nowMs={liveNowMs} limitSec={experiment.timeoutSec} /></span>
                      <TaskSubmissions task={t} strategies={strategies} />
                      <TaskAttempts task={t} />
                      <span>
                        💰{" "}
                        <CostDisplay
                          costUsd={t.costUsd}
                          costIncomplete={t.costIncomplete}
                          unmeteredRequests={t.unmeteredRequests}
                          totalRequests={t.totalRequests}
                          decimals={4}
                        />
                      </span>
                      <span>
                        📊{" "}
                        {t.inputTokens !== null
                          ? `${Math.round(t.inputTokens / 1000)}k/${Math.round((t.outputTokens || 0) / 1000)}k`
                          : "—"}
                        {t.cacheHitRate !== null && ` (${Math.round(t.cacheHitRate)}% cache)`}
                      </span>
                    </div>
                    <TaskResult task={t} standings={tour?.standings} />
                  </div>
                ))}
              </div>

              {tour && tour.standings.length > 0 && (
                <EvalRoundStandings round={r.round} tour={tour} rounds={experiment.rounds} strategies={strategies} />
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // ---- 2. Public `/env/public/eval` without private console token -> Private Gate Notice ----
  if (!isConsoleMode || consoleDenied) {
    return (
      <div className="card" style={{ maxWidth: 680, margin: "0 auto" }}>
        <div className="card-title">
          <span>Private Auto Eval Console</span>
          <span className="badge badge-neutral">Capability URL Protected</span>
        </div>
        <p style={{ marginTop: 0, color: "var(--ink-muted)", fontSize: 13.5 }}>
          {consoleDenied
            ? "This private console token is invalid or revoked."
            : "The Automated Multi-Round Benchmark Console is hosted under a private 64-hex capability URL (/console/<64-hex>) so public visitors cannot trigger paid AI sandbox runs."}
        </p>
        <p style={{ fontSize: 13, color: "var(--ink-subtle)" }}>
          Open your bookmarked private console URL to configure and launch experiments without any password, or open a
          shared 64-hex experiment link (<code>/env/&lt;64-hex&gt;/eval</code>) to watch progress &amp; replays.
        </p>
        <button className="btn btn-primary" onClick={() => navigateTo(envGamePath(ENV_ID_PUBLIC, variant, "arena"))}>
          Return to Public Arena
        </button>
      </div>
    );
  }

  // ---- 3. Private 64-Hex Management Console (`/console/<64-hex>`) ----
  return (
    <EvalConsole
      status={consoleStatus}
      runnerError={runnerError}
      runnerSyncedAt={runnerSyncedAt}
      executionTarget={executionTarget}
      onTargetChange={setExecutionTarget}
      onLaunch={handleCreate}
      recentCount={recentLinks.length}
      skillCatalog={skillCatalog}
    />
  );
};

function localDefaults(clis: EvalCli[], modelsFor: (cli: EvalCli) => string[]): EvalCompetitorInput[] {
  if (!clis.length) return [];
  const [first, second = first] = clis;
  const model = modelsFor(first)[0];
  const other = second === first ? modelsFor(first)[1] : modelsFor(second)[0];
  return [
    { key: "local-1", cli: first, model, reasoningEffort: "high" },
    { key: "local-2", cli: second, model: other ?? model, reasoningEffort: other ? "high" : "medium" }
  ];
}

export const EvalConsole: React.FC<{
  status: EvalConsoleStatus | null;
  executionTarget: EvalTarget;
  onTargetChange: (target: EvalTarget) => void;
  onLaunch: (input: EvalLaunchInput) => Promise<void>;
  runnerError?: string | null;
  runnerSyncedAt?: number | null;
  recentCount?: number;
  /** Published eval skills of every game. */
  skillCatalog?: EvalSkillInfo[];
}> = ({ status, executionTarget, onTargetChange, onLaunch, runnerError, runnerSyncedAt = null, recentCount = 0, skillCatalog = [] }) => {
  const [expVariant, setExpVariant] = useState<GameVariant>("tactical-fog");
  const [totalRounds, setTotalRounds] = useState(3);
  const [feedbackGames, setFeedbackGames] = useState(DEFAULT_FEEDBACK_GAMES_PER_STRATEGY);
  const [finalGames, setFinalGames] = useState(DEFAULT_FINAL_GAMES_PER_STRATEGY);
  const [concurrencyChoice, setConcurrency] = useState<number | null>(null);
  const [sandboxCpus, setSandboxCpus] = useState(DEFAULT_SANDBOX_CPUS);
  const [sandboxMemoryGb, setSandboxMemoryGb] = useState(DEFAULT_SANDBOX_MEMORY_GB);
  const [timeoutSec, setTimeoutSec] = useState(DEFAULT_EVAL_TIME_LIMIT_SEC);
  const [costInput, setCostInput] = useState("20");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [names, setNames] = useState({ cloud: "Tactical Fog — 5-Harness Top Models R1→R3", local: "Local Auto Eval" });
  const [cloudMatrix, setCloudMatrix] = useState(PRESET_MATRICES[0].competitors);
  const [localMatrix, setLocalMatrix] = useState<EvalCompetitorInput[]>([]);

  const serverExperiments = status?.experiments ?? [];
  const runners = status?.runners ?? (status ? { cloud: status } : null);
  const isLocal = executionTarget === "local";
  const runnerStatus = runners?.[executionTarget];
  const runner = runnerStatus?.online ? runnerStatus.runner : null;
  const runnerIssue = runnerError || (!status ? "Checking runner status…"
    : isLocal && !runnerStatus ? "Local Runner is not configured. Choose Cloud or configure Local on the server."
    : !runner && isLocal ? "Local Runner is offline. Start it in WSL and wait for its heartbeat."
    : !runner ? `Cloud Runner is offline. Wait for it to reconnect${runners?.local?.online ? " or choose Local" : ""}.`
    : isLocal && !runner.modelClis ? "Local Runner has not reported its catalog. Wait for a fresh catalog before launching."
    : null);
  const modelsFor = (cli: EvalCli) => !runnerIssue && runner?.clis.includes(cli)
    ? runner.models.filter((m) => m && m === m.trim() && m.length <= 64 && isEvalModelCompatible(cli, m, runner.modelClis))
    : [];
  const activeClis = CLI_OPTIONS.filter((cli) => modelsFor(cli).length > 0);
  const defaults = isLocal ? localDefaults(activeClis, modelsFor) : [];
  const competitors = isLocal ? (localMatrix.length ? localMatrix : defaults) : cloudMatrix;
  const setCompetitors = isLocal ? setLocalMatrix : setCloudMatrix;
  const piCatalog = runner?.modelClis ? runner.piCatalog : undefined;
  const variantSkills = skillCatalog.filter(s => s.variant === expVariant);
  const matrix = competitors.map(c => {
    const cliModels = modelsFor(c.cli);
    const modelAvailable = cliModels.includes(c.model);
    const profiles = modelAvailable ? allowedPiProfiles(c.cli, c.model, piCatalog) : [];
    const unavailableProfile = c.harnessProfile && !profiles.includes(c.harnessProfile) ? c.harnessProfile : undefined;
    const skillsSupported = Boolean(runner?.skillClis?.includes(c.cli));
    const unknownSkills = (c.skills ?? []).filter(id => !variantSkills.some(s => s.id === id));
    return { c, cliModels, modelAvailable, profiles, unavailableProfile, skillsSupported, unknownSkills };
  });
  // Every competitor starts at once unless the operator picks fewer.
  const maxParallel = Math.max(1, competitors.length);
  const concurrency = Math.min(concurrencyChoice ?? maxParallel, maxParallel);
  const memoryFit = sandboxMemoryFit(sandboxMemoryGb, concurrency, runner?.memory);
  const expName = names[executionTarget];
  const setExpName = (name: string) => setNames({ ...names, [executionTarget]: name });

  // Pin the initial Local choices so later heartbeats cannot silently replace an entrant.
  useEffect(() => {
    if (!localMatrix.length && defaults.length) setLocalMatrix(defaults);
  }, [defaults, localMatrix]);

  const limit = maxEvalCompetitors(totalRounds);
  const maxCostUsd = Number(costInput);
  const launchIssue = runnerIssue || (activeClis.length === 0 ? "No compatible models. Check the selected runner’s harnesses and catalog."
    : competitors.length < 2 || competitors.length > limit ? `Choose 2–${limit} competitors.`
    : !Number.isFinite(maxCostUsd) || maxCostUsd < 1 || maxCostUsd > MAX_EVAL_BUDGET_USD
      ? `Start threshold must be between $1 and $${MAX_EVAL_BUDGET_USD}.`
    : !Number.isInteger(timeoutSec) ||
        (timeoutSec !== 0 && (timeoutSec < MIN_EVAL_TIME_LIMIT_SEC || timeoutSec > MAX_EVAL_TIME_LIMIT_SEC))
      ? `Time limit must be none or ${MIN_EVAL_TIME_LIMIT_SEC}–${MAX_EVAL_TIME_LIMIT_SEC} seconds.`
    : matrix.some(row => !row.modelAvailable) ? "Select an available harness and model for each competitor."
    : matrix.some(row => row.unavailableProfile) ? "A selected Pi profile is unavailable. Change the selection or wait for the Runner."
    : matrix.some(row => row.unknownSkills.length) ? "A selected skill is not published for this game. Clear it before launching."
    : matrix.some(row => row.c.skills?.length && !row.skillsSupported)
      ? "The selected Runner cannot mount skills for every harness that has one. Clear them or update its images."
    : finalEvalSizeIssue(evalFinalMatches(competitors.length, totalRounds, finalSeedsPerPair(finalGames, competitors.length * totalRounds))));

  const addCompetitor = () => {
    const cli = activeClis[0];
    if (!cli || competitors.length >= limit) return;
    setCompetitors((prev) => [
      ...prev,
      { key: `comp-${Date.now()}`, cli, model: modelsFor(cli)[0], reasoningEffort: "high" }
    ]);
  };

  const updateCompetitor = (idx: number, patch: Partial<EvalCompetitorInput>) => {
    setCompetitors((prev) =>
      prev.map((c, i) => {
        if (i !== idx) return c;
        const next = { ...c, ...patch };
        if (patch.cli) {
          const models = modelsFor(patch.cli);
          if (!models.includes(next.model)) next.model = models[0] || "";
        }
        // Only an explicit change of CLI or model may clear an incompatible selection, never a heartbeat.
        const pairChanged = next.cli !== c.cli || next.model !== c.model;
        if (!next.harnessProfile || (pairChanged && !allowedPiProfiles(next.cli, next.model, piCatalog).includes(next.harnessProfile))) {
          delete next.harnessProfile;
        }
        return next;
      })
    );
  };

  const removeCompetitor = (idx: number) => {
    setCompetitors((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleCreate = async () => {
    if (submitting || launchIssue) return;
    setFormError(null);
    setSubmitting(true);
    try {
      await onLaunch({
        executionTarget,
        name: expName.trim() || `${expVariant} Auto Eval`,
        gameVariant: expVariant,
        totalRounds,
        feedbackGamesPerStrategy: feedbackGames,
        finalGamesPerStrategy: finalGames,
        swapSeats: true,
        concurrency,
        sandboxCpus,
        sandboxMemoryGb,
        timeoutSec,
        maxTotalCostUsd: maxCostUsd,
        competitors
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const players = competitors.length;
  const plan = { players, totalRounds, swapSeats: true, feedbackGamesPerStrategy: feedbackGames };
  const feedback = Array.from({ length: totalRounds }, (_, i) => evalFeedbackGames(plan, i + 1));
  const feedbackSeeds = (round: number) => feedbackSeedCount(feedbackGames, feedbackEntries(players, round));
  const finalSeeds = finalSeedsPerPair(finalGames, players * totalRounds);
  const finalTotal = evalFinalMatches(players, totalRounds, finalSeeds);
  const finalSplit = evalFinalStageGames(players, totalRounds, finalSeeds);
  const middle = totalRounds === 3 ? "R2" : `R2–R${totalRounds - 1}`;
  const feedbackText = totalRounds === 1 ? "No feedback (one round)"
    : `Feedback R1: ${feedback[0]} games (${feedbackSeeds(1)} seeds per pair)` +
      (totalRounds > 2 ? ` · ${middle}: ${feedback[1]} games${totalRounds > 3 ? " each" : ""} (${feedbackSeeds(2)} seeds)` : "") +
      ` · R${totalRounds}: none`;
  const finalText = `Final: ${finalSeeds} fresh seeds per pair, ${finalTotal} games` +
    (totalRounds > 1 ? ` (${finalSplit.during} during later rounds, ${finalSplit.after} after the last)` : "");
  const estimate = `${feedbackText} · ${finalText} · Total: ${feedback.reduce((a, b) => a + b, finalTotal)} games`;

  return (
    <div className="grid-main eval-console-grid">
      <div className="card">
        <div className="card-title">
          <div>
            <span>Auto Eval Private Console</span>
            <div style={{ fontSize: 12, fontWeight: 500, color: "var(--ink-muted)", marginTop: 2 }}>
              Zero-passcode 64-hex capability console · Bookmark this page for desktop &amp; mobile
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <LiveRefreshBadge
              active={!runnerError && runnerSyncedAt !== null}
              intervalSec={6}
              lastSyncedAt={runnerSyncedAt}
              inactiveLabel={runnerError ? "Refresh stalled" : "Auto-refresh off"}
            />
          </div>
        </div>

        <div className="field">
          <label htmlFor="eval-execution-target">Execution Runner</label>
          <select id="eval-execution-target" value={executionTarget} disabled={submitting}
            onChange={e => { setFormError(null); onTargetChange(e.target.value as EvalTarget); }}>
            <option value="cloud">Cloud</option>
            <option value="local" disabled={!runners?.local}>Local</option>
          </select>
          <div className="row" role="status">
            {(["cloud", "local"] as const).map(target => {
              const view = runners?.[target];
              const state = runnerError ? "Status stale" : !runners ? "Checking…" : !view ? "Not configured"
                : !view.online ? "Offline" : view.runner?.busy ? "Online · Busy" : "Online · Idle";
              return (
                <span key={target} className={`badge ${runnerError || !view ? "badge-neutral" : view.online ? "badge-green" : "badge-red"}`}
                  title={view?.runner?.hostname}>
                  {target === "local" ? "Local" : "Cloud"} · {state}
                </span>
              );
            })}
          </div>
        </div>

        <div className="eval-preset-bar">
          <span className="eval-preset-label">Quick Presets:</span>
          {isLocal && (
            <button type="button" className="btn btn-sm" disabled={!defaults.length} onClick={() => setLocalMatrix(defaults)}>
              Use Local defaults
            </button>
          )}
          {PRESET_MATRICES.filter(p => !isLocal || p.competitors.every(c => modelsFor(c.cli).includes(c.model))).map((p) => (
            <button
              key={p.id}
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setCompetitors(p.competitors.map((c) => ({ ...c })));
                setExpName(`${expVariant === "tactical-fog" ? "Tactical Fog" : "Classic"} — ${p.label}`);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>

        {runnerIssue && (status || runnerError) && <div className="alert alert-err" role="status">{runnerIssue}</div>}
        {formError && <div className="alert alert-err">{formError}</div>}

        <div className="grid-2" style={{ gap: 10 }}>
          <div className="field">
            <label>Experiment Name</label>
            <input type="text" value={expName} onChange={(e) => setExpName(e.target.value)} />
          </div>
          <div className="field">
            <label>Game Variant</label>
            <select value={expVariant} onChange={(e) => setExpVariant(e.target.value as GameVariant)}>
              <option value="tactical-fog">Tactical Fog 2v2 (Fog, Armor, Bushes, Depots, Smoke)</option>
              <option value="classic">Classic Ricochet (1v1 Ricochet Maze)</option>
            </select>
          </div>
        </div>

        <div className="eval-params-grid">
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Rounds (R1→RN)</label>
            <select value={totalRounds} onChange={(e) => setTotalRounds(Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? "Round" : "Rounds"}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-feedback-games" title="Games each strategy plays in a round's feedback tournament; the server sizes its seeds from the entries">
              Feedback Games / Strategy
            </label>
            <select id="eval-feedback-games" value={feedbackGames} onChange={(e) => setFeedbackGames(Number(e.target.value))}>
              {FEEDBACK_GAMES_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n} games
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-final-games" title="The official score: games each strategy plays against every strategy of every round, each pair on fresh seeds of its own, both seats">
              Final Games / Strategy
            </label>
            <select id="eval-final-games" value={finalGames} onChange={(e) => setFinalGames(Number(e.target.value))}>
              {FINAL_GAMES_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n} games
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-parallel">Parallel Sandboxes</label>
            <select id="eval-parallel" value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))}>
              {parallelOptions(maxParallel).map((n) => (
                <option key={n} value={n}>
                  {n} parallel{n === maxParallel ? " (all at once)" : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-cpus">CPU per sandbox</label>
            <select id="eval-cpus" value={sandboxCpus} onChange={e => setSandboxCpus(Number(e.target.value))}>
              {SANDBOX_CPU_OPTIONS.map(n => <option key={n} value={n}>{n} vCPU</option>)}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-memory">Memory per sandbox</label>
            <select id="eval-memory" value={sandboxMemoryGb} onChange={e => setSandboxMemoryGb(Number(e.target.value))}>
              {SANDBOX_MEMORY_GB_OPTIONS.map(n => <option key={n} value={n}>{n} GB, no swap</option>)}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-time-limit">Time limit per round</label>
            <select id="eval-time-limit" value={timeoutSec} onChange={(e) => setTimeoutSec(Number(e.target.value))}>
              {EVAL_TIME_LIMIT_OPTIONS_SEC.map(n => <option key={n} value={n}>{timeLimitLabel(n)}</option>)}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="eval-threshold">Start threshold (USD)</label>
            <input
              id="eval-threshold"
              type="number"
              min={1}
              max={MAX_EVAL_BUDGET_USD}
              step="any"
              value={costInput}
              onChange={(e) => setCostInput(e.target.value)}
            />
          </div>
        </div>
        {memoryFit && (
          <div className={`alert ${memoryFit.level === "never" ? "alert-err" : "alert-warn"}`} role="status"
            style={{ marginTop: 10 }}>
            {memoryFit.message}
          </div>
        )}
        <small>
          Only known costs count toward starting new AI tasks. Running AI tasks finish and can exceed the threshold.
        </small>

        <div className="field" style={{ marginTop: 14 }}>
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
            <label style={{ margin: 0 }}>
              Harness × Model Competitor Matrix ({competitors.length}/{limit} competitors)
            </label>
            <button type="button" className="btn btn-sm btn-secondary"
              disabled={competitors.length >= limit || !activeClis.length} onClick={addCompetitor}>
              + Add Competitor
            </button>
          </div>
          <div role="status" aria-label="Launch estimate"><small className="mono">{estimate}</small></div>
          {totalRounds > 1 && <small>R2+ also seats every strategy from the previous round, so each child plays its own parent.</small>}
          <small> Round tournaments are feedback for the agents, except after the last round; the final evaluation is the official score.</small>

          <div className="eval-comp-list">
            {matrix.map(({ c, cliModels, modelAvailable, profiles, unavailableProfile, skillsSupported, unknownSkills }, idx) => {
              const toggleSkill = (id: string, on: boolean) => {
                const next = (c.skills ?? []).filter(s => s !== id).concat(on ? [id] : []);
                updateCompetitor(idx, { skills: next.length ? next : undefined });
              };
              return (
                <div key={`${c.key}-${idx}`} className="eval-comp-card">
                  <div className="eval-comp-field">
                    <span className="eval-comp-sub">Harness CLI</span>
                    <select
                      value={activeClis.includes(c.cli) ? c.cli : ""}
                      disabled={!activeClis.length}
                      onChange={(e) => updateCompetitor(idx, { cli: e.target.value as EvalCli })}
                    >
                      {!activeClis.includes(c.cli) && <option value="" disabled>{c.cli} (unavailable)</option>}
                      {activeClis.map((cli) => (
                        <option key={cli} value={cli}>
                          {cli === "antigravity" ? "antigravity (agy)" : cli === "grok" ? "grok (Grok Build)" : cli}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="eval-comp-field eval-comp-model">
                    <span className="eval-comp-sub">
                      Model {c.cli === "antigravity" ? "(Gemini native bridge)" : ""}
                    </span>
                    <select
                      value={modelAvailable ? c.model : ""}
                      disabled={!cliModels.length}
                      onChange={(e) => updateCompetitor(idx, { model: e.target.value })}
                    >
                      {!modelAvailable && <option value="" disabled>{c.model} (unavailable)</option>}
                      {cliModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="eval-comp-field eval-comp-effort">
                    <span className="eval-comp-sub">Effort</span>
                    <select
                      value={c.reasoningEffort || "high"}
                      onChange={(e) => updateCompetitor(idx, { reasoningEffort: e.target.value })}
                    >
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                  </div>

                  {(profiles.length > 0 || unavailableProfile) && (
                    <label className="eval-comp-field eval-comp-profile">
                      <span className="eval-comp-sub">Pi profile</span>
                      <select
                        aria-label={`Pi profile for competitor ${idx + 1}`}
                        value={c.harnessProfile ?? ""}
                        onChange={e => updateCompetitor(idx, { harnessProfile: profiles.find(p => p === e.target.value) })}
                      >
                        <option value="">Default (no profile)</option>
                        {unavailableProfile && (
                          <option value={unavailableProfile} disabled>{piProfileLabel(unavailableProfile)} (unavailable)</option>
                        )}
                        {profiles.map(p => <option key={p} value={p}>{piProfileLabel(p)}</option>)}
                      </select>
                    </label>
                  )}

                  {(variantSkills.length > 0 || unknownSkills.length > 0) && (
                    <fieldset className="eval-comp-field eval-comp-skills" aria-label={`Skills for competitor ${idx + 1}`}>
                      <span className="eval-comp-sub">
                        Skills{!skillsSupported && ` (not supported by ${c.cli} on this Runner)`}
                      </span>
                      <div className="eval-skill-options">
                        {variantSkills.map(s => {
                          const checked = Boolean(c.skills?.includes(s.id));
                          return (
                            <label key={s.id} className="eval-skill-option" title={s.description}>
                              <input type="checkbox" checked={checked} disabled={!checked && !skillsSupported}
                                onChange={e => toggleSkill(s.id, e.target.checked)} />
                              <span className="mono">{s.id}</span>
                            </label>
                          );
                        })}
                        {unknownSkills.map(id => (
                          <label key={id} className="eval-skill-option">
                            <input type="checkbox" checked onChange={() => toggleSkill(id, false)} />
                            <span className="mono">{id} (unavailable)</span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  )}

                  <div className="eval-comp-remove">
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={competitors.length <= 2}
                      onClick={() => removeCompetitor(idx)}
                      aria-label="Remove competitor"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {!runnerIssue && launchIssue && <div className="alert alert-err" role="status">{launchIssue}</div>}
        <button
          className="btn btn-primary eval-launch-btn"
          disabled={submitting || Boolean(launchIssue)}
          onClick={handleCreate}
        >
          {submitting
            ? "Creating Isolated 64-Hex Environment..."
            : runnerIssue
              ? isLocal ? "Waiting for Local Runner..." : "Waiting for Host Eval Runner..."
              : `Launch ${totalRounds}-Round Experiment (${competitors.length} Competitors)`}
        </button>
      </div>

      <div className="card">
        <div className="card-title">
          <span>All Private Experiments</span>
          <span className="badge badge-neutral">{serverExperiments.length || recentCount}</span>
        </div>
        <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
          Synced across desktop &amp; phone via this private 64-hex console URL. Public visitors cannot see this list.
        </p>

        {serverExperiments.length === 0 ? (
          <p style={{ fontSize: 13, color: "var(--ink-subtle)" }}>
            No automated experiments launched yet. Pick a preset on the left and tap Launch.
          </p>
        ) : (
          <div className="event-feed" style={{ maxHeight: 540 }}>
            {serverExperiments.map((exp) => {
              const badge =
                exp.status === "completed"
                  ? "badge-green"
                  : exp.status === "failed" || exp.status === "cancelled"
                    ? "badge-red"
                    : "badge-amber";
              return (
                <div
                  key={exp.id}
                  className="event-row eval-exp-item"
                  onClick={() => navigateTo(envGamePath(exp.envId, exp.gameVariant, "eval"))}
                >
                  <div className="matchup-stack" style={{ flex: 1 }}>
                    <div className="row" style={{ gap: 6, justifyContent: "space-between" }}>
                      <strong className="name-wrap">{exp.name}</strong>
                      <PinnedRunner experiment={exp} />
                      <span className={`badge ${badge} mono`}>{statusLabel(exp.status)}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                      {exp.gameVariant} · R{exp.currentRound}/{exp.totalRounds} · {exp.competitors.length} bots ·{" "}
                      {exp.costIncomplete ? "Known subtotal" : "Spent"} {usd.format(exp.totalCostUsd)}
                      {exp.costIncomplete && " + unknown"}
                      {exp.totalCostUsd > exp.maxTotalCostUsd && ` · Overage: ${usd.format(exp.totalCostUsd - exp.maxTotalCostUsd)}`}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
