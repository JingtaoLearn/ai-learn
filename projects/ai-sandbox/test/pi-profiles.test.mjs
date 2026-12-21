import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRunOptions } from '../src/index.mjs';

const experiment = {
  cli: 'pi', model: 'gpt-6.3-astra', harnessProfile: 'magic-astra-v1', reasoningEffort: 'max',
  prompt: 'Write a strategy', allowAll: true, network: 'llm-only',
  litellmBaseUrl: 'http://127.0.0.1:4141', litellmApiKey: 'fixture',
};

test('Pi experiment profiles cannot enable arbitrary code, change providers, or reuse a personal home', () => {
  for (const patch of [
    { cli: 'codex' }, { model: 'other' }, { harnessProfile: '/workspace/custom.js' },
    { harnessProfile: ['bare-v1'] }, { harnessProfile: '' }, { network: 'open' },
    { stateDir: '.' }, { extraArgs: ['-e', 'custom.ts'] }, { passthroughArgs: ['--approve'] },
    { allowedModels: '*' }, { allowedModels: ['other'] }, { allowAll: false, readOnly: true },
  ]) {
    assert.throws(() => normalizeRunOptions({ ...experiment, ...patch }), /profile/i, JSON.stringify(patch));
  }
  assert.equal(normalizeRunOptions(experiment).harnessProfile, 'magic-astra-v1');
  assert.equal(normalizeRunOptions({ ...experiment, model: 'other', harnessProfile: 'magic-memory-v1' }).model, 'other');
});
