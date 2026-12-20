import { parentPort, workerData } from "node:worker_threads";
import { ArenaDatabase } from "./db.js";
import type { ScoringJob } from "./finalEvaluation.js";
import { scoreFinalEvaluation } from "./scoring.js";

// Reading every game here keeps a large final's rows off the HTTP thread too.
const { dbPath, key, tournamentIds, entrants, lastRound }: ScoringJob = workerData;
const db = new ArenaDatabase(dbPath, { readOnly: true });
try {
  const games = tournamentIds.flatMap((id) => db.listTournamentGames(id));
  parentPort!.postMessage(scoreFinalEvaluation({ key, entrants, games, lastRound }));
} finally {
  db.close();
}
