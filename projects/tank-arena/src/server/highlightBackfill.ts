import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { MatchHighlights } from "../shared/types.js";
import type { ArenaDatabase } from "./db.js";

export interface HighlightBackfillRequest {
  dbPath: string;
  ids: string[];
}

export type HighlightBackfillResult = Array<{ id: string; highlights: MatchHighlights | null }>;

const BATCH_SIZE = 20;
const BATCH_PAUSE_MS = 1_000;
const IDLE_RECHECK_MS = 5 * 60_000;

/**
 * Fills highlights for matches stored without them (older rows, or compact replays from an older
 * remote worker). Hydrating a replay re-simulates the match, so it runs in a worker thread in small,
 * paced batches instead of on the request path.
 */
export function startHighlightBackfill(db: ArenaDatabase, dbPath: string) {
  const workerUrl = new URL("./highlightsWorker.js", import.meta.url);
  const inProcess = dbPath === ":memory:" || !existsSync(workerUrl);
  let stopped = false;
  let running: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;

  const compute = (ids: string[]): Promise<HighlightBackfillResult> => {
    if (inProcess) return Promise.resolve(ids.map((id) => ({ id, highlights: db.computeMatchHighlights(id) })));
    return new Promise((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData: { dbPath, ids } satisfies HighlightBackfillRequest });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Highlight worker exited without a result (${code}).`)));
    });
  };

  const sleep = (ms: number) => new Promise<void>((resolve) => {
    wake = resolve;
    timer = setTimeout(resolve, ms);
    timer.unref();
  });

  const loop = async () => {
    while (!stopped) {
      const ids = db.listMatchIdsMissingHighlights(BATCH_SIZE);
      if (ids.length === 0) {
        await sleep(IDLE_RECHECK_MS);
        continue;
      }
      try {
        for (const { id, highlights } of await compute(ids)) db.setMatchHighlights(id, highlights);
      } catch (err) {
        console.error("[highlights] Backfill batch failed:", err instanceof Error ? err.message : err);
        await sleep(IDLE_RECHECK_MS);
        continue;
      }
      await sleep(BATCH_PAUSE_MS);
    }
  };

  const ensureRunning = () => {
    if (stopped || running) return;
    running = loop().finally(() => {
      running = null;
    });
  };

  return {
    /** Start now instead of at the next idle recheck, e.g. after storing a match without highlights. */
    kick() {
      if (timer) clearTimeout(timer);
      wake?.();
      ensureRunning();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      wake?.();
      await running;
    }
  };
}
