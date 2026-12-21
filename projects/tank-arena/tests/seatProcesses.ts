import { execFileSync } from "node:child_process";
import fs from "node:fs";

/** CPU time (ms) used so far by each seat process this test process forked, from any thread, by pid. */
export function seatProcessCpuMs(): Map<number, number> {
  const cpu = new Map<number, number>();
  if (process.platform === "win32") {
    const script = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | ` +
      `Where-Object { $_.CommandLine -like '*seatHost*' } | ForEach-Object { '{0} {1}' -f $_.ProcessId, ($_.UserModeTime + $_.KernelModeTime) }`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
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
 * Ends the seat process that is using the most CPU, as a native crash would (SIGSEGV; Windows can only terminate
 * it), once one has used at least `minMs` of CPU between two samples. Resolves with its pid.
 */
export async function crashBusiestSeat(minMs = 100, timeoutMs = 30_000): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const before = seatProcessCpuMs();
    await new Promise((resolve) => setTimeout(resolve, 300));
    let busiest = 0;
    let most = minMs;
    for (const [pid, ms] of seatProcessCpuMs()) {
      const used = ms - (before.get(pid) ?? ms);
      if (used >= most) [busiest, most] = [pid, used];
    }
    if (busiest) {
      process.kill(busiest, process.platform === "win32" ? "SIGKILL" : "SIGSEGV");
      return busiest;
    }
  }
  throw new Error("No seat process got busy enough to pick.");
}
