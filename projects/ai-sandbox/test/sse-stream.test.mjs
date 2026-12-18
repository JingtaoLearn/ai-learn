import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { parseLiteLLMModelInfo } from '../src/pricing.mjs';
import { startLlmProxy } from '../src/proxy.mjs';

const PREFIX = 'upstream_stream_read_error (server_error): ';
const USAGE = 'data: {"usage":{"prompt_tokens":20,"completion_tokens":3}}\n\ndata: [DONE]\n\n';

// Drive the public proxy with in-memory streams; each upstream reply is an iterable of chunks.
async function memoryProxy(t, { sseKeepaliveMs } = {}) {
  const replies = [];
  t.mock.method(http.Server.prototype, 'listen', function (...args) {
    args.at(-1)();
    return this;
  });
  t.mock.method(http, 'request', (url, options, respond) => {
    const request = new EventEmitter();
    request.end = () => {
      const upstream = Readable.from(replies.shift());
      upstream.statusCode = 200;
      upstream.headers = { 'content-type': 'text/event-stream' };
      respond(upstream);
    };
    return request;
  });
  const bills = [];
  const proxy = await startLlmProxy({
    litellmBaseUrl: 'http://upstream.invalid',
    litellmApiKey: 'fake',
    allowedModels: ['text'],
    pricingMap: parseLiteLLMModelInfo({
      data: [{ model_name: 'text', model_info: { input_cost_per_token: 0.001, output_cost_per_token: 0.01 } }],
    }),
    sseKeepaliveMs,
    onInferenceCost: (usd) => bills.push(usd),
  });
  t.after(() => proxy.close());

  async function stream(chunks) {
    replies.push(chunks);
    const req = Readable.from([Buffer.from(JSON.stringify({ model: 'text', stream: true }))], { autoDestroy: false });
    req.url = '/v1/chat/completions';
    req.method = 'POST';
    req.headers = { authorization: `Bearer ${proxy.sessionToken}` };
    const res = new PassThrough();
    res.writeHead = (status) => { res.statusCode = status; };
    const out = [];
    res.on('data', (c) => out.push(c));
    const ended = once(res, 'end');
    proxy.server.emit('request', req, res);
    await ended;
    return Buffer.concat(out);
  }
  return { stream, bills, proxy };
}

function splitAt(buf, offset) {
  return [buf.subarray(0, offset), buf.subarray(offset)];
}

function bytewise(buf) {
  return Array.from(buf, (b) => Buffer.from([b]));
}

function errorStream(eol) {
  const error = {
    type: 'error',
    error: {
      type: 'server_error',
      code: 'messages_translation_error',
      message: 'messages_translation_error: An unexpected error occurred during streaming — 请重试',
    },
  };
  const fixed = structuredClone(error);
  fixed.error.code = PREFIX + fixed.error.code;
  fixed.error.message = PREFIX + fixed.error.message;
  const delta = `data: {"choices":[{"delta":{"content":"héllo 世界 🚀"}}]}${eol}${eol}`;
  const event = (body) => `event: error${eol}data: ${JSON.stringify(body)}${eol}${eol}`;
  return {
    input: Buffer.from(delta + event(error) + USAGE),
    expected: Buffer.from(delta + event(fixed) + USAGE),
  };
}

for (const [name, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`an error event with ${name} line endings is normalized identically at every split, including multibyte text`, async (t) => {
    const { stream, bills } = await memoryProxy(t);
    const { input, expected } = errorStream(eol);
    assert.equal(expected.toString('utf8').split(PREFIX).length - 1, 2, 'one prefix per error field');

    let requests = 0;
    for (let offset = 1; offset < input.length; offset += 1) {
      const out = await stream(splitAt(input, offset));
      requests += 1;
      if (!out.equals(expected)) assert.equal(out.toString('utf8'), expected.toString('utf8'), `split at byte ${offset}`);
    }
    assert.deepEqual(await stream(bytewise(input)), expected);
    requests += 1;

    // Usage is still finalized exactly once per inference.
    assert.equal(bills.length, requests);
    assert.ok(bills.every((usd) => usd === 0.05));
  });
}

test('successful deltas and tool arguments containing the error phrase pass through byte-exact', async (t) => {
  const { stream, bills, proxy } = await memoryProxy(t);
  const phrase = 'messages_translation_error: An unexpected error occurred during streaming';
  const events = [
    { choices: [{ delta: { content: `The log said "${phrase}" — 修复` } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: `{"note":"${phrase}"}` } }] } }] },
    { type: 'response.completed', response: { error: null, output: [{ content: [{ text: phrase }] }] } },
  ];
  const input = Buffer.from(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + USAGE);

  assert.deepEqual(await stream([input]), input);
  assert.deepEqual(await stream(bytewise(input)), input);
  assert.deepEqual(bills, [0.05, 0.05]);
  assert.equal(proxy.getMetrics().requests.length, 2);
});

test('an unterminated final error event is still normalized at end of stream', async (t) => {
  const { stream } = await memoryProxy(t);
  const body = 'data: {"error":{"message":"An unexpected error occurred during streaming"}}';
  const out = await stream([Buffer.from(body.slice(0, 30)), Buffer.from(body.slice(30))]);
  assert.equal(out.toString('utf8'), `data: {"error":{"message":"${PREFIX}An unexpected error occurred during streaming"}}`);
});

test('an oversized event streams through raw and later error events are still normalized', async (t) => {
  const { stream } = await memoryProxy(t);
  const { input: errorInput, expected: errorExpected } = errorStream('\n');
  const big = Buffer.from(`data: {"choices":[{"delta":{"content":"${'messages_translation_error '.repeat(60_000)}"}}]}\n\n`);
  const input = Buffer.concat([big, errorInput]);
  const chunks = [];
  for (let i = 0; i < input.length; i += 65_536) chunks.push(input.subarray(i, i + 65_536));
  assert.deepEqual(await stream(chunks), Buffer.concat([big, errorExpected]));
});

function keepalivePositions(text) {
  const at = [];
  for (let i = text.indexOf(': keepalive\n\n'); i !== -1; i = text.indexOf(': keepalive\n\n', i + 1)) at.push(i);
  return at;
}

async function* paced(parts, pauseMs) {
  for (const [i, part] of parts.entries()) {
    if (i > 0) await sleep(pauseMs);
    yield Buffer.from(part);
  }
}

for (const [name, parts] of [
  ['a blank line split across LF packets', ['data: {"choices":[{"delta":{"content":"a"}}]}\n', '\n']],
  ['a blank line split across CRLF packets', ['data: {"choices":[{"delta":{"content":"a"}}]}\r\n', '\r\n']],
  ['a CRLF blank line split between CR and LF', ['data: {"choices":[{"delta":{"content":"a"}}]}\r\n\r', '\n']],
  ['a stall inside a data line', ['data: {"choices":[{"delta":{"con', 'tent":"a"}}]}\n\n']],
]) {
  test(`heartbeats resume after ${name} and never land inside an event`, async (t) => {
    const { stream } = await memoryProxy(t, { sseKeepaliveMs: 20 });
    // Each pause is long enough for several heartbeats.
    const text = (await stream(paced([...parts, USAGE], 120))).toString('utf8');
    const pings = keepalivePositions(text);
    assert.ok(pings.length >= 2, `expected heartbeats, got ${pings.length}`);
    for (const at of pings) {
      assert.ok(at === 0 || /\n\r?\n$/.test(text.slice(0, at)), `heartbeat at ${at} is inside an event`);
    }
    assert.equal(text.split(': keepalive\n\n').join(''), parts.join('') + USAGE);
  });
}

test('rewritten SSE error responses strip upstream content-length instead of truncating JSON', async (t) => {
  const payload = Buffer.from(
    'event: error\ndata: {"error":{"message":"messages_translation_error: retry"}}\n\n',
    'utf8'
  );
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'content-length': String(payload.length),
    });
    res.end(payload);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const proxy = await startLlmProxy({
    litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
    litellmApiKey: 'fake',
    allowedModels: ['m'],
    pricingMap: new Map(),
  });
  t.after(() => proxy.close());
  const res = await fetch(`${proxy.listenUrl}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proxy.sessionToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true }),
  });
  const text = await res.text();
  assert.ok(text.includes('upstream_stream_read_error (server_error): messages_translation_error: retry'));
  assert.ok(text.endsWith('\n\n'), `expected complete SSE event ending with blank line, got: ${JSON.stringify(text)}`);
});

test('Gemini native bridge streams never emit : keepalive comments (Antigravity iterateResponseStream compatibility)', async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 90);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const proxy = await startLlmProxy({
    litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
    litellmApiKey: 'fake',
    allowedModels: ['gemini-4-neon'],
    cli: 'antigravity',
    sseKeepaliveMs: 20,
    pricingMap: new Map(),
  });
  t.after(() => proxy.close());
  const res = await fetch(`${proxy.listenUrl}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'x-goog-api-key': proxy.sessionToken, 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(': keepalive'), `unexpected keepalive comment in Gemini SSE stream: ${text}`);
  assert.ok(text.includes('"text":"OK"'));
});
