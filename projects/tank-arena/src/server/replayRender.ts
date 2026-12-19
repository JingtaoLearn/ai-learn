import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { hydrateMatchReplay } from "../engine/hydrateReplay.js";
import type { MatchReplay } from "../shared/types.js";

export type RenderedJson = { gzip: true; body: Uint8Array } | { gzip: false; body: string };

export interface FullReplayRequest {
  summary: unknown;
  replay: MatchReplay;
  acceptsGzip: boolean;
}

/** JSON body, gzipped when the client accepts it and it is large enough to pay off. */
export function renderJson(payload: unknown, acceptsGzip: boolean): RenderedJson {
  const json = JSON.stringify(payload);
  if (acceptsGzip && json.length >= 16384) return { body: zlib.gzipSync(json, { level: 6 }), gzip: true };
  return { body: json, gzip: false };
}

export function renderFullReplay({ summary, replay, acceptsGzip }: FullReplayRequest): RenderedJson {
  return renderJson({ summary, replay: hydrateMatchReplay(replay) }, acceptsGzip);
}

// Re-simulating a long replay takes ~200 ms, so hydrate and serialize it off the HTTP thread, one at a time.
export function createFullReplayRenderer() {
  const workerUrl = new URL("./replayWorker.js", import.meta.url);
  let idle = Promise.resolve();
  return (request: FullReplayRequest): Promise<RenderedJson> => {
    if (!existsSync(workerUrl)) return Promise.resolve(renderFullReplay(request));
    const job = idle.then(() => new Promise<RenderedJson>((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData: request });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Replay worker exited without a result (${code}).`)));
    }));
    // Surface this failure to its caller without poisoning subsequent requests.
    idle = job.then(() => undefined, () => undefined);
    return job;
  };
}
