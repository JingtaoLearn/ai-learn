import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { parseLiteLLMModelInfo } from '../src/pricing.mjs';
import { startLlmProxy } from '../src/proxy.mjs';

const modelInfo = {
  input_cost_per_token: 0.001,
  output_cost_per_token: 0.01,
  max_output_tokens: 100,
};

// Use the public proxy with in-memory HTTP streams at both ends. No ports or connections.
async function localProxy(t, { billingGuard, replies = [], pricing = modelInfo }) {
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
    billingGuard,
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

test('checks each inference before forwarding and settles header or metered usage before the next request', async (t) => {
  const quotes = [];
  const bills = [];
  const { post, forwarded, proxy } = await localProxy(t, {
    billingGuard(quote) {
      quotes.push(quote);
      if (bills.length === 2) throw new Error('No budget left');
      return (usd) => bills.push(usd);
    },
    replies: [
      { headers: { 'x-litellm-response-cost': '0.17' } },
      { sse: 'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":3}}\n\ndata: [DONE]\n\n' },
    ],
  });
  assert.equal(await post('/v1/responses', { model: 'text', max_output_tokens: 20 }), 200);
  assert.equal(await post('/v1/chat/completions', { model: 'text', stream: true, max_completion_tokens: 7 }), 200);
  assert.equal(await post('/v1/messages', { model: 'text', max_tokens: 1 }), 402);
  assert.equal(forwarded.length, 2);
  assert.deepEqual(quotes.map((q) => q.outputUsd), [0.2, 0.07, 0.01]);
  assert.ok(quotes.every((q) => q.inputUsd > 0));
  assert.deepEqual(bills, [0.17, 0.05]);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.22);
});

test('Gemini streaming and JSON use the same admission rule; counting tokens is not generation', async (t) => {
  const bills = [];
  const { post, forwarded } = await localProxy(t, {
    billingGuard() {
      if (bills.length === 2) throw new Error('Budget spent');
      return (usd) => bills.push(usd);
    },
    replies: [
      { json: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 8 } } },
      { sse: 'data: [DONE]\n\n', headers: { 'x-litellm-response-cost': '0.12' } },
    ],
  });
  const route = '/v1beta/models/text:';
  const body = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
  assert.equal(await post(route + 'generateContent', body), 200);
  assert.equal(await post(route + 'streamGenerateContent', body), 200);
  assert.equal(await post(route + 'countTokens', body), 200);
  assert.equal(await post(route + 'generateContent', body), 402);
  assert.equal(forwarded.length, 2);
  assert.deepEqual(bills, [0.09, 0.12]);
});

test('partial pricing signals an unknown quote before any paid request can leave the proxy', async (t) => {
  const quotes = [];
  const { post, forwarded, proxy } = await localProxy(t, {
    pricing: { input_cost_per_token: 0.002, output_cost_per_token: null },
    billingGuard(quote) {
      quotes.push(quote);
      return () => {};
    },
  });
  assert.equal(await post('/v1/responses', { model: 'text', max_output_tokens: 80 }), 402);
  assert.deepEqual(quotes, [null]);
  assert.deepEqual(forwarded, []);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
});

test('a partial response after a known charge reports unknown, not a zero or a complete subtotal', async (t) => {
  const bills = [];
  const { post, forwarded, proxy } = await localProxy(t, {
    billingGuard() {
      if (bills.includes(null)) throw new Error('Unknown bill');
      return (usd) => bills.push(usd);
    },
    replies: [
      { headers: { 'x-litellm-response-cost': '0.3' } },
      { json: { usage: { input_tokens: 12 } } },
    ],
  });
  await post('/responses', { model: 'text' });
  await post('/responses', { model: 'text' });
  assert.deepEqual(bills, [0.3, null]);
  assert.equal(await post('/chat/completions', { model: 'text' }), 402);
  assert.equal(forwarded.length, 2);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.3);
});

test('guarded shutdown waits for an already-issued inference before taking final metrics', async (t) => {
  const issued = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    billingGuard() {
      issued.resolve();
      return (usd) => bills.push(usd);
    },
    replies: [{ wait: upstream.promise, json: { usage: { input_tokens: 50, output_tokens: 20 } } }],
  });
  const response = post('/v1/responses', { model: 'text' });
  await issued.promise;
  const closing = proxy.close();
  setImmediate(upstream.resolve);
  await closing;
  assert.deepEqual(bills, [0.25]);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.25);
  await response;
});

test('a provider error reconciles a reported charge or freezes billing if the charge is unknown', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    billingGuard: () => (usd) => bills.push(usd),
    replies: [
      { status: 502, headers: { 'x-litellm-response-cost': '0.18' } },
      { status: 503 },
    ],
  });
  await post('/v1beta/models/text:generateContent', { contents: [] });
  await post('/v1/messages', { model: 'text', max_tokens: 10 });
  assert.deepEqual(bills, [0.18, null]);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.18);
  assert.equal(proxy.getMetrics().cost.source, 'unavailable');
});

test('an interrupted Gemini stream retains its header charge in both settlement and trace', async (t) => {
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    billingGuard: () => (usd) => bills.push(usd),
    replies: [{ sse: 'data: {}\n\n', interrupt: true, headers: { 'x-litellm-response-cost': '0.3' } }],
  });
  await post('/v1beta/models/text:streamGenerateContent', { contents: [] });
  assert.deepEqual(bills, [0.3]);
  assert.equal(proxy.getMetrics().requests.length, 1);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.3);
});

test('a stream that never settles cannot hold guarded shutdown open indefinitely', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const issued = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  const bills = [];
  const { post, proxy } = await localProxy(t, {
    billingGuard() {
      issued.resolve();
      return (usd) => bills.push(usd);
    },
    replies: [{ wait: upstream.promise }],
  });
  const response = post('/v1/responses', { model: 'text' });
  await issued.promise;
  const closing = proxy.close();
  t.mock.timers.tick(600_000);
  const atDeadline = bills.slice();
  upstream.resolve();
  await Promise.all([closing, response]);
  assert.deepEqual(atDeadline, [null]);
  assert.deepEqual(bills, [null]);
});
