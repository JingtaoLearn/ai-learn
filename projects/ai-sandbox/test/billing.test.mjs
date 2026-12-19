import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { parseLiteLLMModelInfo } from '../src/pricing.mjs';
import { startLlmProxy } from '../src/proxy.mjs';
import { resolveAllowedModels } from '../src/config.mjs';

const modelInfo = {
  input_cost_per_token: 0.001,
  output_cost_per_token: 0.01,
};

async function disconnectDuringStream(t, route, body) {
  let providerResponse;
  const provider = http.createServer((req, res) => {
    req.resume();
    providerResponse = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { provider.close(); provider.closeAllConnections(); });
  const bills = [];
  const proxy = await startLlmProxy({
    litellmBaseUrl: `http://127.0.0.1:${provider.address().port}`,
    litellmApiKey: 'fake',
    allowedModels: ['text'],
    pricingMap: parseLiteLLMModelInfo({ data: [{ model_name: 'text', model_info: modelInfo }] }),
    onInferenceCost: (usd) => bills.push(usd),
  });
  t.after(() => proxy.close());
  const disconnected = Promise.withResolvers();
  proxy.server.once('request', (_, res) => res.once('close', disconnected.resolve));
  const client = http.request(proxy.listenUrl + route, {
    method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
  });
  client.end(JSON.stringify(body));
  const [response] = await once(client, 'response');
  await once(response, 'data');
  response.destroy();
  await disconnected.promise;
  const closing = proxy.close();
  providerResponse.end('data: {"usage":{"prompt_tokens":20,"completion_tokens":3}}\n\ndata: [DONE]\n\n');
  await closing;
  assert.deepEqual(bills, [0.05]);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.05);
}

test('client disconnect still drains the final upstream usage event before close', async (t) => {
  await disconnectDuringStream(t, '/v1/chat/completions', { model: 'text', stream: true });
});

test('Gemini client disconnect still drains usage from the translated stream', async (t) => {
  await disconnectDuringStream(t, '/v1beta/models/text:streamGenerateContent', { contents: [] });
});

// Use the public proxy with in-memory HTTP streams at both ends. No ports or connections.
async function localProxy(t, { onInferenceCost, replies = [], pricing = modelInfo, options = {} }) {
  const forwarded = [];
  t.mock.method(http.Server.prototype, 'listen', function (...args) {
    args.at(-1)();
    return this;
  });
  t.mock.method(http, 'request', (url, options, respond) => {
    const request = new EventEmitter();
    request.end = (body) => {
      forwarded.push(JSON.parse(body));
      const reply = replies.shift() ?? {};
      const stream = Readable.from((async function* () {
        if (reply.wait) await reply.wait;
        yield Buffer.from(reply.sse ?? JSON.stringify(reply.json ?? {}));
        if (reply.interrupt) throw new Error('upstream closed');
      })());
      stream.statusCode = reply.status ?? 200;
      stream.headers = { 'content-type': reply.sse ? 'text/event-stream' : 'application/json', ...reply.headers };
      respond(stream);
    };
    return request;
  });
  const proxy = await startLlmProxy({
    litellmBaseUrl: 'http://upstream.invalid',
    litellmApiKey: 'fake',
    allowedModels: ['text'],
    pricingMap: parseLiteLLMModelInfo({ data: [{ model_name: 'text', model_info: pricing }] }),
    onInferenceCost,
    ...options,
  });
  t.after(() => proxy.close());
  async function post(url, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))], { autoDestroy: false });
    req.url = url;
    req.method = 'POST';
    req.headers = { authorization: `Bearer ${proxy.sessionToken}` };
    const res = new PassThrough();
    res.writeHead = (status) => { res.statusCode = status; };
    res.resume();
    const finished = once(res, 'finish');
    proxy.server.emit('request', req, res);
    await finished;
    return res.statusCode;
  }
  return { post, forwarded, proxy };
}

test('a Gemini slug selects the assigned LiteLLM ID, not a cheaper base model', async (t) => {
  const model = 'vendor/region/gemini-demo';
  const { post, forwarded, proxy } = await localProxy(t, {
    options: {
      cli: 'antigravity', ...resolveAllowedModels(model, [], 'antigravity'),
      pricingMap: parseLiteLLMModelInfo({ data: [
        { model_name: model, model_info: modelInfo },
        { model_name: 'gemini-demo', model_info: { input_cost_per_token: 0.0001, output_cost_per_token: 0.001 } },
      ] }),
    },
    replies: [{ json: { model: 'gemini-demo', usage: { prompt_tokens: 20, completion_tokens: 3 } } }],
  });
  assert.equal(await post('/v1beta/models/gemini-demo:generateContent', { contents: [] }), 200);
  assert.equal(forwarded[0].model, model);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.05);
  assert.equal(await post('/v1/chat/completions', { model: 'gemini-demo' }), 403);
});

test('missing pricing never blocks inference or hides later charges on either protocol', async (t) => {
  const bills = [];
  const { post, forwarded, proxy } = await localProxy(t, {
    pricing: { input_cost_per_token: 0.002, output_cost_per_token: null },
    onInferenceCost: (usd) => bills.push(usd),
    replies: [
      { json: { usage: { input_tokens: 12, output_tokens: 8 } } },
      { headers: { 'x-litellm-response-cost': '0.3' } },
      { headers: { 'x-litellm-response-cost': '0.17' } },
    ],
  });
  assert.equal(await post('/v1/responses', { model: 'text' }), 200);
  assert.equal(await post('/v1beta/models/text:generateContent', { contents: [] }), 200);
  assert.equal(await post('/chat/completions', { model: 'text' }), 200);
  assert.equal(forwarded.length, 3);
  assert.deepEqual(bills, [null, 0.3, 0.17]);
  assert.deepEqual(proxy.getMetrics().requests.map((r) => r.costUsd), [null, 0.3, 0.17]);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.47);
});

test('an explicit zero overrides usage; provider errors cost zero unless a charge was returned', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    onInferenceCost: (usd) => bills.push(usd),
    replies: [
      { headers: { 'x-litellm-response-cost': '0' }, json: { usage: { input_tokens: 50, output_tokens: 20 } } },
      { status: 429 },
      { status: 503 },
      { status: 502, headers: { 'x-litellm-response-cost': '0.18' } },
    ],
  });
  assert.equal(await post('/v1/responses', { model: 'text' }), 200);
  assert.equal(await post('/v1/messages', { model: 'text' }), 429);
  assert.equal(await post('/v1beta/models/text:generateContent', { contents: [] }), 503);
  assert.equal(await post('/v1beta/models/text:generateContent', { contents: [] }), 502);
  assert.deepEqual(bills, [0, 0, 0, 0.18]);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.18);
  assert.notEqual(proxy.getMetrics().cost.source, 'unavailable');
});

test('an idle or token-count-only sandbox has no inference, zero spend and no observer calls', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, { onInferenceCost: (usd) => bills.push(usd) });
  assert.equal(proxy.getMetrics().cost.source, 'no_inference');
  await post('/v1/messages/count_tokens', { model: 'text' });
  await post('/v1beta/models/text:countTokens', { contents: [] });
  await proxy.close();
  assert.deepEqual(bills, []);
  assert.deepEqual(proxy.getMetrics().requests, []);
  assert.equal(proxy.getMetrics().cost.source, 'no_inference');
  assert.equal(proxy.getMetrics().cost.totalUsd, 0);
});

test('a throwing or rejecting observer cannot affect responses or change metered usage', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    onInferenceCost(usd) {
      bills.push(usd);
      if (bills.length === 1) throw new Error('Observer unavailable');
      return Promise.reject(new Error('Observer unavailable'));
    },
    replies: [
      { json: { usage: { input_tokens: 50, output_tokens: 20 } } },
      { sse: 'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":3}}\n\ndata: [DONE]\n\n' },
    ],
  });
  assert.equal(await post('/v1/responses', { model: 'text' }), 200);
  assert.equal(await post('/v1beta/models/text:streamGenerateContent', { contents: [] }), 200);
  assert.deepEqual(bills, [0.25, 0.05]);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.3);
});

test('an interrupted Gemini stream retains its header charge in both settlement and trace', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    onInferenceCost: (usd) => bills.push(usd),
    replies: [{ sse: 'data: {}\n\n', interrupt: true, headers: { 'x-litellm-response-cost': '0.3' } }],
  });
  await post('/v1beta/models/text:streamGenerateContent', { contents: [] });
  assert.deepEqual(bills, [0.3]);
  assert.equal(proxy.getMetrics().requests.length, 1);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.3);
});

test('close drains for 15–30s, preserves known headers and ignores late results on both paths', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const release = Promise.withResolvers();
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    onInferenceCost: (usd) => bills.push(usd),
    replies: [
      { wait: release.promise, json: { usage: { input_tokens: 50, output_tokens: 20 } } },
      { wait: release.promise, headers: { 'x-litellm-response-cost': '0.21' }, sse: 'data: [DONE]\n\n' },
    ],
  });
  const responses = [
    post('/v1/responses', { model: 'text' }),
    post('/v1beta/models/text:streamGenerateContent', { contents: [] }),
  ];
  await new Promise(setImmediate);
  let closed = false;
  const closing = proxy.close().then(() => { closed = true; });
  t.mock.timers.tick(14_999);
  const early = bills.slice();
  t.mock.timers.tick(15_001);
  await new Promise(setImmediate);
  const closedByDeadline = closed;
  release.resolve();
  await Promise.all([closing, ...responses]);
  assert.deepEqual(early, []);
  assert.equal(closedByDeadline, true);
  assert.deepEqual(bills, [null, 0.21]);
  assert.equal(proxy.getMetrics().requests.length, 2);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.21);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
});

test('lastStatus reports the most recent inference even after the request trace is full', async (t) => {
  const replies = Array.from({ length: 501 }, () => ({ headers: { 'x-litellm-response-cost': '0' } }));
  replies.push({ status: 503, json: { error: { message: 'overloaded' } } });
  const { post, proxy } = await localProxy(t, { replies });
  for (let i = 0; i < 501; i++) await post('/chat/completions', { model: 'text' });
  assert.equal(proxy.getMetrics().lastStatus, 200);
  assert.equal(await post('/chat/completions', { model: 'text' }), 503);
  const metrics = proxy.getMetrics();
  assert.equal(metrics.requests.length, 500);
  assert.equal(metrics.requests.at(-1).status, 200);
  assert.equal(metrics.lastStatus, 503);
});

test('a model listed only for its limits never turns unknown usage into a known $0', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    pricing: { max_input_tokens: 512_000, max_tokens: 32_768 },
    onInferenceCost: (usd) => bills.push(usd),
    replies: [{ json: { usage: { prompt_tokens: 40, completion_tokens: 9 } } }],
  });
  assert.equal(await post('/chat/completions', { model: 'text' }), 200);
  assert.deepEqual(bills, [null]);
  const metrics = proxy.getMetrics();
  assert.equal(metrics.cost.source, 'unavailable');
  assert.equal(metrics.cost.incomplete, true);
  assert.equal(metrics.cost.unmeteredRequests, 1);
  assert.equal(metrics.cost.totalRequests, 1);
});
