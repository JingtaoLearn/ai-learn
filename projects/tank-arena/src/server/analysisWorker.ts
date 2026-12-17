import { parentPort, workerData } from "node:worker_threads";
import { buildStrategyAnalysis, type AnalysisRequest } from "./analysis.js";
import { ArenaDatabase } from "./db.js";

const { dbPath, strategyId, baseUrl, envId, tournamentId }: AnalysisRequest = workerData;
const db = new ArenaDatabase(dbPath, { readOnly: true });
try {
  const strategy = db.getStrategy(strategyId, envId);
  if (!strategy) throw new Error("Strategy no longer available.");
  parentPort!.postMessage(buildStrategyAnalysis(db, strategy, baseUrl, envId, tournamentId));
} finally {
  db.close();
}
