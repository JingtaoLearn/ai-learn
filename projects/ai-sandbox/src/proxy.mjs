import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {
  calculateTokenCost,
  fetchLiteLLMPricing,
  lookupModelPricing,
} from './pricing.mjs';
import {
  addUsage,
  computeCacheHitRate,
  createEmptyUsage,
  createResponseTelemetryTap,
  extractRequestEffort,
} from './telemetry.mjs';
import {
  createOpenAISseToGeminiSseTranslator,
  geminiRequestToOpenAIChat,
  normalizeGeminiReasoningEffort,
  openAIChatToGeminiResponse,
} from './gemini-bridge.mjs';
import { createSkillReadTracker } from './skills.mjs';

const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB safety limit for inference payloads
// Per session: a runner hosts many sessions in one heap, and a held body lives as long as its response.
const MAX_INFLIGHT_REQUESTS = 32;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const MAX_TRACE_ENTRIES = 500;
const METERING_DRAIN_MS = 20_000;

const ALLOWED_GET_PATHS = new Set(['/v1/models', '/models', '/v1beta/models']);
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

// Google Gemini native API paths: /v1beta/models/<model>:generateContent | :streamGenerateContent | :countTokens
const GEMINI_POST_PATH_RE = /^\/v1(?:beta)?\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/;

// LiteLLM reads these from the body to reroute, mock or reconfigure a call past the model allowlist.
const LITELLM_CONTROL_KEYS = new Set([
  'fallbacks',
  'context_window_fallbacks',
  'content_policy_fallbacks',
  'user_config',
  'model_list',
  'api_base',
  'base_url',
  'api_key',
  'api_version',
  'custom_llm_provider',
  'num_retries',
]);
const LITELLM_CONTROL_PREFIXES = ['mock_', 'litellm_'];

function findControlKey(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return Object.keys(body).find((key) =>
    LITELLM_CONTROL_KEYS.has(key) || LITELLM_CONTROL_PREFIXES.some((prefix) => key.startsWith(prefix))
  ) ?? null;
}

// Tools the provider runs itself (web search or fetch, code execution, remote MCP) would reach the internet
// for the agent, so only tools the CLI executes inside its own sandbox are forwarded.
const CLIENT_TOOL_TYPES = {
  messages: new Set([undefined, 'custom']),
  openai: new Set(['function', 'custom']),
};
const PROVIDER_TOOL_FIELDS = ['mcp_servers', 'web_search_options'];

function clientTools(tools, dialect, stripped) {
  return tools.filter((tool) => {
    // Codex groups its own function tools in namespaces; the CLI runs those like any function tool.
    if (dialect === 'openai' && tool?.type === 'namespace' && Array.isArray(tool.tools)) {
      tool.tools = clientTools(tool.tools, dialect, stripped);
      return tool.tools.length > 0;
    }
    if (tool && typeof tool === 'object' && CLIENT_TOOL_TYPES[dialect].has(tool.type)) return true;
    const kind = tool && typeof tool === 'object' ? tool.type ?? Object.keys(tool)[0] : typeof tool;
    stripped.push(String(kind ?? 'unknown').slice(0, 64));
    return false;
  });
}

const toolNames = (tools) => tools.flatMap((tool) =>
  tool.type === 'namespace' ? toolNames(tool.tools) : [tool.name ?? tool.function?.name ?? tool.custom?.name]);

/** Removes provider-run tools from a parsed request in place and returns what it removed. */
export function stripProviderTools(pathname, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const dialect = isAnthropicPath(pathname) ? 'messages' : 'openai';
  const stripped = [];
  if (Array.isArray(body.tools)) {
    const kept = clientTools(body.tools, dialect, stripped);
    if (kept.length) body.tools = kept;
    else delete body.tools;
  }
  for (const field of PROVIDER_TOOL_FIELDS) {
    if (Object.hasOwn(body, field)) {
      delete body[field];
      stripped.push(field);
    }
  }
  // A choice naming a removed tool, or any choice once no tool is left, would fail upstream.
  const choice = body.tool_choice;
  if (stripped.length && choice !== undefined) {
    const names = new Set(toolNames(body.tools ?? []));
    const generic = typeof choice === 'string' || ['auto', 'any', 'none'].includes(choice?.type);
    if (!body.tools || !(generic || names.has(choice?.name ?? choice?.function?.name))) delete body.tool_choice;
  }
  return stripped;
}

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
  'x-goog-api-key',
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

function extractClientToken(headers, parsedUrl) {
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const xGoogKey = headers['x-goog-api-key'];
  if (typeof xGoogKey === 'string' && xGoogKey.trim()) {
    return xGoogKey.trim();
  }
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const apiKey = headers['api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim();
  }
  const queryKey = parsedUrl?.searchParams?.get('key');
  if (typeof queryKey === 'string' && queryKey.trim()) {
    return queryKey.trim();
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

function bodyError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// `reserve(n)` charges the session budget and returns false once it is spent.
function readBody(req, reserve, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const refuse = (err) => {
      // Drain the rest unbuffered so the client still receives the status.
      req.removeAllListeners('data');
      req.resume();
      reject(err);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) return refuse(bodyError(413, 'Request body exceeds limit'));
      if (!reserve(chunk.length)) {
        return refuse(bodyError(429, 'Too much request data in flight for this sandbox session; retry shortly.'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const LITELLM_RETRYABLE_STREAM_RE =
  /messages_translation_error|An unexpected error occurred during streaming/i;
const RETRYABLE_PREFIX = 'upstream_stream_read_error (server_error): ';
const SSE_LINE_END_RE = /\r\n|\r|\n/g;
const SSE_EVENT_HOLD_MAX = 1024 * 1024;

function prefixRetryable(text) {
  return LITELLM_RETRYABLE_STREAM_RE.test(text) && !/upstream_stream_read_error/i.test(text)
    ? RETRYABLE_PREFIX + text
    : text;
}

// Prefix retryable phrases only inside error fields, never in model output.
function rewriteErrorData(eventName, data) {
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    // Non-JSON payloads are rewritten only when the event itself is named error.
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (eventName !== 'error') return null;
    const out = prefixRetryable(data);
    return out === data ? null : out;
  }
  let changed = false;
  const visit = (value) => {
    if (typeof value === 'string') {
      const out = prefixRetryable(value);
      changed ||= out !== value;
      return out;
    }
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) value[key] = visit(value[key]);
    }
    return value;
  };
  if (eventName === 'error' || parsed.type === 'error') {
    visit(parsed);
  } else {
    if ('error' in parsed) parsed.error = visit(parsed.error);
    if (parsed.response && typeof parsed.response === 'object' && 'error' in parsed.response) {
      parsed.response.error = visit(parsed.response.error);
    }
  }
  return changed ? JSON.stringify(parsed) : null;
}

// Mark a whole LiteLLM error event as a retryable upstream stream error; returns other events unchanged.
function normalizeSseEvent(span) {
  if (!LITELLM_RETRYABLE_STREAM_RE.test(span.toString('latin1'))) return span;
  const text = span.toString('utf8');
  const [, body, trailer] = /^([\s\S]*?)((?:\r\n|\r|\n)*)$/.exec(text);
  const eol = /\r\n|\r|\n/.exec(text)?.[0] ?? '\n';
  const lines = body.split(/\r\n|\r|\n/);
  const fieldOf = (line) => {
    const colon = line.indexOf(':');
    return colon === -1 ? [line, ''] : [line.slice(0, colon), line.slice(colon + 1).replace(/^ /, '')];
  };
  let eventName = 'message';
  const data = [];
  for (const line of lines) {
    const [field, value] = fieldOf(line);
    if (field === 'event') eventName = value;
    else if (field === 'data') data.push(value);
  }
  const rewritten = rewriteErrorData(eventName, data.join('\n'));
  if (rewritten === null) return span;
  const out = [];
  let placed = false;
  for (const line of lines) {
    if (fieldOf(line)[0] !== 'data') out.push(line);
    else if (!placed) {
      out.push(...rewritten.split('\n').map((l) => `data: ${l}`));
      placed = true;
    }
  }
  return Buffer.from(out.join(eol) + trailer, 'utf8');
}

/**
 * Re-frame an SSE byte stream on event boundaries so a LiteLLM error event is normalized the
 * same way however the transport splits it. Holding an incomplete event adds no client latency:
 * SSE clients dispatch only on the blank line. Bytes outside rewritten error events pass through exactly.
 */
function createSseEventNormalizer() {
  let pending = Buffer.alloc(0);
  let scanPos = 0;
  let lineStart = 0; // negative once the current line's head has been forwarded
  let headForwarded = false; // oversized event: stream the rest raw until its boundary

  function push(chunk) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    const text = pending.toString('latin1');
    const ends = [];
    SSE_LINE_END_RE.lastIndex = scanPos;
    for (let m; (m = SSE_LINE_END_RE.exec(text));) {
      // A trailing CR may still be the first half of a CRLF.
      if (m[0] === '\r' && m.index === text.length - 1) break;
      const next = m.index + m[0].length;
      if (m.index === lineStart) ends.push(next);
      lineStart = next;
      scanPos = next;
    }

    const parts = [];
    const done = ends.at(-1) ?? 0;
    if (LITELLM_RETRYABLE_STREAM_RE.test(text.slice(0, done))) {
      let start = 0;
      for (const end of ends) {
        const span = pending.subarray(start, end);
        parts.push(start === 0 && headForwarded ? span : normalizeSseEvent(span));
        start = end;
      }
    } else if (done) {
      parts.push(pending.subarray(0, done));
    }
    if (done) headForwarded = false;
    pending = pending.subarray(done);
    scanPos -= done;
    lineStart -= done;

    if (headForwarded || pending.length > SSE_EVENT_HOLD_MAX) {
      const cut = pending.length - (pending.at(-1) === 0x0d ? 1 : 0);
      parts.push(pending.subarray(0, cut));
      pending = pending.subarray(cut);
      lineStart -= cut;
      scanPos = 0;
      headForwarded = true;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  function flush() {
    const rest = headForwarded ? pending : normalizeSseEvent(pending);
    pending = Buffer.alloc(0);
    return rest;
  }

  return { push, flush };
}

function createSseKeepalive(res, intervalMs) {
  if (!intervalMs || intervalMs <= 0) {
    return { touch() {}, stop() {} };
  }
  let lastActivityMs = Date.now();
  let safeToPing = true;
  let tail = '';
  let stopped = false;

  const timer = setInterval(() => {
    if (stopped || res.destroyed || res.writableEnded) {
      stop();
      return;
    }
    if (!safeToPing || Date.now() - lastActivityMs < intervalMs) return;
    try {
      res.write(': keepalive\n\n');
      lastActivityMs = Date.now();
    } catch {
      stop();
    }
  }, Math.max(10, Math.floor(intervalMs / 2)));
  timer.unref?.();

  function touch(chunk) {
    lastActivityMs = Date.now();
    if (!chunk || chunk.length === 0) return;
    // Ping only after a blank line, even one split across writes, so a comment never lands inside an event.
    tail = (tail + (typeof chunk === 'string' ? chunk.slice(-3) : chunk.subarray(-3).toString('latin1'))).slice(-3);
    safeToPing = /\n\r?\n$/.test(tail);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  }

  return { touch, stop };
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

function isGeminiPath(pathname) {
  return pathname === '/v1beta/models' || GEMINI_POST_PATH_RE.test(pathname);
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

function parseGeminiPostPath(pathname) {
  const match = GEMINI_POST_PATH_RE.exec(pathname);
  const model = match && safeDecode(match[1]);
  return model ? { model, action: match[2] } : null;
}

// LiteLLM reads ?model= ahead of the body; forward only Claude Code's ?beta=true.
function inferenceQuery(search) {
  const beta = new URLSearchParams(search).get('beta');
  return beta === null ? '' : `?${new URLSearchParams({ beta })}`;
}

function isChatCompletionsPath(pathname) {
  return pathname.endsWith('/chat/completions');
}

function roundUsd(value) {
  return Number((Number.isFinite(value) ? value : 0).toFixed(8));
}

/**
 * Start a host-side ephemeral credential-injecting reverse proxy for LiteLLM.
 *
 * Security guarantees:
 * - Real LiteLLM API key never enters the sandbox container.
 * - Requires a cryptographically random per-run session token (timing-safe).
 * - Blocks all LiteLLM admin / spend / key management endpoints with 403.
 * - Enforces strict model allowlist on both GET /v1/models and POST inference requests.
 * - Streams SSE responses directly without buffering while extracting token, cache,
 *   reasoning, effort, model, and live USD cost telemetry.
 */
export async function startLlmProxy({
  litellmBaseUrl,
  litellmApiKey,
  messagesClient,
  allowedModels = new Set(),
  allowAllModels = false,
  cli = 'unknown',
  tags = [],
  runId = crypto.randomUUID(),
  bindHost = '127.0.0.1',
  port = 0,
  socketPath = '',
  upstreamTimeoutMs = 1_200_000,
  sseKeepaliveMs = 25_000,
  pricingMap = null,
  onInferenceCost,
  expectedProfileTools,
  // Read markers in the run's mounted skill files; null for a run without skills.
  skillMarkers = null,
  maxInflightRequests = MAX_INFLIGHT_REQUESTS,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
}) {
  const sessionToken = `sbx_${crypto.randomBytes(32).toString('hex')}`;
  const sessionId = messagesClient ? crypto.randomUUID() : undefined;
  const allowedSet = new Set(allowedModels);
  if (messagesClient && (typeof messagesClient !== 'function' || allowAllModels || allowedSet.size !== 1 ||
      allowedSet.has('*') || litellmBaseUrl || litellmApiKey)) {
    throw new Error('A native Messages client requires exactly one model and no LiteLLM credentials.');
  }
  // Antigravity sends only the final slug. It is not a second, independently allowed LiteLLM model.
  const geminiAliases = new Map();
  if (cli === 'antigravity') {
    for (const id of allowedSet) {
      if (!id.includes('/')) continue;
      const slug = id.slice(id.lastIndexOf('/') + 1);
      if (geminiAliases.has(slug)) throw new Error('Ambiguous Gemini model slug.');
      geminiAliases.set(slug, id);
      allowedSet.delete(slug);
    }
  }
  const litellmTags = Array.from(new Set(['ai-sandbox', `cli:${cli}`, ...tags])).join(',');
  const spendMetadata = JSON.stringify({
    sandbox: 'ai-sandbox',
    cli,
    run_id: runId,
    tags,
  });

  // Load live LiteLLM model pricing once on proxy start (non-fatal if endpoint unavailable)
  const livePricing = messagesClient ? new Map() :
    pricingMap instanceof Map
      ? pricingMap
      : await fetchLiteLLMPricing(litellmBaseUrl, litellmApiKey);

  const skillReads = skillMarkers ? createSkillReadTracker(skillMarkers) : null;
  const costSourcesSeen = new Set();
  const modelsUsedSet = new Set();
  const effortsObservedSet = new Set();
  let traceSeq = 0;

  const metrics = {
    runId,
    cli,
    startedAt: new Date().toISOString(),
    endedAt: null,
    pricingLoadedModels: livePricing.size,
    totalRequests: 0,
    allowedRequests: 0,
    blockedAuthRequests: 0,
    blockedPathRequests: 0,
    blockedModelRequests: 0,
    // What a CLI asked for when it was refused, so a harness's hidden calls can be diagnosed.
    blocked: [],
    upstreamErrors: 0,
    usage: createEmptyUsage(),
    cost: {
      totalUsd: 0,
      inputUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      outputUsd: 0,
      source: 'unavailable',
    },
    estimatedCostUsd: 0,
    byModel: {},
    requests: [],
    // Status of the most recently completed inference; the trace above is capped.
    lastStatus: null,
  };

  const MAX_BLOCKED_ENTRIES = 20;
  function recordBlocked(entry) {
    if (metrics.blocked.length < MAX_BLOCKED_ENTRIES) {
      metrics.blocked.push({ ...entry, path: String(entry.path).slice(0, 200) });
    }
  }

  let incompleteCost = false;
  let unmeteredRequests = 0;
  let reasoningUnreportedRequests = 0;
  let closing = false;
  const pendingBills = new Map();
  const drainAbort = new AbortController();

  async function notifyCost(usd) {
    try {
      await onInferenceCost(usd);
    } catch {
      console.warn('[ai-sandbox] onInferenceCost observer failed; proxy metrics are still available.');
    }
  }

  // Meter the provider stream, not the downstream connection. Both protocols
  // may deliver their final usage after the consuming CLI has already exited.
  function trackInference({ pathname, usagePath = pathname, stream, requestedModel, requestedEffort, startMs }) {
    const done = Promise.withResolvers();
    let response;
    let tap;

    function finish(interrupted) {
      // End, transport errors and shutdown can all race for the same inference.
      if (!pendingBills.delete(done.promise)) return;
      const tapped = tap?.finish();
      const headers = response?.headers ?? {};
      const rawCost = headers['x-litellm-response-cost'];
      const headerCost = String(rawCost ?? '').trim() ? Number(rawCost) : NaN;
      const pricing = requestedModel.includes('/')
        ? livePricing.get(requestedModel)
        : lookupModelPricing(livePricing, requestedModel, tapped?.responseModel);
      const calculated = tapped?.hasUsage && pricing ? calculateTokenCost(tapped.usage, pricing) : null;
      let costBreakdown = null;
      let costSource = 'unavailable';
      if (Number.isFinite(headerCost) && headerCost >= 0) {
        costSource = 'header';
        costBreakdown = headerCost === 0 ? { totalUsd: 0 } : {
          totalUsd: headerCost,
          inputUsd: Number(headers['x-litellm-response-cost-input']) || calculated?.inputUsd || 0,
          cacheReadUsd: calculated?.cacheReadUsd || 0,
          cacheWriteUsd: calculated?.cacheWriteUsd || 0,
          outputUsd: Number(headers['x-litellm-response-cost-output']) || calculated?.outputUsd || 0,
        };
      } else if (response?.statusCode >= 400) {
        // Only an actual provider error is uncharged, not a local transport failure.
        costSource = 'no_charge';
        costBreakdown = { totalUsd: 0 };
      } else if (calculated?.available && Number.isFinite(calculated.totalUsd) && calculated.totalUsd >= 0) {
        costSource = 'litellm_model_info';
        costBreakdown = calculated;
      } else {
        incompleteCost = true;
        unmeteredRequests += 1;
      }

      recordInference({
        pathname, stream, requestedModel, requestedEffort,
        responseModel: tapped?.responseModel,
        responseEffort: tapped?.responseEffort,
        status: interrupted ? 502 : response.statusCode,
        latencyMs: Date.now() - startMs,
        usage: tapped?.usage ?? createEmptyUsage(),
        reasoningReported: Boolean(tapped?.reasoningReported),
        costBreakdown, costSource,
        // Which event ended a stream that never reported usage, to tell a provider error from a lost bill.
        terminalEvent: costSource === 'unavailable' ? tapped?.terminalEvent ?? null : undefined,
      });
      done.resolve();
      if (onInferenceCost) void notifyCost(costBreakdown?.totalUsd ?? null);
    }

    const interrupt = () => finish(true);
    pendingBills.set(done.promise, interrupt);
    return {
      interrupt,
      observe(upstream, client) {
        response = upstream;
        tap = createResponseTelemetryTap({
          pathname: usagePath,
          contentType: String(response.headers['content-type'] || ''),
          requireCompleteUsage: true,
        });
        // A CLI can close after the terminal SSE event but before HTTP EOF.
        // If usage has not arrived yet, keep draining instead of losing the bill.
        const finishDisconnected = () => {
          if (!client.writableFinished && tap.hasFinalUsage && !response.readableEnded) {
            finish(false);
            response.destroy();
          }
        };
        client.once('close', finishDisconnected);
        response.on('data', (chunk) => {
          tap.push(chunk);
          if (client.destroyed) finishDisconnected();
        });
        response.once('end', () => finish(false));
        response.once('error', interrupt);
        response.once('close', () => finish(!response.readableEnded && !tap.hasFinalUsage));
      },
    };
  }

  function recordInference({
    pathname,
    stream,
    requestedModel,
    responseModel,
    requestedEffort,
    responseEffort,
    status,
    latencyMs,
    usage,
    reasoningReported,
    costBreakdown,
    costSource,
    terminalEvent,
  }) {
    const modelKey = responseModel || requestedModel || 'unknown';
    modelsUsedSet.add(modelKey);
    // Usage without a reasoning count makes the reasoning total unknown, not zero.
    const reasoningUnknown = usage.totalTokens > 0 && !reasoningReported;

    const effectiveEffort = responseEffort || requestedEffort || null;
    if (effectiveEffort) effortsObservedSet.add(effectiveEffort);

    if (costSource && costSource !== 'unavailable') {
      costSourcesSeen.add(costSource);
    }

    if (!metrics.byModel[modelKey]) {
      metrics.byModel[modelKey] = {
        requests: 0,
        errors: 0,
        totalLatencyMs: 0,
        efforts: [],
        usage: createEmptyUsage(),
        reasoningUnreportedRequests: 0,
        costUsd: 0,
        estimatedCostUsd: 0,
      };
    }

    const entry = metrics.byModel[modelKey];
    entry.requests += 1;
    if (reasoningUnknown) {
      entry.reasoningUnreportedRequests += 1;
      reasoningUnreportedRequests += 1;
    }
    if (status >= 400 || status === 0) entry.errors += 1;
    entry.totalLatencyMs += latencyMs;
    if (effectiveEffort && !entry.efforts.includes(effectiveEffort)) {
      entry.efforts.push(effectiveEffort);
    }

    addUsage(entry.usage, usage);
    addUsage(metrics.usage, usage);

    const totalUsd = costBreakdown?.totalUsd || 0;
    if (Number.isFinite(totalUsd) && totalUsd > 0) {
      entry.costUsd += totalUsd;
      entry.estimatedCostUsd += totalUsd;
      metrics.cost.totalUsd += totalUsd;
      metrics.cost.inputUsd += costBreakdown.inputUsd || 0;
      metrics.cost.cacheReadUsd += costBreakdown.cacheReadUsd || 0;
      metrics.cost.cacheWriteUsd += costBreakdown.cacheWriteUsd || 0;
      metrics.cost.outputUsd += costBreakdown.outputUsd || 0;
      metrics.estimatedCostUsd += totalUsd;
    }

    metrics.lastStatus = status;
    traceSeq += 1;
    if (metrics.requests.length < MAX_TRACE_ENTRIES) {
      metrics.requests.push({
        seq: traceSeq,
        pathname,
        stream: Boolean(stream),
        requestedModel,
        responseModel: responseModel || requestedModel,
        requestedEffort: requestedEffort || null,
        responseEffort: responseEffort || null,
        status,
        latencyMs,
        usage: {
          ...usage,
          reasoningTokens: reasoningUnknown ? null : usage.reasoningTokens,
          cacheHitRate: computeCacheHitRate(usage),
        },
        costUsd: costSource === 'unavailable' ? null : roundUsd(totalUsd),
        costSource: costSource || 'unavailable',
        ...(terminalEvent !== undefined ? { terminalEvent } : {}),
      });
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
    if (isGeminiPath(pathname)) {
      out['x-goog-api-key'] = litellmApiKey;
    }
    out['x-litellm-tags'] = litellmTags;
    out['x-litellm-spend-logs-metadata'] = spendMetadata;
    if (bodyLength !== undefined) {
      out['content-length'] = String(bodyLength);
    }
    return out;
  }

  async function handleModelsGet(req, res, parsedUrl) {
    if (messagesClient) {
      const [id] = allowedSet;
      return sendJson(res, 200, { data: [{ id, type: 'model', display_name: id }], has_more: false });
    }
    // The query can carry the session token (?key=) and nothing LiteLLM needs.
    const upstreamUrl = buildUpstreamUrl(litellmBaseUrl, '/v1/models', '');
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

  async function handleGeminiBridgePost(req, res, parsedUrl, geminiInfo, reserve) {
    const startMs = Date.now();
    let bodyBuf;
    try {
      bodyBuf = await readBody(req, reserve);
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

    const requestedModel = geminiAliases.get(geminiInfo.model) ?? geminiInfo.model;
    if (!allowAllModels && !allowedSet.has(requestedModel)) {
      metrics.blockedModelRequests += 1;
      recordBlocked({ reason: 'model', method: req.method, path: parsedUrl.pathname, model: requestedModel });
      sendJson(res, 403, {
        error: {
          type: 'permission_error',
          code: 'model_not_allowed',
          message: `Model "${requestedModel}" is not allowed in this sandbox. Allowed models: ${Array.from(allowedSet).join(', ')}`,
        },
      });
      return;
    }

    // For countTokens, return a lightweight token estimate locally
    if (geminiInfo.action === 'countTokens') {
      metrics.allowedRequests += 1;
      sendJson(res, 200, { totalTokens: Math.ceil(bodyBuf.length / 4) });
      return;
    }

    const requestedEffort = extractRequestEffort(parsedBody);
    const isStreamRequest = geminiInfo.action === 'streamGenerateContent';
    // The bridge forwards only function declarations; note Gemini's own tools (search, URL context, code).
    for (const group of Array.isArray(parsedBody?.tools) ? parsedBody.tools : []) {
      for (const kind of Object.keys(group ?? {})) {
        if (kind !== 'functionDeclarations' && kind !== 'function_declarations') {
          recordBlocked({ reason: 'tool', method: req.method, path: parsedUrl.pathname, model: requestedModel, param: kind.slice(0, 64) });
        }
      }
    }
    const openaiBody = geminiRequestToOpenAIChat(parsedBody, requestedModel, { stream: isStreamRequest });
    const effectiveRequestedEffort = openaiBody.reasoning_effort || requestedEffort;
    const forwardBuf = Buffer.from(JSON.stringify(openaiBody), 'utf8');

    const upstreamUrl = buildUpstreamUrl(litellmBaseUrl, '/v1/chat/completions', '');
    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    const headers = buildForwardHeaders(
      { 'content-type': 'application/json', accept: isStreamRequest ? 'text/event-stream' : 'application/json' },
      '/v1/chat/completions',
      forwardBuf.length
    );

    if (closing) return res.destroy();
    skillReads?.observe(parsedBody);
    const meter = trackInference({
      pathname: parsedUrl.pathname,
      usagePath: '/v1/chat/completions',
      stream: isStreamRequest,
      requestedModel,
      requestedEffort: effectiveRequestedEffort,
      startMs,
    });
    metrics.allowedRequests += 1;

    return new Promise((resolve) => {
      let translator = null;
      const upstreamReq = transport.request(
        upstreamUrl,
        { method: 'POST', headers, timeout: upstreamTimeoutMs, signal: drainAbort.signal },
        (upstreamRes) => {
          meter.observe(upstreamRes, res);
          upstreamRes.once('close', resolve);
          const status = upstreamRes.statusCode || 502;

          upstreamRes.on('error', () => {
            metrics.upstreamErrors += 1;
            if (!res.headersSent) {
              sendJson(res, 502, { error: { code: 502, message: 'Upstream response failed before completion.', status: 'INTERNAL' } });
            } else if (!res.writableEnded) {
              res.end(translator?.fail('Upstream stream failed before completion.'));
            }
            resolve();
          });

          if (status >= 400) {
            metrics.upstreamErrors += 1;
            const errChunks = [];
            upstreamRes.on('data', (c) => errChunks.push(c));
            upstreamRes.on('end', () => {
              if (!res.destroyed && !res.headersSent) {
                const rawErr = redactSecret(Buffer.concat(errChunks).toString('utf8'), litellmApiKey);
                sendJson(res, status, {
                  error: { code: status, message: rawErr, status: 'INTERNAL' },
                });
              }
              resolve();
            });
            return;
          }

          if (isStreamRequest) {
            translator = createOpenAISseToGeminiSseTranslator();
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
            });
            // Do NOT emit `: keepalive` SSE comment lines on the Gemini native bridge:
            // Antigravity's Go `iterateResponseStream` parser rejects non-`data:` lines with
            // `invalid stream chunk: : keepalive`, and Go's net/http has no 300s undici bodyTimeout.
            upstreamRes.on('data', (chunk) => {
              if (res.destroyed) return;
              const translated = translator.push(chunk);
              if (translated && !res.writableEnded) {
                res.write(translated);
              }
            });

            upstreamRes.on('end', () => {
              if (!res.destroyed) {
                const tail = translator.finish();
                if (tail) res.write(tail);
                res.end();
              }
              resolve();
            });
          } else {
            const chunks = [];
            upstreamRes.on('data', (chunk) => chunks.push(chunk));
            upstreamRes.on('end', () => {
              if (res.destroyed) return resolve();
              try {
                const openaiJson = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const geminiJson = openAIChatToGeminiResponse(openaiJson);
                sendJson(res, 200, geminiJson);
              } catch (err) {
                sendJson(res, 502, {
                  error: { code: 502, message: `Failed to translate upstream response: ${err.message}` },
                });
              }

              resolve();
            });
          }

        }
      );

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream LLM request timed out'));
      });
      upstreamReq.on('error', (err) => {
        metrics.upstreamErrors += 1;
        meter.interrupt();
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: {
              code: 502,
              message: redactSecret(`Upstream LLM request failed: ${err.message}`, litellmApiKey),
            },
          });
        } else if (!res.writableEnded) {
          res.end(translator?.fail('Upstream request failed before completion.'));
        }
        resolve();
      });
      upstreamReq.end(forwardBuf);
    });
  }

  async function handleInferencePost(req, res, parsedUrl, reserve) {
    const startMs = Date.now();
    let bodyBuf;
    try {
      bodyBuf = await readBody(req, reserve);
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
      recordBlocked({ reason: 'model', method: req.method, path: parsedUrl.pathname, model: requestedModel });
      sendJson(res, 403, {
        error: {
          type: 'permission_error',
          code: 'model_not_allowed',
          message: `Model "${requestedModel}" is not allowed in this sandbox. Allowed models: ${Array.from(allowedSet).join(', ')}`,
        },
      });
      return;
    }

    const controlKey = findControlKey(parsedBody);
    if (controlKey) {
      recordBlocked({ reason: 'param', method: req.method, path: parsedUrl.pathname, model: requestedModel, param: controlKey });
      sendJson(res, 400, {
        error: {
          type: 'invalid_request_error',
          code: 'param_not_allowed',
          message: `Request field "${controlKey}" is not allowed in this sandbox.`,
        },
      });
      return;
    }

    const strippedTools = stripProviderTools(parsedUrl.pathname, parsedBody);
    for (const tool of strippedTools) {
      recordBlocked({ reason: 'tool', method: req.method, path: parsedUrl.pathname, model: requestedModel, param: tool });
    }

    // The primary request establishes the profile. Compaction and helper calls can use a narrower tool set.
    if (expectedProfileTools && !metrics.profileTools) {
      const names = Array.isArray(parsedBody.tools)
        ? parsedBody.tools.map(tool => tool?.function?.name ?? tool?.name) : [];
      if (names.length !== expectedProfileTools.length || !expectedProfileTools.every(name => names.includes(name))) {
        recordBlocked({ reason: 'profile', method: req.method, path: parsedUrl.pathname, model: requestedModel });
        sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Pi did not load the selected profile tools.' } });
        return;
      }
      metrics.profileTools = names;
    }

    let requestedEffort = extractRequestEffort(parsedBody);
    const isStreamRequest = Boolean(parsedBody?.stream);

    // Patch /v1/chat/completions requests when needed:
    // 1) Auto-enable stream_options.include_usage for streaming token/cost accounting.
    // 2) Auto-pass allowed_openai_params: ["reasoning_effort"] when reasoning_effort is set
    //    (required by LiteLLM for openai/gemini-4-* routes) and clamp unsupported Gemini 4 levels.
    let forwardBuf = strippedTools.length ? Buffer.from(JSON.stringify(parsedBody), 'utf8') : bodyBuf;
    if (isChatCompletionsPath(parsedUrl.pathname)) {
      let mutated = false;
      const patched = { ...parsedBody };

      if (isStreamRequest && !patched?.stream_options?.include_usage) {
        patched.stream_options = {
          ...(patched.stream_options && typeof patched.stream_options === 'object'
            ? patched.stream_options
            : {}),
          include_usage: true,
        };
        mutated = true;
      }

      if (typeof patched.reasoning_effort === 'string' && patched.reasoning_effort.trim()) {
        if (requestedModel.toLowerCase().includes('gemini-4')) {
          const clamped = normalizeGeminiReasoningEffort(patched.reasoning_effort, requestedModel);
          if (clamped && clamped !== patched.reasoning_effort) {
            patched.reasoning_effort = clamped;
            requestedEffort = clamped;
            mutated = true;
          } else if (!clamped) {
            delete patched.reasoning_effort;
            requestedEffort = null;
            mutated = true;
          }
        }
        if (patched.reasoning_effort) {
          const existing = Array.isArray(patched.allowed_openai_params)
            ? patched.allowed_openai_params
            : [];
          if (!existing.includes('reasoning_effort')) {
            patched.allowed_openai_params = [...existing, 'reasoning_effort'];
            mutated = true;
          }
        }
      }

      if (mutated) {
        forwardBuf = Buffer.from(JSON.stringify(patched), 'utf8');
      }
    } else if (parsedUrl.pathname.endsWith('/responses') && parsedBody?.reasoning && typeof parsedBody.reasoning === 'object') {
      const rawEff = parsedBody.reasoning.effort;
      if (typeof rawEff === 'string' && rawEff.trim() && requestedModel.toLowerCase().includes('gemini-4')) {
        const clamped = normalizeGeminiReasoningEffort(rawEff, requestedModel);
        const patched = { ...parsedBody, reasoning: { ...parsedBody.reasoning } };
        if (clamped && clamped !== rawEff) {
          patched.reasoning.effort = clamped;
          requestedEffort = clamped;
          forwardBuf = Buffer.from(JSON.stringify(patched), 'utf8');
        } else if (!clamped) {
          delete patched.reasoning.effort;
          requestedEffort = null;
          forwardBuf = Buffer.from(JSON.stringify(patched), 'utf8');
        }
      }
    } else if (parsedUrl.pathname.endsWith('/messages') && requestedModel.toLowerCase().includes('gemini-4')
      && typeof parsedBody?.output_config?.effort === 'string' && parsedBody.output_config.effort.trim()
      && parsedBody.thinking?.type !== 'disabled') {
      // On Messages, LiteLLM takes Gemini no higher than high from output_config.effort or thinking, and thinking
      // overrides a top-level reasoning_effort: send only reasoning_effort, which reaches every level.
      const { thinking: _thinking, output_config: { effort: rawEff, ...outputConfig }, ...rest } = parsedBody;
      const clamped = normalizeGeminiReasoningEffort(rawEff, requestedModel);
      const patched = Object.keys(outputConfig).length ? { ...rest, output_config: outputConfig } : rest;
      if (clamped) {
        const allowed = Array.isArray(rest.allowed_openai_params) ? rest.allowed_openai_params : [];
        patched.reasoning_effort = clamped;
        if (!allowed.includes('reasoning_effort')) patched.allowed_openai_params = [...allowed, 'reasoning_effort'];
      }
      requestedEffort = clamped;
      forwardBuf = Buffer.from(JSON.stringify(patched), 'utf8');
    }

    if (closing) return res.destroy();
    const countTokens = parsedUrl.pathname.endsWith('/messages/count_tokens');
    if (!countTokens) skillReads?.observe(parsedBody);
    const meter = countTokens
      ? null
      : trackInference({ pathname: parsedUrl.pathname, stream: isStreamRequest, requestedModel, requestedEffort, startMs });
    metrics.allowedRequests += 1;

    return new Promise((resolve) => {
      const relay = (upstreamRes) => {
          meter?.observe(upstreamRes, res);
          upstreamRes.once('close', resolve);
          const status = upstreamRes.statusCode || 502;

          const resHeaders = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            const lower = k.toLowerCase();
            if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
            if (v !== undefined) resHeaders[lower] = v;
          }

          if (status >= 400) {
            metrics.upstreamErrors += 1;
          }

          // Unpiping a closed response pauses the readable, even with the usage tap attached.
          const isSseResponse =
            isStreamRequest &&
            String(upstreamRes.headers['content-type'] || '')
              .toLowerCase()
              .includes('text/event-stream');
          if (res.destroyed) {
            upstreamRes.resume();
          } else if (isSseResponse) {
            // Rewritten error events and SSE keepalive comments change byte length; force chunked transfer.
            delete resHeaders['content-length'];
            res.writeHead(status, resHeaders);
            const keepalive = createSseKeepalive(res, sseKeepaliveMs);
            const normalizer = createSseEventNormalizer();
            upstreamRes.on('data', (chunk) => {
              if (!res.destroyed && !res.writableEnded) {
                const out = normalizer.push(chunk);
                if (out.length === 0) return;
                res.write(out);
                keepalive.touch(out);
              }
            });
            upstreamRes.on('end', () => {
              keepalive.stop();
              if (!res.destroyed && !res.writableEnded) res.end(normalizer.flush());
              resolve();
            });
            upstreamRes.once('error', () => {
              keepalive.stop();
              metrics.upstreamErrors += 1;
              if (!res.destroyed && !res.writableEnded) {
                const tail = normalizer.flush();
                res.end(tail.length > 0 ? tail : undefined);
              }
              resolve();
            });
            upstreamRes.once('close', keepalive.stop);
            res.once('close', () => {
              keepalive.stop();
              if (!upstreamRes.readableEnded) upstreamRes.resume();
            });
          } else {
            res.writeHead(status, resHeaders);
            upstreamRes.pipe(res);
            res.once('close', () => {
              if (!upstreamRes.readableEnded) upstreamRes.resume();
            });
          }

          if (!isSseResponse) {
            upstreamRes.on('end', resolve);
            upstreamRes.on('error', () => {
              metrics.upstreamErrors += 1;
              if (!res.writableEnded) res.end();
              resolve();
            });
          }
      };

      const failed = (err) => {
        metrics.upstreamErrors += 1;
        meter?.interrupt();
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: {
              type: 'proxy_error',
              message: messagesClient ? 'Local Messages request interrupted.'
                : redactSecret(`Upstream LLM request failed: ${err.message}`, litellmApiKey),
            },
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        resolve();
      };

      if (messagesClient) {
        // Only the host supplies attribution. No sandbox headers, URL or credentials reach the client.
        const signal = AbortSignal.any([drainAbort.signal, AbortSignal.timeout(upstreamTimeoutMs)]);
        Promise.resolve().then(() => messagesClient({
          model: requestedModel, runId, sessionId, signal,
          countTokens: parsedUrl.pathname.endsWith('/count_tokens'),
          beta: req.headers['anthropic-beta'],
          version: req.headers['anthropic-version'] || '2023-06-01',
          body: { ...parsedBody, model: requestedModel },
        })).then(({ body, statusCode, headers }) => {
          relay(Object.assign(body, { statusCode, headers }));
        }).catch(failed);
        return;
      }
      const upstreamUrl = buildUpstreamUrl(litellmBaseUrl, parsedUrl.pathname, inferenceQuery(parsedUrl.search));
      const transport = upstreamUrl.protocol === 'https:' ? https : http;
      const headers = buildForwardHeaders(req.headers, parsedUrl.pathname, forwardBuf.length);
      const upstreamReq = transport.request(
        upstreamUrl, { method: 'POST', headers, timeout: upstreamTimeoutMs, signal: drainAbort.signal }, relay
      );
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream LLM request timed out'));
      });
      upstreamReq.on('error', failed);

      upstreamReq.end(forwardBuf);
    });
  }

  let inflightRequests = 0;
  let bufferedBytes = 0;

  // Bounds what one session can hold in the shared runner's memory at a time.
  async function handleLimitedPost(req, res, pathname, handler) {
    if (inflightRequests >= maxInflightRequests) {
      recordBlocked({ reason: 'busy', method: req.method, path: pathname });
      sendJson(res, 429, {
        error: { type: 'rate_limit_error', message: 'Too many concurrent requests for this sandbox session; retry shortly.' },
      });
      req.resume();
      return;
    }
    inflightRequests += 1;
    let reserved = 0;
    const reserve = (bytes) => {
      if (bufferedBytes + bytes > maxBufferedBytes) return false;
      bufferedBytes += bytes;
      reserved += bytes;
      return true;
    };
    try {
      await handler(reserve);
    } finally {
      inflightRequests -= 1;
      bufferedBytes -= reserved;
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      // One bad request must never become an unhandled rejection in the shared runner.
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const statusCode = err?.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
      sendJson(res, statusCode, {
        error: {
          type: statusCode === 500 ? 'proxy_error' : 'invalid_request_error',
          message: statusCode === 500 ? 'Internal proxy error.' : redactSecret(err.message, litellmApiKey),
        },
      });
    });
  });

  async function handleRequest(req, res) {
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

    const decodedPath = safeDecode(pathname);
    if (decodedPath === null) {
      metrics.blockedPathRequests += 1;
      recordBlocked({ reason: 'path', method: req.method, path: pathname });
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Malformed request path.' } });
      return;
    }

    // Reject path traversal attempts immediately
    if (pathname.includes('..') || decodedPath.includes('..')) {
      metrics.blockedPathRequests += 1;
      recordBlocked({ reason: 'path', method: req.method, path: pathname });
      sendJson(res, 403, { error: { type: 'permission_error', message: 'Path not allowed.' } });
      return;
    }

    // Strict per-session token verification
    const token = extractClientToken(req.headers, parsedUrl);
    if (!timingSafeEqualStr(token, sessionToken)) {
      metrics.blockedAuthRequests += 1;
      recordBlocked({ reason: 'auth', method: req.method, path: pathname, tokenPresent: Boolean(token) });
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

    if (req.method === 'POST' && ALLOWED_POST_PATHS.has(pathname) && (!messagesClient || isAnthropicPath(pathname))) {
      await handleLimitedPost(req, res, pathname, (reserve) => handleInferencePost(req, res, parsedUrl, reserve));
      return;
    }

    const geminiInfo = req.method === 'POST' ? parseGeminiPostPath(pathname) : null;
    if (!messagesClient && geminiInfo) {
      await handleLimitedPost(req, res, pathname, (reserve) => handleGeminiBridgePost(req, res, parsedUrl, geminiInfo, reserve));
      return;
    }

    metrics.blockedPathRequests += 1;
    recordBlocked({ reason: 'path', method: req.method, path: pathname });
    sendJson(res, 403, {
      error: {
        type: 'permission_error',
        code: 'path_not_allowed',
        message: `Endpoint ${req.method} ${pathname} is blocked by sandbox proxy policy.`,
      },
    });
  }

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
    // The resolved table, so the launcher can hand advertised model limits to the CLI.
    pricingMap: livePricing,
    getMetrics() {
      let costSource = 'no_inference';
      if (incompleteCost || pendingBills.size) costSource = 'unavailable';
      else if (costSourcesSeen.size === 1) costSource = Array.from(costSourcesSeen)[0];
      else if (costSourcesSeen.size > 1) costSource = 'mixed';

      const byModelOut = {};
      for (const [modelName, entry] of Object.entries(metrics.byModel)) {
        byModelOut[modelName] = {
          ...entry,
          usage: {
            ...entry.usage,
            reasoningTokens: entry.reasoningUnreportedRequests ? null : entry.usage.reasoningTokens,
            cacheHitRate: computeCacheHitRate(entry.usage),
          },
          costUsd: roundUsd(entry.costUsd),
          estimatedCostUsd: roundUsd(entry.estimatedCostUsd),
        };
      }

      return {
        ...metrics,
        endedAt: metrics.endedAt || new Date().toISOString(),
        modelsUsed: Array.from(modelsUsedSet),
        effortsObserved: Array.from(effortsObservedSet),
        usage: {
          ...metrics.usage,
          reasoningTokens: reasoningUnreportedRequests ? null : metrics.usage.reasoningTokens,
          cacheHitRate: computeCacheHitRate(metrics.usage),
        },
        reasoningUnreportedRequests,
        cost: {
          totalUsd: roundUsd(metrics.cost.totalUsd),
          inputUsd: roundUsd(metrics.cost.inputUsd),
          cacheReadUsd: roundUsd(metrics.cost.cacheReadUsd),
          cacheWriteUsd: roundUsd(metrics.cost.cacheWriteUsd),
          outputUsd: roundUsd(metrics.cost.outputUsd),
          source: costSource,
          incomplete: Boolean(incompleteCost || pendingBills.size),
          unmeteredRequests: unmeteredRequests + pendingBills.size,
          totalRequests: traceSeq,
        },
        estimatedCostUsd: roundUsd(metrics.estimatedCostUsd),
        byModel: byModelOut,
        ...(skillReads && { skillReads: skillReads.list() }),
      };
    },
    async close() {
      closing = true;
      if (pendingBills.size) {
        // A streaming connection can stay active without ever sending final usage.
        const deadline = setTimeout(() => {
          for (const interrupt of pendingBills.values()) interrupt();
          drainAbort.abort();
        }, METERING_DRAIN_MS);
        await Promise.all(pendingBills.keys());
        clearTimeout(deadline);
      }
      metrics.endedAt = new Date().toISOString();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
