import React from "react";
import type { EvalCompetitorRoundState, EvalExperimentRecord, EvalTaskAttempt } from "../../../src/shared/types";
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
  return `#${a.attempt} · started ${new Date(a.startedAt).toLocaleString()} · ${formatDurationSec(a.activeSec)} · ${cost} · ${end}`;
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
