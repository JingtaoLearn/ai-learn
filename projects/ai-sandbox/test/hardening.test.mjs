import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { buildDockerRunArgs, buildDockerRunEnv } from '../src/docker.mjs';
import { createOpenAISseToGeminiSseTranslator, openAIChatToGeminiResponse } from '../src/gemini-bridge.mjs';
import { calculateTokenCost, parseLiteLLMModelInfo } from '../src/pricing.mjs';
import { startLlmProxy } from '../src/proxy.mjs';
import { createResponseTelemetryTap } from '../src/telemetry.mjs';

const UPSTREAM_KEY = 'sk-upstream-secret-hardening';

// Fake LiteLLM whose inference behaviour each test replaces through `upstream.handle`.
function createUpstream() {
  const received = [];
  const upstream = { received, handle: null };
  upstream.server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    received.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm' }] }));
      return;
    }
    if (upstream.handle) return upstream.handle(req, res, body);
    res.writeHead(200, { 'content-type': 'application/json', 'x-litellm-response-cost': '0' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  });
  return upstream;
}

function post(proxy, path, body, headers = {}) {
  return fetch(`${proxy.listenUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${proxy.sessionToken}`, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

describe('Proxy hardening', () => {
  let upstream;
  let proxy;

  before(async () => {
    upstream = createUpstream();
    upstream.server.listen(0, '127.0.0.1');
    await once(upstream.server, 'listening');
    proxy = await startLlmProxy({
      litellmBaseUrl: `http://127.0.0.1:${upstream.server.address().port}`,
      litellmApiKey: UPSTREAM_KEY,
      allowedModels: ['m', 'gemini-4-neon'],
      pricingMap: new Map(),
    });
  });

  after(async () => {
    await proxy.close();
    upstream.server.closeAllConnections();
    await new Promise((resolve) => upstream.server.close(resolve));
  });

  it('answers a malformed percent-encoded path with 400 and keeps serving', async () => {
    for (const path of ['/%zz', '/v1beta/models/%E0%A4%A:generateContent']) {
      const res = await fetch(`${proxy.listenUrl}${path}`, { signal: AbortSignal.timeout(2000) });
      assert.equal(res.status, 400, path);
    }
    const health = await fetch(`${proxy.listenUrl}/health`, { signal: AbortSignal.timeout(2000) });
    assert.equal(health.status, 200);
  });

  it('rejects malformed Gemini request shapes with 400 before any upstream call', async () => {
    upstream.received.length = 0;
    for (const body of [
      { contents: 5 },
      { contents: [null] },
      { contents: [{ role: 'user', parts: 5 }] },
      { contents: [], tools: 5 },
      { contents: [], tools: [{ functionDeclarations: 5 }] },
    ]) {
      const res = await post(proxy, '/v1beta/models/gemini-4-neon:generateContent', body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(upstream.received.length, 0);
  });

  it('forwards no query string on inference except the Anthropic beta flag', async () => {
    upstream.received.length = 0;
    upstream.handle = null;
    await (await post(proxy, '/v1/chat/completions?model=forbidden&key=x', { model: 'm', messages: [] })).text();
    await (await post(proxy, '/v1/messages?beta=true&model=forbidden', { model: 'm', messages: [], metadata: { user_id: 'u' } })).text();
    assert.deepEqual(upstream.received.map((r) => r.url), ['/v1/chat/completions', '/v1/messages?beta=true']);
    // Claude Code's metadata passes through.
    assert.deepEqual(JSON.parse(upstream.received[1].body).metadata, { user_id: 'u' });
  });

  it('rejects LiteLLM routing and control body fields before any upstream call', async () => {
    upstream.received.length = 0;
    for (const extra of [
      { fallbacks: ['forbidden'] },
      { mock_testing_fallbacks: true },
      { user_config: { model_list: [] } },
      { context_window_fallbacks: [{ m: ['forbidden'] }] },
      { api_base: 'http://evil.invalid' },
      { mock_response: 'free' },
    ]) {
      const res = await post(proxy, '/v1/chat/completions', { model: 'm', messages: [], ...extra });
      assert.equal(res.status, 400, JSON.stringify(extra));
    }
    assert.equal(upstream.received.length, 0);
  });

  it('never forwards the session token from a ?key= models listing', async () => {
    upstream.received.length = 0;
    const res = await fetch(`${proxy.listenUrl}/v1beta/models?key=${proxy.sessionToken}&pageSize=50`);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(upstream.received.length, 1);
    assert.ok(!upstream.received[0].url.includes(proxy.sessionToken));
    assert.equal(upstream.received[0].url, '/v1/models');
  });

  it('surfaces a mid-stream LiteLLM error on the Gemini bridge instead of a STOP completion', async () => {
    upstream.handle = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      res.end('data: {"error":{"message":"provider exploded","code":"500"}}\n\n');
    };
    const res = await post(proxy, '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', { contents: [] });
    const text = await res.text();
    assert.ok(text.includes('provider exploded'), text);
    assert.ok(!text.includes('finishReason'), text);
  });

  it('surfaces an upstream transport failure on the Gemini bridge instead of a clean end', async () => {
    upstream.handle = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      setTimeout(() => res.socket.destroy(), 20);
    };
    const res = await post(proxy, '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', { contents: [] });
    const text = await res.text();
    assert.ok(text.includes('"error"'), text);
    assert.ok(!text.includes('finishReason'), text);
  });

  it('answers 502 for a non-streaming Gemini response with unparsable tool arguments', async () => {
    upstream.handle = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{"a":' } }] }, finish_reason: 'tool_calls' }],
      }));
    };
    const res = await post(proxy, '/v1beta/models/gemini-4-neon:generateContent', { contents: [] });
    assert.equal(res.status, 502);
    upstream.handle = null;
  });
});

describe('Per-session request buffering limits', () => {
  async function limitedProxy(t, limits) {
    const upstream = createUpstream();
    const held = [];
    upstream.handle = (_req, res) => held.push(res);
    upstream.server.listen(0, '127.0.0.1');
    await once(upstream.server, 'listening');
    const proxy = await startLlmProxy({
      litellmBaseUrl: `http://127.0.0.1:${upstream.server.address().port}`,
      litellmApiKey: UPSTREAM_KEY,
      allowedModels: ['m'],
      pricingMap: new Map(),
      ...limits,
    });
    t.after(async () => {
      for (const res of held) res.end('{}');
      await proxy.close();
      upstream.server.closeAllConnections();
      await new Promise((resolve) => upstream.server.close(resolve));
    });
    const release = () => { for (const res of held.splice(0)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); } };
    const waitHeld = async (n) => { while (held.length < n) await new Promise((r) => setTimeout(r, 5)); };
    return { proxy, release, waitHeld };
  }

  it('refuses requests beyond the in-flight cap with 429 and recovers after release', async (t) => {
    const { proxy, release, waitHeld } = await limitedProxy(t, { maxInflightRequests: 1 });
    const first = post(proxy, '/v1/chat/completions', { model: 'm', messages: [] });
    await waitHeld(1);
    const second = await post(proxy, '/v1/chat/completions', { model: 'm', messages: [] });
    assert.equal(second.status, 429);
    release();
    assert.equal((await first).status, 200);
    const third = post(proxy, '/v1/chat/completions', { model: 'm', messages: [] });
    await waitHeld(1);
    release();
    assert.equal((await third).status, 200);
  });

  it('refuses a request that would exceed the buffered-bytes budget with 429', async (t) => {
    const { proxy, release, waitHeld } = await limitedProxy(t, { maxBufferedBytes: 4096 });
    const padding = 'x'.repeat(3000);
    const first = post(proxy, '/v1/chat/completions', { model: 'm', messages: [], padding });
    await waitHeld(1);
    const second = await post(proxy, '/v1/chat/completions', { model: 'm', messages: [], padding });
    assert.equal(second.status, 429);
    release();
    assert.equal((await first).status, 200);
  });
});

describe('Stream decoding across chunk boundaries', () => {
  it('keeps multi-byte characters split across Gemini bridge chunks intact', () => {
    const bytes = Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    const cut = bytes.indexOf(Buffer.from('你')) + 1;
    const translator = createOpenAISseToGeminiSseTranslator();
    const out = translator.push(bytes.subarray(0, cut)) + translator.push(bytes.subarray(cut));
    assert.ok(out.includes('你好'), out);
  });

  it('keeps multi-byte characters split across telemetry tap chunks intact', () => {
    const bytes = Buffer.from(
      'data: {"model":"模型","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
    );
    const cut = bytes.indexOf(Buffer.from('模')) + 1;
    const tap = createResponseTelemetryTap({ pathname: '/v1/chat/completions', contentType: 'text/event-stream' });
    tap.push(bytes.subarray(0, cut));
    tap.push(bytes.subarray(cut));
    assert.equal(tap.finish().responseModel, '模型');
  });
});

describe('Gemini bridge stream errors', () => {
  it('treats truncated tool-call arguments as an error, not empty args', () => {
    const translator = createOpenAISseToGeminiSseTranslator();
    const out = translator.push(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write","arguments":"{\\"Path\\":"}}]},"finish_reason":"tool_calls"}]}\n\n'
    ) + translator.finish();
    assert.ok(out.includes('"error"'), out);
    assert.ok(!out.includes('"functionCall"'), out);
  });

  it('treats a stream that ends with neither finish_reason nor [DONE] as an error', () => {
    const translator = createOpenAISseToGeminiSseTranslator();
    const out = translator.push('data: {"choices":[{"delta":{"content":"par"}}]}\n\n') + translator.finish();
    assert.ok(out.includes('"error"'), out);
    assert.ok(!out.includes('finishReason'), out);
  });

  it('still completes a normal stream with STOP', () => {
    const translator = createOpenAISseToGeminiSseTranslator();
    const out = translator.push('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      + translator.finish();
    assert.ok(out.includes('"finishReason":"STOP"'), out);
    assert.ok(!out.includes('"error"'), out);
  });

  it('rejects a non-streaming upstream error body', () => {
    assert.throws(() => openAIChatToGeminiResponse({ error: { message: 'boom' } }), /boom/);
  });
});

describe('Session secrets stay out of docker argv', () => {
  it('passes the session token and prompt by name only, with values in the docker process env', () => {
    const prompt = 'line one\nline two with "quotes"';
    const args = buildDockerRunArgs({
      image: 'ai-sandbox-codex:latest',
      workspace: '/tmp/work',
      model: 'm',
      allowedList: ['m'],
      proxyUrl: 'http://172.18.0.1:4141',
      sessionToken: 'sbx_secret_token',
      prompt,
    });
    const joined = args.join(' ');
    assert.ok(!joined.includes('sbx_secret_token'));
    assert.ok(!joined.includes('line one'));
    assert.ok(args.includes('LLM_SESSION_TOKEN'));
    assert.ok(args.includes('SANDBOX_PROMPT'));
    assert.deepEqual(buildDockerRunEnv({ sessionToken: 'sbx_secret_token', prompt }), {
      LLM_SESSION_TOKEN: 'sbx_secret_token',
      SANDBOX_PROMPT: prompt,
    });
  });
});

describe('LiteLLM long-context pricing tiers', () => {
  const map = parseLiteLLMModelInfo({
    data: [{
      model_name: 'long',
      model_info: {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 1e-7,
        input_cost_per_token_above_200k_tokens: 2e-6,
        output_cost_per_token_above_200k_tokens: 2e-5,
        cache_read_input_token_cost_above_200k_tokens: 2e-7,
      },
    }],
  });
  const pricing = map.get('long');

  it('bills a prompt above 200k tokens at the long-context rates', () => {
    const cost = calculateTokenCost(
      { inputTokens: 300_000, uncachedInputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, outputTokens: 1000 },
      pricing
    );
    assert.ok(Math.abs(cost.inputUsd - 0.2) < 1e-9);
    assert.ok(Math.abs(cost.cacheReadUsd - 0.04) < 1e-9);
    assert.ok(Math.abs(cost.cacheWriteUsd - 0) < 1e-9);
    assert.ok(Math.abs(cost.outputUsd - 0.02) < 1e-9);
  });

  it('keeps base rates at or below the threshold and for tiers it does not advertise', () => {
    const cost = calculateTokenCost(
      { inputTokens: 200_000, uncachedInputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1000 },
      pricing
    );
    assert.ok(Math.abs(cost.inputUsd - 0.2) < 1e-9);
    assert.ok(Math.abs(cost.outputUsd - 0.01) < 1e-9);
  });
});
