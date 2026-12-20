import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { after, before, describe, it, test } from 'node:test';
import { startLlmProxy } from '../src/proxy.mjs';

test('a native Messages run pins the model and interaction, streams tools and leaves unpriced usage unknown', async t => {
  const calls = [];
  const model = 'claude-demo';
  const release = Promise.withResolvers();
  const messagesClient = async request => {
    calls.push(request);
    const usage = { input_tokens: 12, output_tokens: 0 };
    const events = [
      { type: 'message_start', message: { model, usage } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Write' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    return {
      statusCode: 200, headers: { 'content-type': 'text/event-stream' },
      body: Readable.from((async function* () {
        for (const event of events) {
          if (event.type === 'message_delta') await release.promise;
          yield Buffer.from(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      })()),
    };
  };
  const start = () => startLlmProxy({ messagesClient, allowedModels: [model], cli: 'claude' });
  const first = await start();
  const second = await start();
  t.after(() => Promise.all([first.close(), second.close()]));
  const post = (proxy, path, id = model) => fetch(proxy.listenUrl + path, {
    method: 'POST', signal: AbortSignal.timeout(5000), headers: {
      'x-api-key': proxy.sessionToken, 'anthropic-beta': 'tools-test', 'x-interactionid': 'untrusted',
      'x-sessionid': 'untrusted', 'x-litellm-tags': 'untrusted', cookie: 'untrusted',
    },
    body: JSON.stringify({ model: id, stream: true, messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.equal((await post(first, '/v1/messages', 'another-model')).status, 403);
  assert.equal((await post(first, '/v1/responses')).status, 403);
  assert.equal((await post(first, '/v1/chat/completions')).status, 403);
  for (const proxy of [first, first, second]) {
    const response = await post(proxy, '/v1/messages?beta=true');
    assert.equal(response.status, 200);
    let text = '';
    let sawTool = false;
    try {
      for await (const chunk of response.body) {
        text += Buffer.from(chunk).toString('utf8');
        for (const event of text.split('\n\n').slice(0, -1)) {
          const data = event.split('\n').find(line => line.startsWith('data:'));
          if (data && JSON.parse(data.slice(5)).content_block?.name === 'Write') {
            sawTool = true;
            release.resolve();
          }
        }
      }
    } finally {
      release.resolve();
    }
    assert.ok(sawTool);
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].runId, first.getMetrics().runId);
  assert.equal(calls[0].runId, calls[1].runId);
  assert.notEqual(calls[0].runId, calls[2].runId);
  assert.equal(calls[0].beta, 'tools-test');
  assert.equal(calls[0].model, model);
  assert.ok(!JSON.stringify(calls).includes('untrusted'));
  assert.equal(first.getMetrics().usage.outputTokens, 6);
  assert.equal(first.getMetrics().cost.source, 'unavailable');
  assert.equal(first.getMetrics().cost.unmeteredRequests, 2);
});

const FAKE_UPSTREAM_KEY = 'sk-real-upstream-secret-never-leak-9999';

function createFakeLiteLLM() {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });

    if (req.method === 'GET' && req.url === '/model/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              model_name: 'gpt-6.1-sol',
              model_info: {
                input_cost_per_token: 2e-6,
                output_cost_per_token: 1e-5,
                cache_read_input_token_cost: 1e-7,
                cache_creation_input_token_cost: 2.5e-6,
              },
            },
          ],
        })
      );
      return;
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-6.1-sol', object: 'model' },
            { id: 'gemini-4-neon', object: 'model' },
            { id: 'forbidden-expensive-model', object: 'model' },
          ],
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body);
      if (parsed.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-litellm-response-cost': '0.0012',
        });
        res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"world"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-litellm-response-cost': '0.0025',
      });
      res.end(JSON.stringify({ id: 'chat-1', model: parsed.model, ok: true }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/responses') {
      const parsed = JSON.parse(body);
      if (parsed.stream && parsed.input === 'slow-thinking-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders?.();
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp-slow',
                model: parsed.model,
                usage: { input_tokens: 100, output_tokens: 20 },
              },
            })}\n\n`
          );
          res.end();
        }, 120);
        return;
      }
      if (parsed.stream && parsed.input === 'trigger-translation-error') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            type: 'response.failed',
            response: {
              error: {
                code: 'messages_translation_error',
                message: 'messages_translation_error: An unexpected error occurred during streaming, retry your request.',
              },
            },
          })}\n\n`
        );
        res.end();
        return;
      }
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp-1',
              model: parsed.model,
              reasoning: { effort: parsed?.reasoning?.effort || 'medium' },
              usage: {
                input_tokens: 1000,
                input_tokens_details: { cached_tokens: 800, cache_write_tokens: 0 },
                output_tokens: 100,
                output_tokens_details: { reasoning_tokens: 60 },
                total_tokens: 1100,
              },
            },
          })}\n\n`
        );
        if (parsed.input === 'hold_open_after_completed') {
          // Simulate LiteLLM 1.114+ keeping SSE stream open briefly after response.completed
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 5000);
          req.on('close', () => clearTimeout(timer));
          return;
        }
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp-1', model: parsed.model, usage: { input_tokens: 10, output_tokens: 5 } }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/messages') {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg-1', model: parsed.model, type: 'message' }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return { server, received };
}

describe('Host-side credential-injecting LiteLLM proxy', () => {
  let upstream;
  let upstreamUrl;
  let proxy;

  before(async () => {
    upstream = createFakeLiteLLM();
    await new Promise((resolve) => upstream.server.listen(0, '127.0.0.1', resolve));
    const addr = upstream.server.address();
    upstreamUrl = `http://127.0.0.1:${addr.port}`;

    proxy = await startLlmProxy({
      litellmBaseUrl: upstreamUrl,
      litellmApiKey: FAKE_UPSTREAM_KEY,
      allowedModels: ['gpt-6.1-sol', 'gemini-4-neon'],
      allowAllModels: false,
      cli: 'codex',
      tags: ['tank-arena'],
      bindHost: '127.0.0.1',
    });
  });

  after(async () => {
    await proxy.close();
    await new Promise((resolve) => upstream.server.close(resolve));
  });

  it('rejects requests without valid session token with 401', async () => {
    const res = await fetch(`${proxy.listenUrl}/v1/models`);
    assert.equal(res.status, 401);

    const bad = await fetch(`${proxy.listenUrl}/v1/models`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(bad.status, 401);
  });

  it('blocks LiteLLM admin/spend/key endpoints with 403 even with valid session token', async () => {
    for (const blockedPath of ['/key/generate', '/key/info', '/spend/logs', '/user/info', '/v1/../../key/info']) {
      const res = await fetch(`${proxy.listenUrl}${blockedPath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${proxy.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(res.status, 403, `Expected 403 for ${blockedPath}`);
    }
  });

  it('filters GET /v1/models strictly to allowed models and injects real key upstream', async () => {
    upstream.received.length = 0;
    const res = await fetch(`${proxy.listenUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${proxy.sessionToken}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(
      data.data.map((m) => m.id),
      ['gpt-6.1-sol', 'gemini-4-neon']
    );

    assert.equal(upstream.received.length, 1);
    assert.equal(upstream.received[0].headers['authorization'], `Bearer ${FAKE_UPSTREAM_KEY}`);
    assert.ok(upstream.received[0].headers['x-litellm-tags'].includes('tank-arena'));
  });

  it('blocks disallowed model calls with 403 before touching upstream', async () => {
    upstream.received.length = 0;
    const res = await fetch(`${proxy.listenUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'forbidden-expensive-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 403);
    const err = await res.json();
    assert.equal(err.error.code, 'model_not_allowed');
    assert.equal(upstream.received.length, 0);
  });

  it('forwards allowed requests, supports x-api-key auth for Anthropic, and strips client x-litellm headers', async () => {
    upstream.received.length = 0;
    const res = await fetch(`${proxy.listenUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': proxy.sessionToken,
        'x-litellm-tags': 'spoofed-tag',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(upstream.received.length, 1);
    assert.equal(upstream.received[0].headers['authorization'], `Bearer ${FAKE_UPSTREAM_KEY}`);
    assert.equal(upstream.received[0].headers['x-api-key'], FAKE_UPSTREAM_KEY);
    assert.ok(!upstream.received[0].headers['x-litellm-tags'].includes('spoofed-tag'));
  });

  it('streams SSE chunks and accumulates cost metrics', async () => {
    const res = await fetch(`${proxy.listenUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.1-sol',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('hello '));
    assert.ok(text.includes('[DONE]'));

    const metrics = proxy.getMetrics();
    assert.ok(metrics.estimatedCostUsd >= 0.0012);
    assert.ok(metrics.blockedModelRequests >= 1);
    assert.ok(metrics.blockedPathRequests >= 1);
    assert.ok(metrics.blockedAuthRequests >= 2);
    // The refused model and path are kept for diagnosis; no credential is.
    assert.ok(metrics.blocked.some((b) => b.reason === 'model' && b.model === 'forbidden-expensive-model'));
    assert.ok(metrics.blocked.some((b) => b.reason === 'auth' && b.tokenPresent === true));
    assert.ok(metrics.blocked.some((b) => b.reason === 'path' && b.path === '/key/generate'));
    const blockedJson = JSON.stringify(metrics.blocked);
    assert.ok(!blockedJson.includes(FAKE_UPSTREAM_KEY));
    assert.ok(!blockedJson.includes(proxy.sessionToken));
    assert.ok(!blockedJson.includes('wrong-token'));
  });

  it('auto-injects stream_options.include_usage on streaming chat/completions and computes streaming SSE cost from /model/info', async () => {
    upstream.received.length = 0;
    const chatRes = await fetch(`${proxy.listenUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.1-sol',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(chatRes.status, 200);
    await chatRes.text();
    const sentBody = JSON.parse(upstream.received[0].body);
    assert.equal(sentBody.stream_options?.include_usage, true);

    // Streaming /v1/responses without x-litellm-response-cost header calculates cost from /model/info
    const respRes = await fetch(`${proxy.listenUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.1-sol',
        stream: true,
        reasoning: { effort: 'max' },
        input: 'hi',
      }),
    });
    assert.equal(respRes.status, 200);
    await respRes.text();

    const metrics = proxy.getMetrics();
    assert.equal(metrics.pricingLoadedModels, 1);
    assert.ok(metrics.usage.inputTokens >= 1000);
    assert.ok(metrics.usage.cacheReadTokens >= 800);
    assert.ok(metrics.usage.outputTokens >= 100);
    assert.ok(metrics.usage.reasoningTokens >= 60);
    assert.ok(metrics.effortsObserved.includes('max'));
    // 200 uncached * 2e-6 (0.0004) + 800 cached * 1e-7 (0.00008) + 100 out * 1e-5 (0.001) = 0.00148
    const lastTrace = metrics.requests[metrics.requests.length - 1];
    assert.equal(lastTrace.costSource, 'litellm_model_info');
    assert.ok(Math.abs(lastTrace.costUsd - 0.00148) < 1e-9);
  });

  it('auto-injects allowed_openai_params and clamps Gemini 4 effort on /v1/chat/completions', async () => {
    upstream.received.length = 0;
    const res = await fetch(`${proxy.listenUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        reasoning_effort: 'max',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    const sent = JSON.parse(upstream.received[0].body);
    assert.equal(sent.reasoning_effort, 'xhigh');
    assert.deepEqual(sent.allowed_openai_params, ['reasoning_effort']);
  });

  it('sends Claude Code Gemini 4 effort on /v1/messages as a clamped reasoning_effort without thinking', async () => {
    const send = async (body) => {
      upstream.received.length = 0;
      const res = await fetch(`${proxy.listenUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': proxy.sessionToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], ...body }),
      });
      assert.equal(res.status, 200);
      await res.text();
      return JSON.parse(upstream.received[0].body);
    };

    const sent = await send({
      model: 'gemini-4-neon',
      thinking: { type: 'adaptive', display: 'omitted' },
      output_config: { effort: 'max', format: { type: 'json_schema' } },
    });
    assert.equal(sent.reasoning_effort, 'xhigh');
    assert.deepEqual(sent.allowed_openai_params, ['reasoning_effort']);
    assert.equal(sent.thinking, undefined);
    assert.deepEqual(sent.output_config, { format: { type: 'json_schema' } });

    const low = await send({ model: 'gemini-4-neon', output_config: { effort: 'low' } });
    assert.equal(low.reasoning_effort, 'low');
    assert.equal(low.output_config, undefined);

    // Other models and requests without an effort pass through unchanged.
    const other = await send({ model: 'gpt-6.1-sol', thinking: { type: 'adaptive' }, output_config: { effort: 'max' } });
    assert.deepEqual(other.output_config, { effort: 'max' });
    assert.deepEqual(other.thinking, { type: 'adaptive' });
    const plain = await send({ model: 'gemini-4-neon', thinking: { type: 'adaptive' } });
    assert.deepEqual(plain.thinking, { type: 'adaptive' });
    assert.equal(plain.reasoning_effort, undefined);
  });

  it('records streaming SSE tokens and cost even when client disconnects right after response.completed', async () => {
    const beforeCount = proxy.getMetrics().requests.length;
    const beforeErrors = proxy.getMetrics().upstreamErrors;

    await new Promise((resolve, reject) => {
      const u = new URL(`${proxy.listenUrl}/v1/responses`);
      const payload = JSON.stringify({
        model: 'gpt-6.1-sol',
        stream: true,
        reasoning: { effort: 'low' },
        input: 'hold_open_after_completed',
      });
      const req = http.request(
        u,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${proxy.sessionToken}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            if (buf.includes('response.completed')) {
              // Immediately drop TCP socket like Codex CLI without waiting for upstream EOF
              req.destroy();
              setTimeout(resolve, 60);
            }
          });
        }
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end(payload);
    });

    const m = proxy.getMetrics();
    assert.equal(m.requests.length, beforeCount + 1);
    assert.equal(m.upstreamErrors, beforeErrors);
    const trace = m.requests[m.requests.length - 1];
    assert.equal(trace.usage.inputTokens, 1000);
    assert.equal(trace.usage.cacheReadTokens, 800);
    assert.equal(trace.usage.outputTokens, 100);
    assert.equal(trace.costSource, 'litellm_model_info');
    assert.ok(Math.abs(trace.costUsd - 0.00148) < 1e-9);
  });

  it('normalizes LiteLLM mid-stream messages_translation_error SSE frames so CLI auto-retry triggers', async () => {
    const res = await fetch(`${proxy.listenUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.1-sol',
        stream: true,
        input: 'trigger-translation-error',
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('upstream_stream_read_error (server_error): messages_translation_error'));
  });

  it('emits RFC-compliant SSE : keepalive comments while upstream is silently thinking without breaking telemetry', async () => {
    const keepProxy = await startLlmProxy({
      litellmBaseUrl: upstreamUrl,
      litellmApiKey: FAKE_UPSTREAM_KEY,
      allowedModels: ['gpt-6.1-sol'],
      cli: 'pi',
      sseKeepaliveMs: 30,
    });
    try {
      const res = await fetch(`${keepProxy.listenUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${keepProxy.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-6.1-sol',
          stream: true,
          input: 'slow-thinking-stream',
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes(': keepalive\n\n'), 'expected SSE keepalive comment during silent pause');
      assert.ok(body.includes('"type":"response.completed"'), 'expected real SSE event intact');
      const m = keepProxy.getMetrics();
      assert.equal(m.usage.inputTokens, 100);
      assert.equal(m.usage.outputTokens, 20);
    } finally {
      await keepProxy.close();
    }
  });
});
