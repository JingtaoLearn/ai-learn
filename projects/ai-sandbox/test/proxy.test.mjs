import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startLlmProxy } from '../src/proxy.mjs';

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
  });
});
