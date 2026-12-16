import vm from "node:vm";
import { parentPort } from "node:worker_threads";
import type { StrategyRecord } from "../shared/types.js";
import { executeMatchInProcess } from "./inProcessRunner.js";

const scriptCache = new Map<string, vm.Script>();

interface RunMatchMsg {
  id: number;
  strategies: StrategyRecord[];
  seed: number;
  maxTicks?: number;
}

if (parentPort) {
  parentPort.on("message", (msg: RunMatchMsg) => {
    try {
      const result = executeMatchInProcess(msg.strategies, msg.seed, msg.maxTicks, scriptCache);
      parentPort!.postMessage({
        id: msg.id,
        ok: true,
        replay: result.replay,
        durationMs: result.durationMs
      });
    } catch (err) {
      parentPort!.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });
}
