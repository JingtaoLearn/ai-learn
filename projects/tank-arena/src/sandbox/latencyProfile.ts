import type { ValidationLatencyProfile, ValidationStage } from "../shared/types.js";
import { FIRST_CALL_CPU_WEIGHT, thinkTicksFor, type ThinkingLatencyConfig } from "./genericDriver.js";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const round3 = (n: number) => Number(n.toFixed(3));

/** Charges each run's decisions exactly as the match driver would (each run is one match). */
export function profileValidationLatency(
  runs: number[][],
  cfg: ThinkingLatencyConfig,
  measure: ValidationLatencyProfile["measure"]
): ValidationLatencyProfile {
  const all = runs.flat().sort((a, b) => a - b);
  let stalledDecisions = 0;
  let stalledTicks = 0;
  let matchTicks = 0;
  let maxThinkTicks = 0;
  for (const run of runs) {
    run.forEach((ms, i) => {
      const ticks = thinkTicksFor(i === 0 ? ms * FIRST_CALL_CPU_WEIGHT : ms, cfg);
      matchTicks += ticks;
      stalledTicks += ticks - 1;
      if (ticks > 1) stalledDecisions++;
      maxThinkTicks = Math.max(maxThinkTicks, ticks);
    });
  }
  return {
    measure,
    unitCpuMs: cfg.unitCpuMs,
    decisions: all.length,
    p50Ms: round3(percentile(all, 50)),
    p95Ms: round3(percentile(all, 95)),
    p99Ms: round3(percentile(all, 99)),
    peakMs: round3(all.at(-1) ?? 0),
    stalledDecisions,
    estimatedStalledTicks: stalledTicks,
    estimatedMatchTicks: matchTicks,
    stallFraction: matchTicks > 0 ? round3(stalledTicks / matchTicks) : 0,
    maxThinkTicks
  };
}

export function latencyStage(
  label: string,
  smokePassed: boolean,
  avgMs: number,
  /** In the profile's measure, like the cap. */
  peakMs: number,
  hardCapMs: number,
  p: ValidationLatencyProfile
): ValidationStage {
  const passed = smokePassed && peakMs <= hardCapMs;
  if (!passed) {
    return {
      stage: "latency_budget",
      label,
      passed,
      message: smokePassed
        ? `Exceeded the hard cap: peak ${peakMs}ms (hard cap ${hardCapMs}ms).`
        : "Skipped because smoke simulation failed."
    };
  }
  const timings = `Validation sample of ${p.decisions} decisions: avg ${avgMs}ms, p50 ${p.p50Ms}ms, p95 ${p.p95Ms}ms, p99 ${p.p99Ms}ms, peak ${p.peakMs}ms`;
  const charging = `match charging: ceil(ms / ${p.unitCpuMs}ms) ticks per decision, first call x${FIRST_CALL_CPU_WEIGHT}`;
  const stalls =
    p.estimatedStalledTicks === 0
      ? `estimated stalled ticks 0 of ${p.estimatedMatchTicks} (${charging})`
      : `estimated stalled ticks ${p.estimatedStalledTicks} of ${p.estimatedMatchTicks} (${(p.stallFraction * 100).toFixed(1)}%) from ${p.stalledDecisions} slow decisions, longest ${p.maxThinkTicks} ticks (${charging}); stalled tanks coast with fire off`;
  const measure =
    p.measure === "thread-cpu"
      ? "Measured as normalized thread CPU like matches; match timings still vary with state."
      : "Measured as worker wall-clock; matches charge normalized thread CPU, so match stalls can differ.";
  return { stage: "latency_budget", label, passed, message: `${timings}; ${stalls}. ${measure}` };
}
