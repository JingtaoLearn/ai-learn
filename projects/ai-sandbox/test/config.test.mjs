import assert from 'node:assert/strict';
import os from 'node:os';
import { describe, it } from 'node:test';
import {
  inferWireApi,
  normalizeRunOptions,
  resolveAllowedModels,
  resolveImageName,
} from '../src/config.mjs';
import { buildDockerRunArgs } from '../src/docker.mjs';
import { classifyModel } from '../src/models.mjs';

describe('Sandbox config & Docker hardening', () => {
  it('resolves model allowlist securely (defaults to primary model only)', () => {
    const single = resolveAllowedModels('gpt-6.1-sol');
    assert.equal(single.allowAllModels, false);
    assert.deepEqual(single.allowedList, ['gpt-6.1-sol']);

    const multi = resolveAllowedModels('gpt-6.1-sol', 'gemini-4-neon, mai-code-2-flash');
    assert.equal(multi.allowAllModels, false);
    assert.deepEqual(multi.allowedList, ['gpt-6.1-sol', 'gemini-4-neon', 'mai-code-2-flash']);

    const wildcard = resolveAllowedModels('gpt-6.1-sol', '*');
    assert.equal(wildcard.allowAllModels, true);
    assert.deepEqual(wildcard.allowedList, ['*']);

    // Antigravity strips provider prefix on wire paths
    const agyPrefixed = resolveAllowedModels('github-copilot/gemini-4-neon', [], 'antigravity');
    assert.ok(agyPrefixed.allowedModels.has('github-copilot/gemini-4-neon'));
    assert.ok(agyPrefixed.allowedModels.has('gemini-4-neon'));
  });

  it('accepts both timeoutSec and timeout alias in normalizeRunOptions', () => {
    const env = { S_LITELLM_API_URL: 'https://litellm.example.com', S_LITELLM_API_KEY: 'sk-test-placeholder' };
    const o1 = normalizeRunOptions({ cli: 'pi', model: 'gpt-6-luna', workspace: os.tmpdir(), timeoutSec: 300 }, env);
    const o2 = normalizeRunOptions({ cli: 'pi', model: 'gpt-6-luna', workspace: os.tmpdir(), timeout: 180 }, env);
    assert.equal(o1.timeoutMs, 300_000);
    assert.equal(o2.timeoutMs, 180_000);
  });

  it('infers wire API per CLI and model naming convention', () => {
    assert.equal(inferWireApi('claude', 'gpt-6.1-sol'), 'messages');
    assert.equal(inferWireApi('antigravity', 'gemini-4-neon'), 'gemini');
    assert.equal(inferWireApi('codex', 'gpt-6.1-sol'), 'responses');
    assert.equal(inferWireApi('copilot', 'gpt-6.1-sol-chat'), 'completions');
    assert.equal(inferWireApi('copilot', 'gemini-4-neon'), 'completions');
    assert.equal(inferWireApi('pi', 'mai-code-2-flash'), 'responses');
    assert.equal(inferWireApi('pi', 'mai-code-2-flash-chat'), 'completions');
  });

  it('keeps an approved Messages client independent of LiteLLM and incompatible harnesses', () => {
    const input = { model: 'claude-test', workspace: os.tmpdir(), messagesClient: async () => {} };
    for (const cli of ['claude', 'pi', 'copilot']) {
      const opts = normalizeRunOptions({ ...input, cli }, { LITELLM_API_KEY: 'unrelated' });
      assert.equal(opts.wireApi, 'messages');
      assert.equal(opts.litellm, null);
    }
    for (const cli of ['codex', 'grok', 'antigravity']) {
      assert.throws(() => normalizeRunOptions({ ...input, cli }, {}), /native Messages/);
    }
    assert.throws(() => normalizeRunOptions({ ...input, cli: 'claude', allowedModels: ['*'] }, {}), /native Messages/);
  });

  it('takes advertised limits only from a native Messages client', () => {
    const input = { cli: 'copilot', model: 'claude-test', workspace: os.tmpdir(), messagesClient: async () => {} };
    const limits = { maxInputTokens: 1_000_000, maxOutputTokens: 128_000 };
    assert.deepEqual(normalizeRunOptions({ ...input, messagesLimits: limits }, {}).messagesLimits, limits);
    assert.equal(normalizeRunOptions(input, {}).messagesLimits, null);
    for (const bad of [{}, { maxInputTokens: 0 }, { maxInputTokens: 1.5 }, { contextWindow: 1_000_000 }, null]) {
      assert.throws(() => normalizeRunOptions({ ...input, messagesLimits: bad }, {}), /messagesLimits/);
    }
    const litellm = { cli: 'copilot', model: 'gpt-test', workspace: os.tmpdir(), litellmApiKey: 'k', messagesLimits: limits };
    assert.throws(() => normalizeRunOptions(litellm, {}), /messagesLimits/);
  });

  it('resolves separate per-CLI images consistently', () => {
    assert.equal(resolveImageName('claude', {}, {}), 'ai-sandbox-claude:latest');
    assert.equal(resolveImageName('codex', { imagePrefix: 'registry.jingtao.fun' }, {}), 'registry.jingtao.fun/ai-sandbox-codex:latest');
    assert.equal(resolveImageName('copilot', { imageTag: 'v1' }, {}), 'ai-sandbox-copilot:v1');
    assert.equal(resolveImageName('pi', {}, { AI_SANDBOX_IMAGE_PREFIX: 'registry.jingtao.fun/' }), 'registry.jingtao.fun/ai-sandbox-pi:latest');
  });

  it('rejects conflicting allowAll + readOnly flags', () => {
    assert.throws(
      () =>
        normalizeRunOptions(
          {
            cli: 'codex',
            model: 'gpt-6.1-sol',
            allowAll: true,
            readOnly: true,
            workspace: os.tmpdir(),
          },
          {
            S_LITELLM_API_URL: 'https://litellm.example.com',
            S_LITELLM_API_KEY: 'sk-test-placeholder',
          }
        ),
      /cannot be enabled together/
    );
  });

  it('builds hardened docker run args with zero real upstream secrets', () => {
    const args = buildDockerRunArgs({
      image: 'ai-sandbox-codex:latest',
      containerName: 'ai-sandbox-codex-test',
      workspace: '/tmp/work',
      allowAll: true,
      model: 'gpt-6.1-sol',
      allowedList: ['gpt-6.1-sol'],
      proxyUrl: 'http://172.18.0.1:45678',
      sessionToken: 'sbx_ephemeral_token',
    });

    const joined = args.join(' ');
    assert.ok(joined.includes('--cap-drop=ALL'));
    assert.ok(joined.includes('no-new-privileges:true'));
    assert.ok(joined.includes('--rm'));
    assert.ok(joined.includes('--init'));
    assert.ok(joined.includes('SANDBOX_ALLOW_ALL=true'));
    // The token is passed by name; its value never enters argv.
    assert.ok(args.includes('LLM_SESSION_TOKEN'));
    assert.ok(!joined.includes('sbx_ephemeral_token'));
    assert.ok(!joined.includes('LITELLM_API_KEY'));
    assert.ok(!joined.includes('S_LITELLM_API_KEY'));
  });

  it('caps memory without swap and makes a sandbox the first OOM victim', () => {
    const env = { S_LITELLM_API_URL: 'https://litellm.example.com', S_LITELLM_API_KEY: 'sk-test-placeholder' };
    const base = { cli: 'pi', model: 'gpt-6-luna', workspace: os.tmpdir() };
    const flag = (args, name) => args[args.indexOf(name) + 1];
    const opts = normalizeRunOptions({ ...base, memory: '4g' }, env);
    const args = buildDockerRunArgs({ ...opts, proxyUrl: 'http://127.0.0.1:4141' });
    assert.deepEqual([flag(args, '--memory'), flag(args, '--memory-swap'), flag(args, '--oom-score-adj')], ['4g', '4g', '500']);
    const plain = buildDockerRunArgs({ image: 'i', workspace: '/tmp/w', model: 'm', proxyUrl: 'http://127.0.0.1:4141' });
    assert.deepEqual([flag(plain, '--memory'), flag(plain, '--memory-swap')], ['2g', '2g']);
    for (const oomScoreAdj of [0, -500, 1001, 1.5]) {
      assert.throws(() => normalizeRunOptions({ ...base, oomScoreAdj }, env), /oomScoreAdj/);
    }
  });

  it('classifies grok-4.7 and grok-4.7-chat as grok-compatible', () => {
    assert.ok(classifyModel('grok-4.7').clis.includes('grok'));
    assert.ok(classifyModel('grok-4.7-chat').clis.includes('grok'));
    assert.ok(!classifyModel('grok-4.7').clis.includes('antigravity'));
  });
});
