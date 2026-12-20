import { parentPort, workerData } from "node:worker_threads";
import { scoreFinalEvaluation } from "./scoring.js";

parentPort!.postMessage(scoreFinalEvaluation(workerData));
