import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { toMessages, fromMessage, nativeStream, translateStream } from './messages.mjs';

const INFERENCE = new Set(['/v1/messages', '/v1/messages/count_tokens', '/v1/chat/completions', '/v1/responses']);
const INFO_FIELDS = [
  'max_input_tokens', 'max_output_tokens', 'max_tokens', 'input_cost_per_token', 'output_cost_per_token',
  'cache_read_input_token_cost', 'cache_creation_input_token_cost',
];
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/;
const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const MAX_BYTES = 32 * 1024 * 1024;
const PROBE_MS = 3000;

function provider(url, key, extra) {
  const base = new URL(url);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash ||
      (extra && base.hostname !== '127.0.0.1') || !/^[\x21-\x7e]+$/.test(key ?? '')) {
    throw new Error('Invalid upstream configuration');
  }
  return { base: base.href.replace(/\/+$/, ''), key, extra };
}

function configure(env) {
  const key = env.MODEL_GATEWAY_KEY;
  const primary = provider(env.PRIMARY_URL, env.PRIMARY_KEY, false);
  const ids = env.EXTRA_MODELS ? env.EXTRA_MODELS.split(',').map(s => s.trim()) : [];
  const reserved = new Set(ids.map(id => id.toLowerCase()));
  if (!/^[\x21-\x7e]{32,}$/.test(key ?? '') || key === primary.key ||
      ids.some(id => !MODEL_ID.test(id)) || reserved.size !== ids.length) {
    throw new Error('Invalid gateway configuration');
  }
  let extra;
  if (env.EXTRA_URL || env.EXTRA_KEY || env.EXTRA_CA_FILE) {
    extra = provider(env.EXTRA_URL, env.EXTRA_KEY, true);
    if (!ids.length || extra.key.length < 32 || extra.key === key || extra.key === primary.key || !env.EXTRA_CA_FILE) {
      throw new Error('Incomplete secondary configuration');
    }
    extra.ca = readFileSync(env.EXTRA_CA_FILE);
  }
  return { auth: Buffer.from(`Bearer ${key}`), primary, extra, reserved, allowed: new Set(ids) };
}

function authorized(req, expected) {
  const supplied = Buffer.from(req.headers.authorization ?? '');
  return req.headers.origin === undefined && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function reject(res, status, code) {
  if (res.headersSent) return res.destroy();
  if (code === 'provider_offline') res.setHeader('x-model-status', code);
  send(res, status, { error: { type: code, code, message: code } });
}

async function readJson(stream) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('Object too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// No redirects, inherited client credentials or client-selected destinations.
function open(upstream, path, signal, body, headers = {}) {
  const data = body && Buffer.from(JSON.stringify(body));
  const requestHeaders = { authorization: `Bearer ${upstream.key}`, ...headers };
  if (upstream.extra || path.startsWith('/v1/messages')) {
    requestHeaders['x-api-key'] = upstream.key;
    requestHeaders['anthropic-version'] = '2023-06-01';
  }
  if (data) {
    requestHeaders['content-type'] = 'application/json';
    requestHeaders['content-length'] = data.length;
  }
  return new Promise((resolve, reject) => {
    const req = https.request(upstream.base + path, {
      method: data ? 'POST' : 'GET', headers: requestHeaders, signal, rejectUnauthorized: true,
      ...(upstream.extra && { ca: upstream.ca, agent: false }),
    }, resolve);
    req.on('error', reject);
    req.end(data);
  });
}

function projectInfo(items, ids) {
  return items.filter(item => ids.has(item?.model_name)).map(({ model_name, model_info }) => ({
    model_name,
    model_info: Object.fromEntries(INFO_FIELDS.filter(field =>
      Number.isFinite(model_info?.[field]) && model_info[field] >= 0
    ).map(field => [field, model_info[field]])),
  }));
}

function makeCatalog(source, accept) {
  let pending;
  let cached;
  let expires = 0;
  const active = new Map();

  async function metadata(path) {
    const response = await open(source, path, AbortSignal.timeout(PROBE_MS));
    if (response.statusCode !== 200) {
      response.destroy();
      return null;
    }
    const { data } = await readJson(response);
    return Array.isArray(data) ? data : null;
  }

  async function probe() {
    const data = await metadata('/v1/models').catch(() => null);
    cached = data && new Set(data.map(item => item?.id).filter(id =>
      typeof id === 'string' && MODEL_ID.test(id) && accept(id)
    ));
    expires = Date.now() + 30_000;
    if (source.extra) {
      for (const [controller, model] of active) {
        if (!cached?.has(model)) controller.abort();
      }
    }
    return cached;
  }

  function models(fresh = false) {
    if (!fresh && !source.extra && cached && Date.now() < expires) return Promise.resolve(cached);
    pending ??= probe().finally(() => { pending = null; });
    return pending;
  }

  return {
    source, active, models,
    async info() {
      const [ids, data] = await Promise.all([models(), metadata('/model/info').catch(() => null)]);
      return ids && data ? projectInfo(data, ids) : [];
    },
  };
}

function forwardHeaders(req, extra) {
  const result = {};
  if (req.headers['anthropic-beta']) result['anthropic-beta'] = req.headers['anthropic-beta'];
  if (extra) {
    // The host proxy replaces sandbox-supplied metadata. Never use a client interaction header.
    let metadata;
    try {
      metadata = JSON.parse(req.headers['x-litellm-spend-logs-metadata'] ?? 'null');
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    if (metadata?.sandbox !== 'ai-sandbox' || typeof metadata.run_id !== 'string' || !RUN_ID.test(metadata.run_id)) {
      return null;
    }
    result['x-interactionid'] = metadata.run_id;
    return result;
  }
  for (const name of ['x-litellm-tags', 'x-litellm-spend-logs-metadata']) {
    if (req.headers[name]) result[name] = req.headers[name];
  }
  return result;
}

const CLIENT_FIELDS = new Set([
  'model', 'messages', 'input', 'instructions', 'system', 'tools', 'tool_choice', 'parallel_tool_calls',
  'stream', 'stream_options', 'max_output_tokens', 'max_completion_tokens', 'max_tokens', 'temperature',
  'top_p', 'top_k', 'stop', 'stop_sequences', 'reasoning_effort', 'reasoning', 'thinking', 'output_config',
  'text', 'response_format', 'include', 'truncation', 'store', 'cache_control', 'context_management', 'previous_response_id',
  'prompt_cache_key', 'prompt_cache_retention', 'frequency_penalty', 'presence_penalty', 'seed', 'n',
]);

function inferenceBody(body) {
  const result = Object.fromEntries(Object.entries(body).filter(([field]) => CLIENT_FIELDS.has(field)));
  if (result.reasoning_effort) result.allowed_openai_params = ['reasoning_effort'];
  return result;
}

function forwardCosts(res, response) {
  for (const name of ['x-litellm-response-cost', 'x-litellm-response-cost-input', 'x-litellm-response-cost-output']) {
    const value = response.headers[name];
    if (value?.trim() && Number.isFinite(Number(value)) && Number(value) >= 0) res.setHeader(name, value);
  }
}

function retryDeadline(value) {
  if (typeof value !== 'string') return null;
  if (/^\d+$/.test(value)) {
    const deadline = Date.now() + Number(value) * 1000;
    return Number.isSafeInteger(deadline) ? deadline : null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toUTCString() === value ? timestamp : null;
}

async function relay(res, response, path, body, translate, extra) {
  const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (extra) res.setHeader('x-model-status', 'guarded');
  if (type === 'application/json') {
    const result = await readJson(response);
    return send(res, 200, translate ? fromMessage(result, path, body.model) : result);
  }
  if (type !== 'text/event-stream' || !body.stream) throw new Error('Unexpected response type');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.flushHeaders();
  const stream = translate ? translateStream(response, path, body.model) : extra ? nativeStream(response) : response;
  for await (const chunk of stream) {
    if (!res.write(chunk)) await once(res, 'drain', { signal: AbortSignal.timeout(30_000) });
  }
  res.end();
}

export function createGateway(env) {
  const { auth, primary, extra, reserved, allowed } = configure(env);
  const main = makeCatalog(primary, id => !reserved.has(id.toLowerCase()));
  const optional = extra && makeCatalog(extra, id => allowed.has(id));
  const catalogs = [main, optional].filter(Boolean);
  let windowStart = 0;
  let starts = 0;
  let optionalRetryAt = 0;

  function coolingDown(res) {
    const remaining = optionalRetryAt - Date.now();
    if (remaining <= 0) return false;
    res.setHeader('retry-after', Math.ceil(remaining / 1000));
    reject(res, 429, 'rate_limit_error');
    return true;
  }

  async function inference(req, res, path) {
    let input;
    try {
      input = await readJson(req);
    } catch {
      return reject(res, 400, 'invalid_json');
    }
    const model = input?.model;
    if (typeof model !== 'string' || !MODEL_ID.test(model)) return reject(res, 400, 'invalid_model');
    const secondary = reserved.has(model.toLowerCase());
    const target = secondary ? optional : main;
    if (!target) return reject(res, 503, 'provider_offline');
    const headers = forwardHeaders(req, secondary);
    if (!headers) return reject(res, 400, 'invalid_run_metadata');
    if (secondary && coolingDown(res)) return;
    const online = await target.models();
    // A different launch can receive a 429 while this request waits for discovery.
    if (secondary && coolingDown(res)) return;
    if (!online || (secondary && !online.has(model))) return reject(res, 503, 'provider_offline');
    if (!online.has(model)) return reject(res, 403, 'model_not_allowed');
    if (res.destroyed) return;
    let body = inferenceBody(input);
    const translate = secondary && !path.startsWith('/v1/messages');
    if (secondary) {
      if (body.previous_response_id) return reject(res, 400, 'full_history_required');
      try {
        if (translate) body = toMessages(body, path);
      } catch {
        return reject(res, 400, 'unsupported_request');
      }
      if (path !== '/v1/messages/count_tokens' &&
          (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 65536)) {
        return reject(res, 400, 'invalid_output_limit');
      }
      if (Date.now() - windowStart >= 60_000) {
        starts = 0;
        windowStart = Date.now();
      }
      if (target.active.size >= 1 || starts >= 60) {
        res.setHeader('retry-after', starts >= 60 ? '60' : '3');
        return reject(res, 429, 'rate_limit_error');
      }
      starts++;
    }

    const controller = new AbortController();
    target.active.set(controller, model);
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    let response;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
      response = await open(target.source, translate ? '/v1/messages' : path, signal, body, headers);
      const status = response.statusCode;
      forwardCosts(res, response);
      if (status !== 200) {
        if (secondary && status === 429) {
          const retryAfter = response.headers['retry-after'];
          const deadline = retryDeadline(retryAfter);
          if (deadline !== null) {
            optionalRetryAt = deadline;
            res.setHeader('retry-after', retryAfter);
          }
        }
        if (status === 408 || status >= 500) res.setHeader('x-inference-uncertain', '1');
        if ((status === 404 || (!secondary && status >= 500)) && !(await target.models(true))?.has(model)) {
          return reject(res, 503, 'provider_offline');
        }
        if (secondary && [401, 403, 502, 503, 504].includes(status)) return reject(res, 503, 'provider_offline');
        return reject(res, status >= 400 ? status : 502, status === 429 ? 'rate_limit_error' : 'upstream_error');
      }
      await relay(res, response, path, body, translate, secondary);
    } catch {
      if (!res.destroyed) {
        if (!res.headersSent) res.setHeader('x-inference-uncertain', '1');
        const offline = secondary || (!res.headersSent && !(await target.models(true))?.has(model));
        reject(res, offline ? 503 : 502, offline ? 'provider_offline' : 'upstream_error');
      }
    } finally {
      response?.destroy();
      res.off('close', disconnect);
      target.active.delete(controller);
    }
  }

  async function handle(req, res) {
    res.setHeader('cache-control', 'no-store');
    if (!authorized(req, auth)) return reject(res, 401, 'unauthorized');
    if (req.method === 'GET' && req.url === '/v1/models') {
      const lists = await Promise.all(catalogs.map(c => c.models(true)));
      // An optional-only list would falsely revoke every primary model on the next poll.
      if (!lists[0]) return reject(res, 503, 'catalog_unavailable');
      const data = lists.flatMap(list => Array.from(list ?? [], id => ({ id, object: 'model' })));
      return send(res, 200, { object: 'list', data });
    }
    if (req.method === 'GET' && req.url === '/model/info') {
      const entries = await Promise.all(catalogs.map(c => c.info()));
      return send(res, 200, { data: entries.flat() });
    }
    const path = req.url.replace(/\?beta=true$/, '').replace(/^\/(?!v1\/)/, '/v1/');
    if (req.method !== 'POST' || !INFERENCE.has(path)) return reject(res, 403, 'path_not_allowed');
    await inference(req, res, path);
  }

  const server = http.createServer({ requestTimeout: 30_000 }, (req, res) => {
    handle(req, res).catch(() => reject(res, 502, 'gateway_error'));
  });
  if (optional) {
    const timer = setInterval(() => {
      if (optional.active.size) void optional.models(true);
    }, PROBE_MS);
    timer.unref();
    server.once('close', () => clearInterval(timer));
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = createGateway(process.env);
    const port = Number(process.env.MODEL_GATEWAY_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
    server.once('error', () => {
      console.error('Cannot bind model gateway.');
      process.exitCode = 1;
    });
    server.listen(port, '127.0.0.1');
  } catch {
    console.error('Invalid model gateway configuration. Check the private environment and certificate files.');
    process.exitCode = 1;
  }
}
