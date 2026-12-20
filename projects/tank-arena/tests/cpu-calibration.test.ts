import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calibrationFromTrials,
  cpuCalibration,
  getCpuNormalizationScale,
  MAX_CPU_SCALE,
  measureCpuCalibration,
  MIN_CPU_SCALE,
  readThreadCpuUs,
  setCpuNormalizationScaleForTest,
  setThreadCpuClockForTest
} from "../src/sandbox/cpuCalibration.js";

/** A thread clock (µs) whose consecutive start/end reads make trials last `trialUs(i)` for trial i. */
function scriptedClock(trialUs: (i: number) => number): () => number {
  let now = 0;
  let reads = 0;
  return () => {
    if (reads++ % 2 === 1) now += trialUs((reads - 2) / 2);
    return now;
  };
}

// The suite pins CPU_SCALE (vitest.config.ts); these tests measure unless they set it.
const suiteScale = process.env.CPU_SCALE;
beforeEach(() => {
  delete process.env.CPU_SCALE;
  setCpuNormalizationScaleForTest(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (suiteScale === undefined) delete process.env.CPU_SCALE;
  else process.env.CPU_SCALE = suiteScale;
  setThreadCpuClockForTest(null);
  setCpuNormalizationScaleForTest(null);
});

describe("CPU calibration estimator", () => {
  // 300 trials: contended and preempted trials only ever run slower, and a VM clock may rarely under-count one.
  const noisy = (baseUs: number) => (i: number) =>
    i === 7 ? baseUs / 6 : i % 20 === 3 ? baseUs * 4 : i % 3 === 1 ? baseUs * 1.06 : baseUs;

  it("takes a low quantile of trial times, so slow outliers and a rare too-fast reading do not move the scale", () => {
    setThreadCpuClockForTest(scriptedClock(() => 600));
    const clean = measureCpuCalibration();
    setThreadCpuClockForTest(scriptedClock(noisy(600)));
    const outliers = measureCpuCalibration();
    expect(clean).toMatchObject({ source: "measured", trials: 300, spreadPct: 0 });
    expect(outliers.scale).toBe(clean.scale);
    expect(outliers.spreadPct).toBe(0);

    // A host twice as fast reads twice the scale.
    setThreadCpuClockForTest(scriptedClock(noisy(300)));
    expect(measureCpuCalibration().scale).toBeCloseTo(clean.scale * 2, 2);
  });

  it("reports how much slower the median trial ran than the one the scale uses", () => {
    const trials = Array.from({ length: 300 }, (_, i) => (i < 135 ? 0.6 : 0.63));
    expect(calibrationFromTrials(trials)).toMatchObject({ trials: 300, spreadPct: 5 });
  });

  it("clamps impossible readings to the documented range", () => {
    expect(calibrationFromTrials(Array(300).fill(1e-4)).scale).toBe(MAX_CPU_SCALE);
    expect(calibrationFromTrials(Array(300).fill(1e4)).scale).toBe(MIN_CPU_SCALE);
  });

  it("falls back to the wall clock when the thread clock cannot resolve a trial", () => {
    setThreadCpuClockForTest(() => 0);
    const cal = measureCpuCalibration();
    expect(cal.scale).toBeGreaterThan(MIN_CPU_SCALE);
    expect(cal.scale).toBeLessThan(MAX_CPU_SCALE);
  });

  it("measures once per process and caches the result", () => {
    const clock = vi.fn(scriptedClock(() => 600));
    setThreadCpuClockForTest(clock);
    const first = cpuCalibration();
    const reads = clock.mock.calls.length;
    expect(getCpuNormalizationScale()).toBe(first.scale);
    expect(cpuCalibration()).toBe(first);
    expect(clock.mock.calls.length).toBe(reads);
  });
});

describe("CPU_SCALE", () => {
  it("pins the scale without running the benchmark", () => {
    process.env.CPU_SCALE = " 1.75 ";
    setThreadCpuClockForTest(() => {
      throw new Error("The benchmark ran.");
    });
    expect(cpuCalibration()).toEqual({ scale: 1.75, source: "pinned" });
    expect(getCpuNormalizationScale()).toBe(1.75);
  });

  it.each(["fast", "0.1", "50", "-2"])("ignores %s with a warning and measures instead", (value) => {
    process.env.CPU_SCALE = value;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setThreadCpuClockForTest(scriptedClock(() => 600));
    expect(cpuCalibration().source).toBe("measured");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`CPU_SCALE=${value}`));
  });
});

describe("thread CPU clock", () => {
  it("brings the thread's CPU time up to date before reading it", () => {
    const usage = vi.spyOn(process, "cpuUsage");
    const thread = vi.spyOn(process, "threadCpuUsage");
    readThreadCpuUs();
    expect(usage).toHaveBeenCalled();
    expect(usage.mock.invocationCallOrder[0]).toBeLessThan(thread.mock.invocationCallOrder[0]);
  });

  // Without the update Linux advances it only at scheduler ticks: about 5 changes in 20 ms at HZ=250.
  it.runIf(process.platform === "linux")("resolves far finer than a scheduler tick on Linux", () => {
    let last = readThreadCpuUs()!;
    let changes = 0;
    const end = last + 20_000;
    while (last < end) {
      const now = readThreadCpuUs()!;
      if (now !== last) changes++;
      last = now;
    }
    expect(changes).toBeGreaterThan(100);
  });
});
