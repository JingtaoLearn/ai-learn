import React from "react";
import type { EvalCompetitorRoundState, EvalExperimentRecord, EvalTaskAttempt, StrategyRecord } from "../../../src/shared/types";
import { MAX_EVAL_AUTO_RESUMES } from "../../../src/shared/evaluation";
import { formatDurationSec } from "../format";

const ENDINGS: Record<NonNullable<EvalTaskAttempt["reason"]>, string> = {
  completed: "completed",
  interrupted: "interrupted",
  timeout: "timed out",
  error: "failed"
};

function attemptLine(a: EvalTaskAttempt): string {
  const cost = a.costUsd == null ? "cost pending" : `$${a.costUsd.toFixed(4)}${a.costIncomplete ? "+" : ""}`;
  const end = a.endedAt
    ? `${ENDINGS[a.reason ?? "interrupted"]}${a.exitCode == null ? "" : ` (exit ${a.exitCode})`}`
    : "running";
  return `#${a.attempt}${a.cliVersion ? ` · CLI ${a.cliVersion}` : ""} · started ${new Date(a.startedAt).toLocaleString()} · ${formatDurationSec(a.activeSec)} · ${cost} · ${end}`;
}

/** Every sandbox launch of a task, once there is more than one or one was cut off. */
export const TaskAttempts: React.FC<{ task: Pick<EvalCompetitorRoundState, "attemptLog"> }> = ({ task }) => {
  const log = task.attemptLog ?? [];
  if (log.length < 2 && !log.some(a => a.reason === "interrupted")) return null;
  return (
    <details className="eval-attempts">
      <summary>{log.length} attempt{log.length === 1 ? "" : "s"}</summary>
      <ol>
        {log.map(a => <li key={a.attempt}>{attemptLine(a)}</li>)}
      </ol>
    </details>
  );
};

/** "2 h", "90 min" or "No limit" for a time limit in seconds (0 = none). */
export function timeLimitLabel(sec: number | undefined): string {
  if (!sec) return "No limit";
  return sec % 3600 === 0 ? `${sec / 3600} h` : `${Math.round(sec / 60)} min`;
}

/**
 * How many strategies the task's seats submitted, with the first and last times on hover: counted live from
 * `strategies` while it codes, then as the final reconcile recorded it.
 */
export const TaskSubmissions: React.FC<{
  task: Pick<EvalCompetitorRoundState, "status" | "seatIds" | "submissionCount" | "firstSubmittedAt" | "lastSubmittedAt">;
  strategies?: ReadonlyArray<Pick<StrategyRecord, "seatId" | "submittedAt" | "createdAt">>;
}> = ({ task, strategies }) => {
  const live = task.status === "coding" && task.seatIds?.length && strategies?.length
    ? strategies.filter((s) => s.seatId && task.seatIds!.includes(s.seatId)).map((s) => s.submittedAt ?? s.createdAt).sort()
    : null;
  const n = live ? live.length : task.submissionCount;
  if (n === undefined) return null;
  const [first, last] = live ? [live[0], live.at(-1)] : [task.firstSubmittedAt, task.lastSubmittedAt];
  const times = first && last
    ? `First ${new Date(first).toLocaleString()}, last ${new Date(last).toLocaleString()}`
    : "The agent never submitted";
  const label = `${n} submission${n === 1 ? "" : "s"}${live ? " so far" : ""}`;
  return <div className="eval-submissions" title={times}>{label}</div>;
};

export const AutoResumes: React.FC<{ experiment: Pick<EvalExperimentRecord, "autoResumes"> }> = ({ experiment }) => {
  const count = experiment.autoResumes ?? 0;
  if (!count) return null;
  return (
    <div className="alert alert-info" role="status" style={{ marginTop: 10, marginBottom: 0 }}>
      Automatic resumes after a silent Runner: {count} of {MAX_EVAL_AUTO_RESUMES}.
      {count >= MAX_EVAL_AUTO_RESUMES && " The next interruption pauses the experiment for an operator."}
    </div>
  );
};
