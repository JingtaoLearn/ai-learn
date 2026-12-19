import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import type { StrategyRecord } from "../shared/types.js";
import { setActorProbe } from "./genericDriver.js";
import { executeMatchInProcess } from "./inProcessRunner.js";
import { executeTacticalMatchInProcess } from "./tacticalRunner.js";

const scriptCache = new Map<string, vm.Script>();
if (workerData?.actorProbe) setActorProbe(new Int32Array(workerData.actorProbe as SharedArrayBuffer));

interface RunMatchMsg {
  id: number;
  strategies: StrategyRecord[];
  seed: number;
  maxTicks?: number;
  forfeits?: Array<string | null>;
}

if (parentPort) {
  parentPort.on("message", (msg: RunMatchMsg) => {
    try {
      const isTactical = msg.strategies[0]?.gameVariant === "tactical-fog";
      const result = isTactical
        ? executeTacticalMatchInProcess(msg.strategies, msg.seed, msg.maxTicks, scriptCache, msg.forfeits)
        : executeMatchInProcess(msg.strategies, msg.seed, msg.maxTicks, scriptCache, msg.forfeits);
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
