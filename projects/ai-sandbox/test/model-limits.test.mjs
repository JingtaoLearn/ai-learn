import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildDockerRunArgs } from '../src/docker.mjs';
import { resolveModelLimits } from '../src/pricing.mjs';
import { startLlmProxy } from '../src/proxy.mjs';

const PI_ADAPTER = new URL('../images/pi/adapter.sh', import.meta.url);
const cost = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };

// Run the models.json generator embedded in the Pi adapter, as the container would.
function generatePiModels(env) {
  const script = /node -e '\r?\n([\s\S]*?)\r?\n'\r?\n/.exec(fs.readFileSync(PI_ADAPTER, 'utf8'))[1];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sandbox-pi-'));
  try {
    fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
    execFileSync(process.execPath, ['-e', script], { env: { ...process.env, ...env, HOME: home } });
    const config = JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8'));
    return Object.fromEntries(Object.values(config.providers).flatMap((p) => p.models.map((m) => [m.id, m])));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('Pi receives advertised model limits and a fallback is surfaced only for missing ones', async (t) => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { model_name: 'small', model_info: { ...cost, max_input_tokens: 131_072, max_output_tokens: 8_192 } },
        { model_name: 'ctx-only', model_info: { ...cost, max_input_tokens: 32_768 } },
      ],
    }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());

  const proxy = await startLlmProxy({
    litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
    litellmApiKey: 'fake',
    allowedModels: ['small', 'ctx-only', 'missing'],
  });
  t.after(() => proxy.close());

  const limits = resolveModelLimits(proxy.pricingMap, ['small', 'small', 'ctx-only', 'missing']);
  assert.deepEqual(limits, {
    small: { contextWindow: 131_072, maxTokens: 8_192, fallback: [] },
    'ctx-only': { contextWindow: 32_768, maxTokens: 32_768, fallback: ['maxTokens'] },
    missing: { contextWindow: 1_000_000, maxTokens: 65_536, fallback: ['contextWindow', 'maxTokens'] },
  });

  const args = buildDockerRunArgs({
    image: 'ai-sandbox-pi:test',
    workspace: '/tmp/ws',
    model: 'small',
    allowedList: ['small', 'ctx-only', 'missing'],
    modelLimits: limits,
    proxyUrl: 'http://127.0.0.1:4141',
    sessionToken: 'sbx_test',
    uid: 1000,
    gid: 1000,
  });
  const env = Object.fromEntries(
    args.filter((_, i) => args[i - 1] === '-e').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])
  );
  const models = generatePiModels(env);
  assert.deepEqual(
    Object.fromEntries(Object.entries(models).map(([id, m]) => [id, [m.contextWindow, m.maxTokens]])),
    { small: [131_072, 8_192], 'ctx-only': [32_768, 32_768], missing: [1_000_000, 65_536] }
  );
  assert.deepEqual(models.small.thinkingLevelMap, { xhigh: 'xhigh', max: 'max' });

  const chatModels = generatePiModels({
    ...env,
    SANDBOX_MODEL: 'demo-chat',
    SANDBOX_ALLOWED_MODELS: 'demo-chat,gpt-6.3-astra',
  });
  assert.equal(chatModels['demo-chat'].reasoning, false);
  assert.equal(chatModels['demo-chat'].thinkingLevelMap, undefined);
  assert.equal(chatModels['gpt-6.3-astra'].reasoning, true);
  assert.deepEqual(chatModels['gpt-6.3-astra'].thinkingLevelMap, { xhigh: 'xhigh', max: 'max' });
});

test('advertised limits are preserved even when LiteLLM omits per-token pricing or uses max_tokens', async (t) => {
  const upstream = http.createServer((req, res) => {
    assert.equal(req.url, '/model/info');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { model_name: 'unpriced-preview', model_info: { max_input_tokens: 512_000, max_tokens: 32_768 } },
      ],
    }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const proxy = await startLlmProxy({
    litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
    litellmApiKey: 'fake',
    allowedModels: ['unpriced-preview'],
  });
  t.after(() => proxy.close());
  const limits = resolveModelLimits(proxy.pricingMap, ['unpriced-preview']);
  assert.deepEqual(limits['unpriced-preview'], { contextWindow: 512_000, maxTokens: 32_768, fallback: [] });
});
