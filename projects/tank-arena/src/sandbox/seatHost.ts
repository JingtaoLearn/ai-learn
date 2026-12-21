import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import type { SeatRequest } from "./seatRuntime.js";

/** A seat process: serves one strategy (`StrategySeat`) to the match or validation that forked it. */

// Compiled, the runtime is the .js beside this file; under Vitest Node runs both from their TypeScript source.
const extension = path.extname(fileURLToPath(import.meta.url));
const { StrategySeat } = (await import(`./seatRuntime${extension}`)) as typeof import("./seatRuntime.js");

// Under memory pressure the kernel then kills a seat before the server.
if (process.platform === "linux") {
  try {
    fs.writeFileSync("/proc/self/oom_score_adj", "1000");
  } catch {
    // Not permitted here; the heap limit still applies.
  }
}

let seat = new StrategySeat();
let cpuFrom = process.cpuUsage();

process.on("message", (req: SeatRequest | { op: "release" }) => {
  if (req.op === "release") {
    // A fresh seat drops the finished match's sandbox.
    seat = new StrategySeat();
    const used = process.cpuUsage(cpuFrom);
    cpuFrom = process.cpuUsage();
    process.send!({ cpuUs: used.user + used.system, heapUsedBytes: v8.getHeapStatistics().used_heap_size });
    return;
  }
  process.send!(seat.handle(req));
});
// The match or validation that forked this seat is gone.
process.on("disconnect", () => process.exit(0));
process.send!({ ready: true });
