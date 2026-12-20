import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const localOrigin = "http://127.0.0.1:4142";
const prefix = "/api/env/local/";
const read = /^(?:prompts\/[\w-]+|games\/(?:classic|tactical-fog)\/(?:spec|reference|llms(?:-iterate)?\.txt)|(?:matches|tournaments)\/[\w-]+|strategies\/[\w-]+(?:\/analysis)?|strategies\/sparring\/jobs\/[\w-]+)$/;
const write = /^strategies(?:\/(?:validate|sparring(?:\/jobs)?))?$/;
const cancel = /^strategies\/sparring\/jobs\/[\w-]+$/;
// Per seat socket, as in the model proxy: one sandbox must not exhaust the Runner every seat shares.
const MAX_IN_FLIGHT = 8;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

// Seat keys travel to this origin: HTTPS, or plain HTTP only on loopback.
export function isArenaOrigin(origin) {
  const url = new URL(origin);
  const loopback = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return url.origin === origin && (url.protocol === "https:" || loopback);
}

// Rewrites ASCII literals in text, or in a byte stream holding back only a possible partial match.
function rewriter(pairs) {
  const to = new Map(pairs);
  const pattern = new RegExp(pairs.map(([from]) => from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const hold = Math.max(...pairs.map(([from]) => from.length)) - 1;
  const rewrite = text => text.replace(pattern, match => to.get(match));
  const stream = () => {
    let tail = "";
    return new Transform({
      transform(chunk, _encoding, done) {
        const text = tail + chunk.toString("latin1");
        const safe = text.length - hold;
        let out = "";
        let last = 0;
        for (const match of text.matchAll(pattern)) {
          if (match.index >= safe) break;
          out += text.slice(last, match.index) + to.get(match[0]);
          last = match.index + match[0].length;
        }
        const cut = Math.max(last, safe);
        tail = text.slice(cut);
        done(null, Buffer.from(out + text.slice(last, cut), "latin1"));
      },
      flush(done) {
        done(null, Buffer.from(rewrite(tail), "latin1"));
      }
    });
  };
  return { rewrite, stream };
}

// Never reuse a connection whose request body was not read.
function refuse(req, res, status) {
  req.resume();
  res.writeHead(status, { connection: "close", ...(status === 429 && { "retry-after": "1" }) }).end();
}

function readBody(req, charge) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => {
      const refused = charge(chunk.length);
      if (!refused) return chunks.push(chunk);
      // Drain the rest unbuffered so the client still receives the status.
      req.removeAllListeners("data");
      req.resume();
      reject(Object.assign(new Error("Request refused"), { status: refused }));
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// A CLI may see the rules, its matches and its submission receipts, not the real environment URL or its seat key.
export async function withSeatApi({ origin, envId, key, fetch = globalThis.fetch }, run) {
  if (!/^[a-f0-9]{64}$/.test(envId) || !isArenaOrigin(origin) || !/^seat_[\w-]{43}$/.test(key)) {
    throw new Error("Invalid private arena assignment.");
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tank-seat-"));
  const { rewrite: localize, stream: localizing } = rewriter([[origin, localOrigin], [envId, "local"], [key, "[seat key]"]]);
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\tank-seat-${randomUUID()}` : path.join(directory, "game.sock");
  let inFlight = 0;
  let buffered = 0;
  const server = http.createServer(async (req, res) => {
    const declared = Number(req.headers["content-length"]) || 0;
    if (declared > MAX_BODY_BYTES || inFlight >= MAX_IN_FLIGHT || buffered + declared > MAX_BUFFERED_BYTES) {
      return refuse(req, res, declared > MAX_BODY_BYTES ? 413 : 429);
    }
    inFlight++;
    let held = 0;
    res.once("close", () => {
      inFlight--;
      buffered -= held;
    });
    try {
      const { pathname, search } = new URL(req.url, localOrigin);
      const route = pathname.slice(prefix.length);
      if (!pathname.startsWith(prefix) ||
          !(req.method === "GET" && read.test(route) || req.method === "POST" && write.test(route) ||
            req.method === "DELETE" && cancel.test(route))) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      const body = await readBody(req, bytes => {
        if (held + bytes > MAX_BODY_BYTES) return 413;
        if (buffered + bytes > MAX_BUFFERED_BYTES) return 429;
        held += bytes;
        buffered += bytes;
        return 0;
      });
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      // Built from scratch: no client header, credential or cookie reaches the arena.
      const headers = { authorization: `Bearer ${key}`, ...(req.method === "POST" && { "content-type": "application/json" }) };
      const upstream = await fetch(`${origin}/api/env/${envId}/${route}${search}`, {
        method: req.method, redirect: "error", headers,
        ...(req.method === "POST" && { body }),
        signal: AbortSignal.any([gone.signal, AbortSignal.timeout(60_000)])
      });
      const retryAfter = upstream.headers.get("retry-after");
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json", ...(retryAfter && { "retry-after": retryAfter }) });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), localizing(), res);
      else res.end();
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
      } else if (err.status) {
        refuse(req, res, err.status);
      } else if (!res.destroyed) {
        console.error("[tank-seat] Game request failed:", err.name);
        res.writeHead(502).end("Arena request failed.");
      }
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  try {
    server.listen(socketPath);
    await once(server, "listening");
    if (process.platform !== "win32") fs.chmodSync(socketPath, 0o600);
    return await run({ socketPath, localize });
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
