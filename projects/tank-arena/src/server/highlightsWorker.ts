import { parentPort, workerData } from "node:worker_threads";
import { ArenaDatabase } from "./db.js";
import type { HighlightBackfillRequest, HighlightBackfillResult } from "./highlightBackfill.js";

const { dbPath, ids }: HighlightBackfillRequest = workerData;
const db = new ArenaDatabase(dbPath, { readOnly: true });
try {
  const result: HighlightBackfillResult = ids.map((id) => ({ id, highlights: db.computeMatchHighlights(id) }));
  parentPort!.postMessage(result);
} finally {
  db.close();
}
