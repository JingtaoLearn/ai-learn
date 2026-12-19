import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { test } from 'node:test';
import { startLlmProxy } from '../../../projects/ai-sandbox/src/proxy.mjs';
import { createGateway } from './gateway.mjs';
import { fromMessage, translateStream } from './messages.mjs';

const key = () => randomBytes(32).toString('hex');
const primaryConfig = () => ({
  MODEL_GATEWAY_KEY: key(), PRIMARY_URL: 'https://primary.invalid', PRIMARY_KEY: key(),
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, handle, extraModel = 'secondary') {
  const env = {
    ...primaryConfig(), EXTRA_URL: 'https://127.0.0.1', EXTRA_KEY: key(),
    EXTRA_MODELS: extraModel, EXTRA_CA_FILE: new URL(import.meta.url),
  };
  const calls = [];
  const state = { online: true };
  const upstream = await listen(t, http.createServer(async (req, res) => {
    const secondary = req.url.startsWith('/secondary/');
    const path = req.url.replace(/^\/(?:secondary|primary)/, '');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const credential = secondary ? env.EXTRA_KEY : env.PRIMARY_KEY;
    assert.ok(req.headers.authorization === `Bearer ${credential}`);
    if (secondary) assert.ok(req.headers['x-api-key'] === credential);
    assert.ok(!req.headers.cookie);
    calls.push({ secondary, path, body });
    res.setHeader('content-type', 'application/json');
    res.setHeader('set-cookie', 'not-for-clients');
    if ((secondary && !state.online) || (!secondary && state.primaryOffline)) {
      res.writeHead(503);
      return res.end(JSON.stringify({ error: credential }));
    }
    if (path === '/v1/models') {
      if (secondary && state.catalogGate) {
        state.catalogGate.started.resolve();
        await state.catalogGate.release.promise;
      }
      const ids = secondary ? [extraModel, 'private'] : ['ordinary', 'secondary'];
      return res.end(JSON.stringify({ data: ids.map(id => ({ id, owner: credential })) }));
    }
    if (path === '/model/info') {
      const ids = secondary ? ['secondary', 'private'] : ['ordinary', 'secondary'];
      return res.end(JSON.stringify({ data: ids.map(model_name => ({
        model_name, model_info: { max_input_tokens: 100, api_key: credential,
          ...(extraModel !== 'secondary' && !secondary && { input_cost_per_token: 0, output_cost_per_token: 0 })
        }, params: { url: 'private' },
      })) }));
    }
    if (handle) handle({ res, body, path, secondary, headers: req.headers });
    else res.end(JSON.stringify({ model: body.model }));
  }));
  // Exercise the production request construction, but send only to the local test double.
  t.mock.method(https, 'request', (url, opts, callback) => {
    assert.equal(opts.rejectUnauthorized, true);
    const target = new URL(url);
    const secondary = target.hostname === '127.0.0.1';
    if (secondary) assert.ok(opts.ca.length > 0);
    return http.request(`${upstream}/${secondary ? 'secondary' : 'primary'}${target.pathname}`, opts, callback);
  });
  const url = await listen(t, createGateway(env));
  const headers = {
    authorization: `Bearer ${env.MODEL_GATEWAY_KEY}`, 'content-type': 'application/json',
    'x-litellm-spend-logs-metadata': JSON.stringify({ sandbox: 'ai-sandbox', run_id: randomUUID() }),
  };
  const request = (path, body, extraHeaders) => fetch(url + path, {
    headers: { ...headers, ...extraHeaders }, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
  });
  return { url, env, state, request, calls };
}

test('only the optional provider receives the host run ID, stable across inference formats and isolated per run', async t => {
  const requests = [];
  const { url, env } = await fixture(t, ({ headers, secondary, path, res }) => {
    requests.push({
      secondary, path, id: headers['x-interactionid'],
      metadata: !!headers['x-litellm-spend-logs-metadata'], tags: !!headers['x-litellm-tags'],
    });
    res.end(JSON.stringify({ id: 'fixture', type: 'message', content: [], stop_reason: 'end_turn' }));
  });
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const proxy = await startLlmProxy({
      litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary', 'ordinary'],
    });
    t.after(() => proxy.close());
    ids.push(proxy.getMetrics().runId);
    for (const [path, model] of [
      ['/v1/messages', 'secondary'], ['/v1/messages/count_tokens', 'secondary'],
      ['/v1/chat/completions', 'secondary'], ['/v1/responses', 'secondary'], ['/v1/messages', 'ordinary'],
    ]) {
      const result = await fetch(proxy.listenUrl + path, {
        method: 'POST', headers: {
          authorization: `Bearer ${proxy.sessionToken}`, 'x-interactionid': randomUUID(),
          'x-litellm-spend-logs-metadata': JSON.stringify({ sandbox: 'ai-sandbox', run_id: randomUUID() }),
        },
        body: JSON.stringify({ model, max_tokens: 4, input: 'ok', messages: [{ role: 'user', content: 'ok' }] }),
      });
      assert.equal(result.status, 200);
      await result.text();
    }
  }
  assert.notEqual(ids[0], ids[1]);
  const extra = requests.filter(r => r.secondary);
  assert.deepEqual(extra.map(r => r.id), ids.flatMap(id => Array(4).fill(id)));
  assert.ok(extra.every(r => !r.metadata && !r.tags));
  const primary = requests.filter(r => !r.secondary);
  assert.equal(primary.length, 2);
  assert.ok(primary.every(r => !r.id && r.metadata && r.tags));
});

test('missing or invalid host metadata cannot create a new interaction or reach the optional endpoint', async t => {
  const { url, env, calls } = await fixture(t);
  for (const value of [undefined, '{', 'null', JSON.stringify({ run_id: randomUUID() }),
    JSON.stringify({ sandbox: 'ai-sandbox', run_id: 'invalid' })]) {
    const headers = { authorization: `Bearer ${env.MODEL_GATEWAY_KEY}`, 'x-interactionid': randomUUID() };
    if (value !== undefined) headers['x-litellm-spend-logs-metadata'] = value;
    const response = await fetch(`${url}/v1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ model: 'secondary', max_tokens: 4 }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'invalid_run_metadata');
  }
  assert.equal(calls.length, 0);
});

test('a provider 429 preserves Retry-After and blocks early retries without delaying the primary', async t => {
  const { url, env, calls } = await fixture(t, ({ res, secondary }) => {
    if (secondary) res.writeHead(429, { 'retry-after': '30' });
    res.end('{}');
  });
  const proxy = await startLlmProxy({
    litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary', 'ordinary'],
  });
  t.after(() => proxy.close());
  const send = model => fetch(`${proxy.listenUrl}/v1/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
    body: JSON.stringify({ model, max_tokens: 4 }),
  });
  const first = await send('secondary');
  assert.equal(first.status, 429);
  assert.equal(first.headers.get('retry-after'), '30');
  assert.equal((await send('secondary')).status, 429);
  assert.equal((await send('ordinary')).status, 200);
  assert.equal(calls.filter(c => c.secondary && c.body).length, 1);
  assert.equal(proxy.getMetrics().providerOffline, false);
});

test('a 429 arriving during a second catalog probe prevents dispatch', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const { request, state, calls } = await fixture(t, ({ res }) => {
    if (state.catalogGate) res.end('{}');
    else started.resolve(res);
  });
  const send = () => request('/v1/messages', { model: 'secondary', max_tokens: 4 }, {
    'x-litellm-spend-logs-metadata': JSON.stringify({ sandbox: 'ai-sandbox', run_id: randomUUID() }),
  });
  const first = send();
  const upstream = await started.promise;
  const gate = state.catalogGate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const second = send();
  await gate.started.promise;
  const deadline = new Date(Date.now() + 60_000).toUTCString();
  upstream.writeHead(429, { 'retry-after': deadline });
  upstream.end('{}');
  assert.equal((await first).headers.get('retry-after'), deadline);
  gate.release.resolve();
  assert.equal((await second).status, 429);
  assert.equal(calls.filter(c => c.body).length, 1);
});

test('refuses partial configuration, shared credentials and non-private secondary endpoints', () => {
  const defaults = primaryConfig();
  const extra = { ...defaults, EXTRA_MODELS: 'secondary', EXTRA_KEY: key(), EXTRA_CA_FILE: new URL(import.meta.url) };
  assert.throws(() => createGateway({ ...defaults, PRIMARY_KEY: defaults.MODEL_GATEWAY_KEY }));
  assert.throws(() => createGateway({ ...defaults, EXTRA_KEY: key() }));
  for (const EXTRA_URL of ['http://127.0.0.1', 'https://public.invalid', 'https://127.0.0.1/?route=default']) {
    assert.throws(() => createGateway({ ...extra, EXTRA_URL }));
  }
  assert.doesNotThrow(() => createGateway({ ...defaults, EXTRA_MODELS: '' }));
});

test('filters credentials and metadata; a disconnected reserved model can never hit the primary', async t => {
  const { request, calls, state } = await fixture(t);
  assert.equal((await request('/v1/models', null, { authorization: '' })).status, 401);
  assert.equal((await request('/v1/models', null, { origin: 'https://example.invalid' })).status, 401);
  assert.equal((await request('/key/generate', {})).status, 403);
  assert.equal(calls.length, 0);
  assert.deepEqual((await (await request('/v1/models')).json()).data, [
    { id: 'ordinary', object: 'model' }, { id: 'secondary', object: 'model' },
  ]);
  assert.deepEqual((await (await request('/model/info')).json()).data, [
    { model_name: 'ordinary', model_info: { max_input_tokens: 100 } },
    { model_name: 'secondary', model_info: { max_input_tokens: 100 } },
  ]);
  state.online = false;
  const offline = await request('/v1/messages', { model: 'secondary', max_tokens: 20 });
  assert.equal(offline.status, 503);
  assert.equal((await offline.json()).error.code, 'provider_offline');
  assert.deepEqual((await (await request('/v1/models')).json()).data.map(m => m.id), ['ordinary']);
  assert.equal((await request('/v1/responses', { model: 'private' })).status, 403);
  const primary = await request('/v1/responses', {
    model: 'ordinary', input: 'hello', api_base: 'other', fallbacks: ['secondary'], extra_headers: { test: true },
  }, { cookie: 'private' });
  assert.equal(primary.status, 200);
  assert.equal(primary.headers.get('set-cookie'), null);
  assert.deepEqual(calls.filter(c => c.body), [
    { secondary: false, path: '/v1/responses', body: { model: 'ordinary', input: 'hello' } },
  ]);
});

test('a stripped harness name still selects the qualified route and never inherits bare model pricing', async t => {
  const model = 'optional/secondary';
  const { url, env, calls } = await fixture(t, ({ res }) => res.end(JSON.stringify({
    type: 'message', id: 'sample', content: [{ type: 'text', text: 'answer' }],
    usage: { input_tokens: 10, output_tokens: 2 }, stop_reason: 'end_turn',
  })), model);
  const proxy = await startLlmProxy({
    litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY,
    cli: 'antigravity', allowedModels: [model, 'secondary'],
  });
  t.after(() => proxy.close());
  const response = await fetch(`${proxy.listenUrl}/v1beta/models/secondary:generateContent`, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
  });
  await response.text();
  assert.equal(calls.at(-1).body.model, model);
  assert.equal(calls.at(-1).secondary, true);
  assert.equal(response.status, 200);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
});

test('routes native Messages and converts multi-turn Chat tool calls without provider overrides', async t => {
  const { request, calls } = await fixture(t, ({ res }) => res.end(JSON.stringify({
    id: 'one', type: 'message', content: [{ type: 'text', text: 'result' }], stop_reason: 'end_turn',
    usage: { input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 2 },
  })));
  const messages = [{ role: 'user', content: 'hello' }];
  const native = await request('/v1/messages?beta=true', { model: 'secondary', max_tokens: 20, messages });
  assert.equal((await native.json()).content[0].text, 'result');
  const chat = await request('/v1/chat/completions', {
    model: 'secondary', messages: [
      { role: 'system', content: 'rule' }, ...messages,
      { role: 'assistant', tool_calls: [{ id: 'one', type: 'function', function: { name: 'inspect', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'one', content: 'ok' },
    ],
    tools: [{ type: 'function', function: { name: 'inspect' } }],
  });
  const result = await chat.json();
  assert.equal(result.choices[0].message.content, 'result');
  assert.equal(result.usage.prompt_tokens, 10);
  assert.equal(calls.at(-1).path, '/v1/messages');
  assert.equal(calls.at(-1).body.system, 'rule');
  assert.equal(calls.at(-1).body.tools[0].name, 'inspect');
  assert.deepEqual(calls.at(-1).body.messages.map(m => m.content[0].type), ['text', 'tool_use', 'tool_result']);
});

test('translation distinguishes final usage, empty tool inputs and truncated arguments from outages', async () => {
  const usage = { input_tokens: 3, output_tokens: 6, reasoning_tokens: 4 };
  for (const path of ['/v1/responses', '/v1/chat/completions']) {
    const chat = path.endsWith('completions');
    const details = chat ? 'completion_tokens_details' : 'output_tokens_details';
    const result = fromMessage({ id: 'fixture', content: [], usage }, path, 'test');
    assert.equal(result.usage[details]?.reasoning_tokens, 4);
    async function stream(args, stop, finalUsage) {
      const events = [
        { type: 'message_start', message: { id: 'fixture', usage: { input_tokens: 3, output_tokens: 1 } } },
        { type: 'content_block_start', content_block: { type: 'tool_use', id: 't', name: 'tool', input: {} } },
        { type: 'content_block_delta', delta: { partial_json: args } },
        { type: 'content_block_stop' },
        { type: 'message_delta', delta: { stop_reason: stop }, usage: finalUsage },
        { type: 'message_stop' },
      ];
      const frames = events.map(ev => Buffer.from(`data: ${JSON.stringify(ev)}\n\n`));
      return (await Array.fromAsync(translateStream(frames, path, 'test'))).join('');
    }
    const empty = await stream('', 'tool_use', undefined);
    assert.match(empty, /"arguments":"\{\}"/);
    assert.doesNotMatch(empty, /"(?:output|completion)_tokens":1/);
    const limited = await stream('{"x":', 'max_tokens', usage);
    assert.match(limited, chat ? /"finish_reason":"length"/ : /response\.incomplete/);
    assert.match(limited, /"reasoning_tokens":4/);
  }
});

test('streams Responses tool calls with terminal usage through the sandbox', async t => {
  const { url, env } = await fixture(t, ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const parts = [
      { type: 'message_start', message: { id: 'one', usage: { input_tokens: 3, cache_read_input_tokens: 4 } } },
      { type: 'content_block_start', content_block: { type: 'tool_use', name: 'inspect', id: 'call1', input: {} } },
      { type: 'content_block_delta', delta: { partial_json: '{"x":' } },
      { type: 'content_block_delta', delta: { partial_json: '1}' } },
      { type: 'content_block_stop' },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    const data = parts.map(p => `event: ${p.type}\r\ndata: ${JSON.stringify(p)}\r\n\r\n`).join('');
    res.write(data.slice(0, 17));
    return res.end(data.slice(17));
  });
  const proxy = await startLlmProxy({ litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary'] });
  t.after(() => proxy.close());
  const response = await fetch(`${proxy.listenUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
    body: JSON.stringify({ model: 'secondary', input: 'hello', stream: true }),
  });
  const sse = await response.text();
  assert.match(sse, /response.function_call_arguments.delta/);
  assert.match(sse, /response.completed/);
  assert.match(sse, /"call_id":"call1"/);
  const events = sse.split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const deltas = events.filter(event => event.type === 'response.function_call_arguments.delta');
  assert.equal(deltas.map(e => e.delta).join(''), '{"x":1}');
  assert.equal(events.find(e => e.type === 'response.function_call_arguments.done').arguments, '{"x":1}');
  assert.equal(events.find(e => e.type === 'response.completed').response.output[0].arguments, '{"x":1}');
  const metrics = proxy.getMetrics();
  assert.equal(metrics.providerOffline, false);
  assert.equal(metrics.usage.inputTokens, 7);
  assert.equal(metrics.usage.outputTokens, 2);
  assert.equal(metrics.usage.cacheReadTokens, 4);
});

test('a broken stream is latched by the sandbox before a reconnect or CLI retry', async t => {
  const { url, env, calls } = await fixture(t, ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"one"}}\n\n');
    setTimeout(() => res.end(), 50);
  });
  let outages = 0;
  const proxy = await startLlmProxy({
    litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary'],
    onProviderOffline: () => { outages++; },
  });
  t.after(() => proxy.close());
  const send = () => fetch(`${proxy.listenUrl}/v1/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
    body: JSON.stringify({ model: 'secondary', max_tokens: 10, stream: true }),
  });
  assert.doesNotMatch(await (await send()).text(), /message_stop/);
  assert.equal(proxy.getMetrics().providerOffline, true);
  assert.equal((await send()).status, 503);
  assert.equal(calls.filter(c => c.body).length, 1);
  assert.equal(outages, 1);
});

test('confirmed removal between catalog and inference blocks replay without masking policy or other models', async t => {
  const { url, env, state, calls } = await fixture(t, ({ res, secondary }) => {
    if (secondary) {
      state.online = false;
      res.writeHead(404);
      return res.end('{}');
    }
    res.end(JSON.stringify({ model: 'ordinary', type: 'message', content: [] }));
  });
  const proxy = await startLlmProxy({
    litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary', 'ordinary'],
  });
  t.after(() => proxy.close());
  const send = (model, path = '/v1/messages') => fetch(proxy.listenUrl + path, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
    body: JSON.stringify({ model, max_tokens: 20 }),
  });
  assert.equal((await send('secondary')).status, 503);
  state.online = true;
  assert.equal((await send('secondary')).status, 503);
  assert.equal((await send('private')).status, 403);
  assert.equal((await send('secondary', '/admin')).status, 403);
  assert.equal((await send('ordinary')).status, 200);
  assert.equal(calls.filter(c => c.secondary && c.body).length, 1);
  assert.equal(proxy.getMetrics().blockedModelRequests, 1);
  assert.equal(proxy.getMetrics().blockedPathRequests, 1);
});

test('a disconnect after dispatch is an outage with unknown cost, not a free retry', async t => {
  const { url, env } = await fixture(t, ({ res }) => res.destroy());
  const proxy = await startLlmProxy({
    litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary'],
  });
  t.after(() => proxy.close());
  const response = await fetch(`${proxy.listenUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
    body: JSON.stringify({ model: 'secondary', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'provider_offline');
  assert.equal(response.headers.has('x-model-status'), false);
  assert.equal(proxy.getMetrics().providerOffline, true);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
});

test('a primary discovery failure is inconclusive, but a failed inference confirms loss of the cached route', async t => {
  const { request, state } = await fixture(t, ({ res }) => {
    state.primaryOffline = true;
    res.destroy();
  });

  assert.equal((await request('/v1/models')).status, 200);
  state.primaryOffline = true;
  assert.equal((await request('/v1/models')).status, 503);
  state.primaryOffline = false;
  assert.equal((await request('/v1/models')).status, 200);
  const lost = await request('/v1/responses', { model: 'ordinary', input: 'fixture' });
  assert.equal(lost.status, 503);
  assert.equal(lost.headers.get('x-model-status'), 'provider_offline');
  assert.equal(lost.headers.get('x-inference-uncertain'), '1');
  assert.equal((await request('/v1/models')).status, 503);
});

test('a dispatched timeout keeps a confirmed bill, otherwise marks the amount unknown', async t => {
  const { url, env } = await fixture(t, ({ res, body }) => {
    if (body.max_tokens === 10) res.setHeader('x-litellm-response-cost', '0.15');
    res.writeHead(504);
    res.end('{}');
  });
  for (const max_tokens of [10, 20]) {
    const proxy = await startLlmProxy({
      litellmBaseUrl: url, litellmApiKey: env.MODEL_GATEWAY_KEY, allowedModels: ['secondary'],
    });
    t.after(() => proxy.close());
    const result = await fetch(`${proxy.listenUrl}/v1/messages`, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
      body: JSON.stringify({ model: 'secondary', max_tokens }),
    });
    assert.equal((await result.json()).error.code, 'provider_offline');
    const { cost } = proxy.getMetrics();
    if (max_tokens === 10) assert.equal(cost.totalUsd, 0.15);
    else assert.equal(cost.source, 'unavailable');
  }
});

test('a failed catalog probe interrupts a live secondary stream but not the primary', { timeout: 5000 }, async t => {
  let primary;
  const { request, state } = await fixture(t, ({ res, secondary }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (!secondary) {
      primary = res;
      res.write('data: {"type":"response.created"}\n\n');
      return;
    }
    res.write('data: {"type":"message_start","message":{"id":"fixture"}}\n\n');
  });
  const ordinary = await request('/v1/responses', { model: 'ordinary', input: 'hello', stream: true });
  const live = await request('/v1/responses', { model: 'secondary', input: 'hello', stream: true });
  const reader = live.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /response.created/);
  state.online = false;
  await request('/v1/models');
  await assert.rejects(async () => { while (!(await reader.read()).done) { /* drain buffered events */ } });
  primary.end('data: {"type":"response.completed"}\n\n');
  assert.match(await ordinary.text(), /response.completed/);
});
