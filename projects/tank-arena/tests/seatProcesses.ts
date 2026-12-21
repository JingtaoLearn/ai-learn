import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * CPU time (ms) used so far by each seat process this test process started, from any thread, by pid. Asynchronous, so
 * a match this thread steps keeps playing while Windows answers.
 */
export async function seatProcessCpuMs(): Promise<Map<number, number>> {
  const cpu = new Map<number, number>();
  if (process.platform === "win32") {
    const script = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | ` +
      `Where-Object { $_.CommandLine -like '*seatHost*' } | ForEach-Object { '{0} {1}' -f $_.ProcessId, ($_.UserModeTime + $_.KernelModeTime) }`;
    const { stdout: out } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const [pid, ticks] = line.trim().split(" ").map(Number);
      // 100 ns units.
      if (pid) cpu.set(pid, ticks / 1e4);
    }
    return cpu;
  }
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
      // Fields after the parenthesized name: state, ppid, ... utime (12th), stime (13th), in 10 ms ticks.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[1]) !== process.pid || !fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").includes("seatHost")) continue;
      cpu.set(Number(entry), (Number(fields[11]) + Number(fields[12])) * 10);
    } catch {
      // It exited meanwhile.
    }
  }
  return cpu;
}

/**
 * The seat process that spends most of two windows in a row on CPU, as a spinning strategy does and neither an idle
 * seat nor a starting process does.
 */
export async function busySeat(timeoutMs = 30_000): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  let candidate = 0;
  let before = await seatProcessCpuMs();
  let from = performance.now();
  while (performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const now = await seatProcessCpuMs();
    const windowMs = performance.now() - from;
    let busiest = 0;
    let most = windowMs / 2;
    for (const [pid, ms] of now) {
      const used = ms - (before.get(pid) ?? ms);
      if (used >= most) [busiest, most] = [pid, used];
    }
    if (busiest && busiest === candidate) return busiest;
    [candidate, before, from] = [busiest, now, performance.now()];
  }
  throw new Error("No seat process stayed busy enough to pick.");
}

/** Sends `signal` to the busy seat process; resolves with its pid. */
export async function killBusiestSeat(signal: NodeJS.Signals): Promise<number> {
  const pid = await busySeat();
  process.kill(pid, signal);
  return pid;
}

/** Resolves once none of `pids` is running any more; rejects after `timeoutMs`. */
export async function seatsExit(pids: Iterable<number>, timeoutMs = 15_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const waiting = new Set(pids);
  while (performance.now() < deadline) {
    const running = await seatProcessCpuMs();
    for (const pid of [...waiting]) if (!running.has(pid)) waiting.delete(pid);
    if (!waiting.size) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Seat processes still running: ${[...waiting].join(", ")}.`);
}
