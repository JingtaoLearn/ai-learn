import { parentPort, workerData } from "node:worker_threads";
import type { MatchReplay } from "../shared/types.js";
import { renderFullReplay, type ReplayWorkerData } from "./replayRender.js";

const { summary, replayJson } = workerData as ReplayWorkerData;
parentPort!.postMessage(renderFullReplay({ summary, replay: JSON.parse(replayJson) as MatchReplay, acceptsGzip: true }));
