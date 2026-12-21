import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
import type { SeatRequest } from "./seatRuntime.js";

/** A seat process: serves one strategy (`StrategySeat`) to the match or validation that forked it. */

// Compiled, the runtime is the .js beside this file; under Vitest Node runs both from their TypeScript source.
const extension = path.extname(fileURLToPath(import.meta.url));
const { MAX_OUTSIDE_HEAP_BYTES, StrategySeat, threadCpuUs } = (await import(`./seatRuntime${extension}`)) as typeof import("./seatRuntime.js");

// With --expose-gc every sandbox would get a gc it cannot delete; the flag is on only while this takes one.
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
v8.setFlagsFromString("--no-expose-gc");

// Under memory pressure the kernel then kills a seat before the server.
if (process.platform === "linux") {
  try {
    fs.writeFileSync("/proc/self/oom_score_adj", "1000");
  } catch {
    // Not permitted here; the heap limit still applies.
  }
}

/** This thread's CPU time (µs), the measure a match thread charges, else the process's. */
function cpuUs(): number {
  const thread = threadCpuUs();
  if (thread !== null) return thread;
  const used = process.cpuUsage();
  return used.user + used.system;
}

/** ArrayBuffer contents the process holds, after collecting any the strategy dropped. */
function outsideHeapBytes(): number {
  const held = process.memoryUsage().arrayBuffers;
  if (held <= MAX_OUTSIDE_HEAP_BYTES) return held;
  gc();
  return process.memoryUsage().arrayBuffers;
}

let seat = new StrategySeat();
let cpuFrom = cpuUs();

process.on("message", (req: SeatRequest | { op: "release" }) => {
  if (req.op === "release") {
    // A fresh seat drops the finished match's sandbox; collecting it now keeps its garbage off the next match's time.
    seat = new StrategySeat();
    gc();
    const now = cpuUs();
    process.send!({ cpuUs: now - cpuFrom, heapUsedBytes: v8.getHeapStatistics().used_heap_size, outsideHeapBytes: outsideHeapBytes() });
    cpuFrom = now;
    return;
  }
  const reply = seat.handle(req);
  const outside = outsideHeapBytes();
  process.send!(outside > MAX_OUTSIDE_HEAP_BYTES ? { outsideHeapBytes: outside } : reply);
});
// The match or validation that forked this seat is gone.
process.on("disconnect", () => process.exit(0));
process.send!({ ready: true });
