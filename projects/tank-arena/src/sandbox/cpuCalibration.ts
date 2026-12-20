import type { CpuCalibrationInfo } from "../shared/types.js";

/**
 * CPU-speed normalization (`normalizedMs = rawThreadCpuMs * scale`), measured once per process and shared by its match
 * threads, or pinned by `CPU_SCALE`. Preemption, interrupts and a busy SMT sibling only add time, so the scale comes
 * from a low quantile of short benchmark trials; not the minimum, which a VM's clock occasionally under-counts.
 */

/** Slowest host the normalization accounts for, and the lower clamp: the pool's per-match hard timeout assumes none slower. */
export const MIN_CPU_SCALE = 0.5;
/** Upper clamp, a guard against broken clocks: current x86 hosts should read about 1 to 4 (2.72 on an EPYC 7763 devbox). */
export const MAX_CPU_SCALE = 8;

const TRIAL_ITERATIONS = 50_000;
const WARMUP_TRIALS = 5;
const BATCHES = 30;
const TRIALS_PER_BATCH = 10;
// Pausing between batches lets the scheduler move the thread off a contended core.
const BATCH_PAUSE_MS = 3;
const TRIAL_QUANTILE = 0.03;
/**
 * The trial time that maps to scale 1. The scale used to be 12 ms over one cold 250k-iteration run; this keeps a host
 * where that run puts it on a precise clock (EPYC 7763 devbox: cold run 4.41 ms, trial 0.594 ms, scale 2.72).
 */
const REFERENCE_TRIAL_MS = 1.617;

type CpuUsage = () => { user: number; system: number };
const proc = process as unknown as { threadCpuUsage?: CpuUsage };

let threadCpuClockForTest: (() => number) | null = null;
let cached: CpuCalibrationInfo | null = null;
// Keeps the benchmark's result alive, so it cannot be optimized away.
let benchmarkSink = 0;

/** This thread's CPU time in µs, or null where Node has no `process.threadCpuUsage`. */
export function readThreadCpuUs(): number | null {
  if (threadCpuClockForTest) return threadCpuClockForTest();
  const read = proc.threadCpuUsage;
  if (typeof read !== "function") return null;
  // Linux adds a running thread's CPU time only at scheduler ticks (4 ms at HZ=250); a process-wide read adds it now.
  process.cpuUsage();
  const u = read();
  return u.user + u.system;
}

/** Test hook: read this thread's CPU time (µs) from `clock`; null restores the OS clock. */
export function setThreadCpuClockForTest(clock: (() => number) | null): void {
  threadCpuClockForTest = clock;
}

/** Test hook: pin the scale, or clear it with null so the next use calibrates again. */
export function setCpuNormalizationScaleForTest(scale: number | null): void {
  cached = scale === null ? null : { scale, source: "pinned" };
}

/** Match threads take the scale their process measured, so all of a host's matches charge alike. */
export function adoptCpuScale(scale: number): void {
  if (cached?.scale !== scale) cached = { scale, source: "pinned" };
}

function geometryKernel(iterations: number, acc: number): number {
  for (let i = 1; i <= iterations; i++) {
    const x = (i & 1023) * 0.001 + acc * 1e-6;
    const y = ((i * 7) & 1023) * 0.001;
    acc += Math.sqrt(x * x + y * y) * 0.0001;
  }
  return acc;
}

const lowTrialMs = (sorted: readonly number[]) => sorted[Math.floor(TRIAL_QUANTILE * (sorted.length - 1))];

/** The calibration of a set of benchmark trial times (ms), which must resolve its low quantile above 0. */
export function calibrationFromTrials(trialsMs: readonly number[]): CpuCalibrationInfo {
  const sorted = [...trialsMs].sort((a, b) => a - b);
  const low = lowTrialMs(sorted);
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  const scale = Math.min(MAX_CPU_SCALE, Math.max(MIN_CPU_SCALE, REFERENCE_TRIAL_MS / low));
  return {
    scale: Number(scale.toFixed(3)),
    source: "measured",
    trials: sorted.length,
    spreadPct: Number((((median - low) / low) * 100).toFixed(1))
  };
}

function runTrials(clockUs: () => number): number[] {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let acc = 0.123456;
  for (let i = 0; i < WARMUP_TRIALS; i++) acc = geometryKernel(TRIAL_ITERATIONS, acc);
  const trialsMs: number[] = [];
  for (let b = 0; b < BATCHES; b++) {
    if (b > 0) Atomics.wait(pause, 0, 0, BATCH_PAUSE_MS);
    for (let i = 0; i < TRIALS_PER_BATCH; i++) {
      const start = clockUs();
      acc = geometryKernel(TRIAL_ITERATIONS, acc);
      trialsMs.push((clockUs() - start) / 1000);
    }
  }
  benchmarkSink = acc;
  return trialsMs;
}

const wallClockUs = () => performance.now() * 1000;

/** Runs the benchmark (about 0.3 s) on this thread's CPU clock where it is fine-grained (Linux), else on the wall clock. */
export function measureCpuCalibration(): CpuCalibrationInfo {
  const onThread = threadCpuClockForTest !== null || (process.platform === "linux" && readThreadCpuUs() !== null);
  const trials = runTrials(onThread ? () => readThreadCpuUs()! : wallClockUs);
  // A thread clock too coarse for a trial reads most of them as 0.
  const resolved = lowTrialMs([...trials].sort((a, b) => a - b)) > 0;
  return calibrationFromTrials(resolved ? trials : runTrials(wallClockUs));
}

/** `CPU_SCALE` when it holds a scale within the clamps; anything else is ignored with a warning. */
function pinnedScale(): CpuCalibrationInfo | null {
  const raw = process.env.CPU_SCALE?.trim();
  if (!raw) return null;
  const scale = Number(raw);
  if (Number.isFinite(scale) && scale >= MIN_CPU_SCALE && scale <= MAX_CPU_SCALE) return { scale, source: "pinned" };
  console.warn(`Ignoring CPU_SCALE=${raw}: it must be a number from ${MIN_CPU_SCALE} to ${MAX_CPU_SCALE}. Measuring instead.`);
  return null;
}

/** This process's calibration: pinned by `CPU_SCALE`, else measured on first use and cached. */
export function cpuCalibration(): CpuCalibrationInfo {
  cached ??= pinnedScale() ?? measureCpuCalibration();
  return cached;
}

/** `cpuScale` such that `normalizedMs = rawThreadCpuMs * cpuScale`: above 1 on CPUs faster than the reference. */
export function getCpuNormalizationScale(): number {
  return cpuCalibration().scale;
}
