import { parentPort } from "node:worker_threads";
import type { StrategyRecord } from "../shared/types.js";
import { adoptCpuScale } from "./cpuCalibration.js";
import { playMatchInSeats } from "./inProcessRunner.js";
import { SeatHostFaultError, SeatProcessPool } from "./seatProcess.js";

// This thread steps the simulation; every strategy runs in a process of its own, kept for later matches.
const seats = new SeatProcessPool();

interface RunMatchMsg {
  id: number;
  strategies: StrategyRecord[];
  seed: number;
  maxTicks?: number;
  cpuScale?: number;
}

if (parentPort) {
  parentPort.on("message", async (msg: RunMatchMsg) => {
    try {
      if (typeof msg.cpuScale === "number") adoptCpuScale(msg.cpuScale);
      const cpu = process.threadCpuUsage?.();
      const { replay, durationMs, seatCpuUs } = await playMatchInSeats(msg.strategies, msg.seed, msg.maxTicks, seats);
      const used = cpu && process.threadCpuUsage(cpu);
      parentPort!.postMessage({
        id: msg.id,
        ok: true,
        replay,
        durationMs,
        cpuMs: used ? Math.round((used.user + used.system + seatCpuUs) / 1000) : undefined
      });
    } catch (err) {
      parentPort!.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        hostFault: err instanceof SeatHostFaultError
      });
    }
  });
}
