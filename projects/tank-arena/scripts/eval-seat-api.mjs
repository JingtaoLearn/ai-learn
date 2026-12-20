import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const localOrigin = "http://127.0.0.1:4142";
const prefix = "/api/env/local/";
const read = /^(?:prompts\/[\w-]+|games\/(?:classic|tactical-fog)\/(?:spec|reference|llms(?:-iterate)?\.txt)|(?:matches|tournaments)\/[\w-]+|strategies\/[\w-]+(?:\/analysis)?)$/;
const write = /^strategies(?:\/(?:validate|sparring))?$/;

// Seat keys travel to this origin: HTTPS, or plain HTTP only on loopback.
export function isArenaOrigin(origin) {
  const url = new URL(origin);
  const loopback = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return url.origin === origin && (url.protocol === "https:" || loopback);
}

// A CLI may see the rules, its matches and its submission receipts, not the real environment URL or its seat key.
export async function withSeatApi({ origin, envId, key, fetch = globalThis.fetch }, run) {
  if (!/^[a-f0-9]{64}$/.test(envId) || !isArenaOrigin(origin) || !/^seat_[\w-]{43}$/.test(key)) {
    throw new Error("Invalid private arena assignment.");
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tank-seat-"));
  const localize = text => text.replaceAll(origin, localOrigin).replaceAll(envId, "local").replaceAll(key, "[seat key]");
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\tank-seat-${randomUUID()}` : path.join(directory, "game.sock");
  const server = http.createServer(async (req, res) => {
    try {
      const { pathname, search } = new URL(req.url, localOrigin);
      const route = pathname.slice(prefix.length);
      if (!pathname.startsWith(prefix) ||
          !(req.method === "GET" && read.test(route) || req.method === "POST" && write.test(route))) {
        res.writeHead(403).end();
        return;
      }
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 8 * 1024 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      // Built from scratch: no client header, credential or cookie reaches the arena.
      const headers = { authorization: `Bearer ${key}`, ...(req.method === "POST" && { "content-type": "application/json" }) };
      const upstream = await fetch(`${origin}/api/env/${envId}/${route}${search}`, {
        method: req.method, redirect: "error", headers,
        ...(req.method === "POST" && { body: Buffer.concat(chunks) }),
        signal: AbortSignal.any([gone.signal, AbortSignal.timeout(60_000)])
      });
      const text = localize(await upstream.text());
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (err) {
      if (!res.destroyed) {
        console.error("[tank-seat] Game request failed:", err.name);
        res.writeHead(502).end("Arena request failed.");
      }
    }
  });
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
