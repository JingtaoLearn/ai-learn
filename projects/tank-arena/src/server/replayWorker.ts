import { parentPort, workerData } from "node:worker_threads";
import { renderFullReplay, type FullReplayRequest } from "./replayRender.js";

parentPort!.postMessage(renderFullReplay(workerData as FullReplayRequest));
