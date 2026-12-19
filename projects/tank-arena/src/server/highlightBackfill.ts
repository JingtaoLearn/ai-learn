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

// Hydrating a replay re-simulates the match, so this runs in a worker thread, in paced batches.
export function startHighlightBackfill(db: ArenaDatabase, dbPath: string) {
  const workerUrl = new URL("./highlightsWorker.js", import.meta.url);
  const inProcess = dbPath === ":memory:" || !existsSync(workerUrl);
  let stopped = false;
  let running: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  let wakeIdle: (() => void) | null = null;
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

  const sleep = (ms: number, idle: boolean) => new Promise<void>((resolve) => {
    wake = resolve;
    wakeIdle = idle ? resolve : null;
    timer = setTimeout(resolve, ms);
    timer.unref();
  });

  const store = async (ids: string[]) => {
    try {
      for (const { id, highlights } of await compute(ids)) db.setMatchHighlights(id, highlights);
    } catch (err) {
      if (ids.length === 1) {
        // A replay that crashes the worker on its own is given up, not retried forever.
        console.error(`[highlights] Giving up on ${ids[0]}:`, err instanceof Error ? err.message : err);
        db.setMatchHighlights(ids[0], null);
        return;
      }
      for (const id of ids) await store([id]);
    }
  };

  const loop = async () => {
    while (!stopped) {
      const ids = db.listMatchIdsMissingHighlights(BATCH_SIZE);
      if (ids.length === 0) {
        await sleep(IDLE_RECHECK_MS, true);
        continue;
      }
      await store(ids);
      await sleep(BATCH_PAUSE_MS, false);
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
      if (wakeIdle && timer) {
        clearTimeout(timer);
        wakeIdle();
      }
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
