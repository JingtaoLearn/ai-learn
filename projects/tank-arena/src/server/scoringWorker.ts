import { parentPort, workerData } from "node:worker_threads";
import { ArenaDatabase } from "./db.js";
import type { ScoringJob } from "./finalEvaluation.js";
import { scoreFinalEvaluation } from "./scoring.js";

// Reading every game here keeps a large final's rows off the HTTP thread too.
const { dbPath, tournamentId, entrants, lastRound }: ScoringJob = workerData;
const db = new ArenaDatabase(dbPath, { readOnly: true });
try {
  const games = db.listTournamentGames(tournamentId);
  parentPort!.postMessage(scoreFinalEvaluation({ key: tournamentId, entrants, games, lastRound }));
} finally {
  db.close();
}
