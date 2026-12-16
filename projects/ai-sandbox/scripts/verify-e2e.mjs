#!/usr/bin/env node
/**
 * Live end-to-end verification script for ai-sandbox.
 * Exercises real Docker containers, host credential proxy, model allowlist,
 * read-only mode, llm-only (--network none + Unix socket relay), and real LLM inference.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { SUPPORTED_CLIS, resolveLiteLLMConfig, runSandbox } from '../src/index.mjs';

const args = new Set(process.argv.slice(2));
const runAllClis = args.has('--all-clis');
const model = process.env.AI_SANDBOX_VERIFY_MODEL || 'gpt-6.1-sol';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sandbox-e2e-'));
const { apiKey } = resolveLiteLLMConfig();
const realKeyHash = crypto.createHash('sha256').update(apiKey).digest('hex');

try {
  // 1. Live security boundary checks inside a container
  console.log('==> [1/3] Container secret isolation, model allowlist, and admin path blocking');
  const secWs = path.join(tmpBase, 'sec');
  fs.mkdirSync(secWs, { recursive: true });

  const secScript = [
    'set -euo pipefail',
    'echo "UID=$(id -u)"',
    'echo "HAS_S_KEY=${S_LITELLM_API_KEY:+YES}"',
    'echo "HAS_L_KEY=${LITELLM_API_KEY:+YES}"',
    'echo "TOKEN_PREFIX=$(printf %s "$LLM_SESSION_TOKEN" | cut -c1-4)"',
    'TOKEN_HASH=$(printf %s "$LLM_SESSION_TOKEN" | sha256sum | awk \'{print $1}\')',
    `echo "TOKEN_MATCHES_REAL=$([ "$TOKEN_HASH" = "${realKeyHash}" ] && echo YES || echo NO)"`,
    'MODELS=$(curl -fsS -H "Authorization: Bearer $LLM_SESSION_TOKEN" "$LLM_PROXY_URL/v1/models" | jq -r \'.data | map(.id) | join(",")\')',
    'echo "VISIBLE_MODELS=$MODELS"',
    'BAD_MODEL_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $LLM_SESSION_TOKEN" -H "Content-Type: application/json" -d \'{"model":"disallowed-model-xyz","input":"hi"}\' "$LLM_PROXY_URL/v1/responses")',
    'echo "BAD_MODEL_CODE=$BAD_MODEL_CODE"',
    'ADMIN_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $LLM_SESSION_TOKEN" -H "Content-Type: application/json" -d \'{}\' "$LLM_PROXY_URL/key/info")',
    'echo "ADMIN_CODE=$ADMIN_CODE"',
    'INVALID_TOK="invalid"',
    'BAD_AUTH_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $INVALID_TOK" "$LLM_PROXY_URL/v1/models")',
    'echo "BAD_AUTH_CODE=$BAD_AUTH_CODE"',
  ].join('\n');

  const r1 = await runSandbox({
    cli: 'codex',
    model,
    allowedModels: [model],
    workspace: secWs,
    interactive: false,
    captureOutput: true,
    passthroughArgs: ['--shell', '-c', secScript],
  });
  assert.equal(r1.exitCode, 0, r1.stderr);
  assert.ok(r1.stdout.includes('HAS_S_KEY=\n'));
  assert.ok(r1.stdout.includes('HAS_L_KEY=\n'));
  assert.ok(r1.stdout.includes('TOKEN_PREFIX=sbx_'));
  assert.ok(r1.stdout.includes('TOKEN_MATCHES_REAL=NO'));
  assert.ok(r1.stdout.includes(`VISIBLE_MODELS=${model}\n`));
  assert.ok(r1.stdout.includes('BAD_MODEL_CODE=403'));
  assert.ok(r1.stdout.includes('ADMIN_CODE=403'));
  assert.ok(r1.stdout.includes('BAD_AUTH_CODE=401'));
  console.log('    PASS');

  // 2. Live --network llm-only (--network none + Unix socket relay) + --read-only
  console.log('==> [2/3] Network isolation (llm-only via Unix socket) + read-only workspace');
  const isoScript = [
    'set -u',
    'touch /workspace/should-fail 2>/dev/null && echo "WS_WRITE=ALLOWED" || echo "WS_WRITE=BLOCKED"',
    'curl -fsS --max-time 3 https://example.com >/dev/null 2>&1 && echo "INTERNET=OPEN" || echo "INTERNET=BLOCKED"',
    'MODELS_CODE=$(curl -s --max-time 5 -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $LLM_SESSION_TOKEN" "$LLM_PROXY_URL/v1/models")',
    'echo "PROXY_IN_LLMONLY=$MODELS_CODE"',
  ].join('\n');

  const r2 = await runSandbox({
    cli: 'pi',
    model,
    readOnly: true,
    network: 'llm-only',
    workspace: secWs,
    interactive: false,
    captureOutput: true,
    passthroughArgs: ['--shell', '-c', isoScript],
  });
  assert.equal(r2.exitCode, 0, r2.stderr);
  assert.ok(r2.stdout.includes('WS_WRITE=BLOCKED'), r2.stdout);
  assert.ok(r2.stdout.includes('INTERNET=BLOCKED'), r2.stdout);
  assert.ok(r2.stdout.includes('PROXY_IN_LLMONLY=200'), r2.stdout);

  const r2Llm = await runSandbox({
    cli: 'pi',
    model,
    allowAll: true,
    network: 'llm-only',
    workspace: secWs,
    prompt: 'Create a file named offline_ok.txt with exact content OFFLINE_OK, then reply DONE.',
    interactive: false,
    captureOutput: true,
    timeoutSec: 90,
  });
  assert.equal(r2Llm.exitCode, 0, r2Llm.stderr);
  assert.equal(fs.readFileSync(path.join(secWs, 'offline_ok.txt'), 'utf8').trim(), 'OFFLINE_OK');
  console.log('    PASS (real LLM tool-use succeeded under --network none + Unix socket relay)');

  // 3. Optional full 4-CLI live inference matrix
  if (runAllClis) {
    console.log(`==> [3/3] Full 4-CLI live inference matrix (model: ${model})`);
    for (const cli of SUPPORTED_CLIS) {
      const cliWs = path.join(tmpBase, cli);
      fs.mkdirSync(cliWs, { recursive: true });
      const res = await runSandbox({
        cli,
        model,
        allowAll: true,
        workspace: cliWs,
        prompt: `Create a file named ok.txt with exact content ${cli}_OK, then reply DONE.`,
        interactive: false,
        captureOutput: true,
        timeoutSec: 90,
      });
      assert.equal(res.exitCode, 0, `${cli} failed: ${res.stderr}`);
      assert.equal(fs.readFileSync(path.join(cliWs, 'ok.txt'), 'utf8').trim(), `${cli}_OK`);
      console.log(`    PASS ${cli} (${res.durationMs}ms, requests=${res.proxy.allowedRequests})`);
    }
  } else {
    console.log('==> [3/3] Skipping full 4-CLI matrix (pass --all-clis to run)');
  }

  console.log('\nALL LIVE E2E VERIFICATIONS PASSED.');
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}
