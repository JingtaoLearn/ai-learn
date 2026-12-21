import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { hydrateMatchReplay } from "../engine/hydrateReplay.js";
import type { MatchReplay, MatchSummary } from "../shared/types.js";
import { WorkQueue } from "./workQueue.js";

export type RenderedJson = { gzip: true; body: Uint8Array } | { gzip: false; body: string | Uint8Array };

export interface FullReplayRequest {
  summary: unknown;
  replay: MatchReplay;
  acceptsGzip: boolean;
}

/** What a render worker receives: the stored JSON, so the request thread never parses a replay. */
export interface ReplayWorkerData {
  summary: unknown;
  replayJson: string;
}

const GZIP_MIN_BYTES = 16384;
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/** JSON body, gzipped when the client accepts it and it is large enough to pay off. */
export function renderJson(payload: unknown, acceptsGzip: boolean): RenderedJson {
  const json = JSON.stringify(payload);
  if (acceptsGzip && json.length >= GZIP_MIN_BYTES) return { body: zlib.gzipSync(json, { level: 6 }), gzip: true };
  return { body: json, gzip: false };
}

/** Like renderJson for text that is already JSON, compressing on the libuv pool instead of the request thread. */
export async function renderJsonText(json: string, acceptsGzip: boolean): Promise<RenderedJson> {
  if (acceptsGzip && json.length >= GZIP_MIN_BYTES) return { body: await gzip(json, { level: 6 }), gzip: true };
  return { body: json, gzip: false };
}

export function renderFullReplay({ summary, replay, acceptsGzip }: FullReplayRequest): RenderedJson {
  return renderJson({ summary, replay: hydrateMatchReplay(replay) }, acceptsGzip);
}

/** Least recently used first out, bounded by total body bytes. */
class ByteLru<V> {
  private entries = new Map<string, { value: V; bytes: number }>();
  private bytes = 0;
  constructor(private readonly maxBytes: number) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes: number): void {
    // One huge body must not flush the whole cache.
    if (bytes > this.maxBytes / 8) return;
    const old = this.entries.get(key);
    if (old) this.bytes -= old.bytes;
    this.entries.delete(key);
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }

  status(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes };
  }
}

export interface ReplayRendererOptions {
  cacheBytes?: number;
  concurrency?: number;
  maxQueued?: number;
  /** Renders one session may have queued or running. */
  perPrincipal?: number;
}

/**
 * Re-simulating a long replay takes ~200 ms, so a few workers hydrate and gzip it off the request thread.
 * A match's replay never changes once its highlights are stored, so rendered bodies are cached.
 */
export function createFullReplayRenderer(options: ReplayRendererOptions = {}) {
  const workerUrl = new URL("./replayWorker.js", import.meta.url);
  const inWorker = existsSync(workerUrl);
  // Compose passes an unset variable as "", which must not mean a 0 MB cache.
  const configuredMb = Number(process.env.REPLAY_CACHE_MB || NaN);
  const cache = new ByteLru<RenderedJson>(
    options.cacheBytes ?? (Number.isFinite(configuredMb) && configuredMb >= 0 ? configuredMb : 64) * 1024 * 1024
  );
  const queue = new WorkQueue<RenderedJson>({
    concurrency: options.concurrency ?? 2,
    maxQueued: options.maxQueued ?? 32,
    maxWaitMs: 30_000,
    estimateMs: 300,
    perOwner: options.perPrincipal ?? 4,
    busyText: "rendering replays",
    workText: "replay renders"
  });

  const renderInWorker = (workerData: ReplayWorkerData) => new Promise<RenderedJson>((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Replay worker exited without a result (${code}).`)));
  });

  /** Throws ServerBusyError when the queue or the session's share is full; a client that leaves gives up its queued render. */
  const render = async (
    summary: MatchSummary,
    loadReplayJson: () => string | null,
    acceptsGzip: boolean,
    owner: string,
    signal?: AbortSignal,
    /** Distinguishes renders of one match from differently redacted sources. */
    view = ""
  ): Promise<RenderedJson> => {
    const key = `${summary.id}:${summary.highlights ? "h" : ""}:${view}`;
    const rendered = cache.get(key) ?? await queue.run(key, async () => {
      const replayJson = loadReplayJson();
      if (replayJson === null) throw new Error("Match replay is no longer stored.");
      const out = inWorker
        ? await renderInWorker({ summary, replayJson })
        : renderFullReplay({ summary, replay: JSON.parse(replayJson) as MatchReplay, acceptsGzip: true });
      cache.set(key, out, out.body.length);
      return out;
    }, owner, signal);
    return acceptsGzip || !rendered.gzip ? rendered : { gzip: false, body: await gunzip(rendered.body) };
  };

  return Object.assign(render, { status: () => ({ ...queue.status(), cache: cache.status() }) });
}
