import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB safety limit for inference payloads

const ALLOWED_GET_PATHS = new Set(['/v1/models', '/models']);
const ALLOWED_POST_PATHS = new Set([
  '/v1/chat/completions',
  '/chat/completions',
  '/v1/responses',
  '/responses',
  '/v1/messages',
  '/messages',
  '/v1/messages/count_tokens',
  '/messages/count_tokens',
]);

const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'authorization',
  'x-api-key',
  'api-key',
]);

const STRIP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractClientToken(headers) {
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const apiKey = headers['api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim();
  }
  return '';
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Request body exceeds limit'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function redactSecret(text, secret) {
  if (!secret || typeof text !== 'string') return String(text || '');
  return text.split(secret).join('[REDACTED]');
}

function buildUpstreamUrl(baseUrl, reqPath, search) {
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const cleanReqPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
  base.pathname = `${basePath}${cleanReqPath}`;
  base.search = search || '';
  return base;
}

function isAnthropicPath(pathname) {
  return pathname.endsWith('/messages') || pathname.endsWith('/messages/count_tokens');
}

/**
 * Start a host-side ephemeral credential-injecting reverse proxy for LiteLLM.
 *
 * Security guarantees:
 * - Real LiteLLM API key never enters the sandbox container.
 * - Requires a cryptographically random per-run session token (timing-safe).
 * - Blocks all LiteLLM admin / spend / key management endpoints with 403.
 * - Enforces strict model allowlist on both GET /v1/models and POST inference requests.
 * - Streams SSE responses directly without buffering.
 */
export async function startLlmProxy({
  litellmBaseUrl,
  litellmApiKey,
  allowedModels = new Set(),
  allowAllModels = false,
  cli = 'unknown',
  tags = [],
  runId = crypto.randomUUID(),
  bindHost = '127.0.0.1',
  port = 0,
  socketPath = '',
  upstreamTimeoutMs = 600_000,
}) {
  const sessionToken = `sbx_${crypto.randomBytes(32).toString('hex')}`;
  const allowedSet = allowedModels instanceof Set ? allowedModels : new Set(allowedModels);
  const litellmTags = Array.from(new Set(['ai-sandbox', `cli:${cli}`, ...tags])).join(',');
  const spendMetadata = JSON.stringify({
    sandbox: 'ai-sandbox',
    cli,
    run_id: runId,
    tags,
  });

  const metrics = {
    runId,
    cli,
    startedAt: new Date().toISOString(),
    endedAt: null,
    totalRequests: 0,
    allowedRequests: 0,
    blockedAuthRequests: 0,
    blockedPathRequests: 0,
    blockedModelRequests: 0,
    upstreamErrors: 0,
    estimatedCostUsd: 0,
    byModel: {},
  };

  function recordModelStat(model, { latencyMs = 0, status = 0, costUsd = 0 } = {}) {
    const key = model || 'unknown';
    if (!metrics.byModel[key]) {
      metrics.byModel[key] = {
        requests: 0,
        errors: 0,
        totalLatencyMs: 0,
        estimatedCostUsd: 0,
      };
    }
    const entry = metrics.byModel[key];
    entry.requests += 1;
    if (status >= 400 || status === 0) entry.errors += 1;
    entry.totalLatencyMs += latencyMs;
    if (Number.isFinite(costUsd) && costUsd > 0) {
      entry.estimatedCostUsd += costUsd;
      metrics.estimatedCostUsd += costUsd;
    }
  }

  function buildForwardHeaders(reqHeaders, pathname, bodyLength) {
    const out = {};
    for (const [k, v] of Object.entries(reqHeaders)) {
      const lower = k.toLowerCase();
      if (STRIP_REQUEST_HEADERS.has(lower) || lower.startsWith('x-litellm-')) {
        continue;
      }
      if (v !== undefined) out[lower] = v;
    }
    out['authorization'] = `Bearer ${litellmApiKey}`;
    if (isAnthropicPath(pathname)) {
      out['x-api-key'] = litellmApiKey;
      if (!out['anthropic-version']) {
        out['anthropic-version'] = '2023-06-01';
      }
    }
    out['x-litellm-tags'] = litellmTags;
    out['x-litellm-spend-logs-metadata'] = spendMetadata;
    if (bodyLength !== undefined) {
      out['content-length'] = String(bodyLength);
    }
    return out;
  }

  async function handleModelsGet(req, res, parsedUrl) {
    const upstreamUrl = buildUpstreamUrl(litellmBaseUrl, '/v1/models', parsedUrl.search);
    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    const headers = buildForwardHeaders(req.headers, '/v1/models');

    return new Promise((resolve) => {
      const upstreamReq = transport.request(
        upstreamUrl,
        { method: 'GET', headers, timeout: 30_000 },
        async (upstreamRes) => {
          try {
            const chunks = [];
            for await (const chunk of upstreamRes) chunks.push(chunk);
            const raw = Buffer.concat(chunks).toString('utf8');
            if ((upstreamRes.statusCode || 500) >= 400) {
              metrics.upstreamErrors += 1;
              res.writeHead(upstreamRes.statusCode || 502, {
                'content-type': upstreamRes.headers['content-type'] || 'application/json',
              });
              res.end(redactSecret(raw, litellmApiKey));
              resolve();
              return;
            }
            const parsed = JSON.parse(raw);
            if (!allowAllModels && Array.isArray(parsed.data)) {
              parsed.data = parsed.data.filter((item) => item && allowedSet.has(item.id));
            }
            sendJson(res, 200, parsed);
            resolve();
          } catch (err) {
            metrics.upstreamErrors += 1;
            sendJson(res, 502, {
              error: {
                type: 'proxy_error',
                message: redactSecret(`Failed to parse upstream /v1/models response: ${err.message}`, litellmApiKey),
              },
            });
            resolve();
          }
        }
      );

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream /v1/models timed out'));
      });
      upstreamReq.on('error', (err) => {
        metrics.upstreamErrors += 1;
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: {
              type: 'proxy_error',
              message: redactSecret(`Upstream /v1/models failed: ${err.message}`, litellmApiKey),
            },
          });
        }
        resolve();
      });
      upstreamReq.end();
    });
  }

  async function handleInferencePost(req, res, parsedUrl) {
    const startMs = Date.now();
    let bodyBuf;
    try {
      bodyBuf = await readBody(req);
    } catch (err) {
      sendJson(res, err.statusCode || 400, {
        error: { type: 'invalid_request_error', message: err.message },
      });
      return;
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      sendJson(res, 400, {
        error: { type: 'invalid_request_error', message: 'Request body must be valid JSON.' },
      });
      return;
    }

    const requestedModel = typeof parsedBody?.model === 'string' ? parsedBody.model.trim() : '';
    if (!requestedModel) {
      sendJson(res, 400, {
        error: { type: 'invalid_request_error', message: 'Request JSON must include a non-empty "model" field.' },
      });
      return;
    }

    if (!allowAllModels && !allowedSet.has(requestedModel)) {
      metrics.blockedModelRequests += 1;
      sendJson(res, 403, {
        error: {
          type: 'permission_error',
          code: 'model_not_allowed',
          message: `Model "${requestedModel}" is not allowed in this sandbox. Allowed models: ${Array.from(allowedSet).join(', ')}`,
        },
      });
      return;
    }

    metrics.allowedRequests += 1;
    const upstreamUrl = buildUpstreamUrl(litellmBaseUrl, parsedUrl.pathname, parsedUrl.search);
    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    const headers = buildForwardHeaders(req.headers, parsedUrl.pathname, bodyBuf.length);

    return new Promise((resolve) => {
      const upstreamReq = transport.request(
        upstreamUrl,
        { method: 'POST', headers, timeout: upstreamTimeoutMs },
        (upstreamRes) => {
          const status = upstreamRes.statusCode || 502;
          const costHeader = upstreamRes.headers['x-litellm-response-cost'];
          const costUsd = costHeader ? Number(costHeader) : 0;

          const resHeaders = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            const lower = k.toLowerCase();
            if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
            if (v !== undefined) resHeaders[lower] = v;
          }

          if (status >= 400) {
            metrics.upstreamErrors += 1;
          }

          res.writeHead(status, resHeaders);
          upstreamRes.pipe(res);

          upstreamRes.on('end', () => {
            recordModelStat(requestedModel, {
              latencyMs: Date.now() - startMs,
              status,
              costUsd,
            });
            resolve();
          });

          upstreamRes.on('error', () => {
            metrics.upstreamErrors += 1;
            recordModelStat(requestedModel, {
              latencyMs: Date.now() - startMs,
              status: 502,
            });
            if (!res.writableEnded) res.end();
            resolve();
          });
        }
      );

      req.on('close', () => {
        if (!upstreamReq.destroyed && !res.writableEnded) {
          upstreamReq.destroy();
        }
      });

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream LLM request timed out'));
      });

      upstreamReq.on('error', (err) => {
        metrics.upstreamErrors += 1;
        recordModelStat(requestedModel, {
          latencyMs: Date.now() - startMs,
          status: 502,
        });
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: {
              type: 'proxy_error',
              message: redactSecret(`Upstream LLM request failed: ${err.message}`, litellmApiKey),
            },
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        resolve();
      });

      upstreamReq.end(bodyBuf);
    });
  }

  const server = http.createServer(async (req, res) => {
    metrics.totalRequests += 1;

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://sandbox.local');
    } catch {
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Malformed request URL.' } });
      return;
    }

    const pathname = parsedUrl.pathname;

    // Health endpoint (no secrets, no upstream calls)
    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // Reject path traversal attempts immediately
    if (pathname.includes('..') || decodeURIComponent(pathname).includes('..')) {
      metrics.blockedPathRequests += 1;
      sendJson(res, 403, { error: { type: 'permission_error', message: 'Path not allowed.' } });
      return;
    }

    // Strict per-session token verification
    const token = extractClientToken(req.headers);
    if (!timingSafeEqualStr(token, sessionToken)) {
      metrics.blockedAuthRequests += 1;
      sendJson(res, 401, {
        error: { type: 'authentication_error', message: 'Invalid or missing sandbox session token.' },
      });
      return;
    }

    // Strict path allowlist (blocks all LiteLLM admin / key / spend endpoints)
    if (req.method === 'GET' && ALLOWED_GET_PATHS.has(pathname)) {
      metrics.allowedRequests += 1;
      await handleModelsGet(req, res, parsedUrl);
      return;
    }

    if (req.method === 'POST' && ALLOWED_POST_PATHS.has(pathname)) {
      await handleInferencePost(req, res, parsedUrl);
      return;
    }

    metrics.blockedPathRequests += 1;
    sendJson(res, 403, {
      error: {
        type: 'permission_error',
        code: 'path_not_allowed',
        message: `Endpoint ${req.method} ${pathname} is blocked by sandbox proxy policy.`,
      },
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    if (socketPath) {
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    } else {
      server.listen(port, bindHost, () => {
        server.removeListener('error', reject);
        resolve();
      });
    }
  });

  const address = server.address();
  const actualPort = !socketPath && typeof address === 'object' && address ? address.port : port;
  const listenUrl = socketPath ? `unix://${socketPath}` : `http://${bindHost}:${actualPort}`;

  return {
    server,
    bindHost,
    port: actualPort,
    socketPath: socketPath || null,
    listenUrl,
    sessionToken,
    getMetrics() {
      return {
        ...metrics,
        endedAt: metrics.endedAt || new Date().toISOString(),
        estimatedCostUsd: Number(metrics.estimatedCostUsd.toFixed(6)),
      };
    },
    async close() {
      metrics.endedAt = new Date().toISOString();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
