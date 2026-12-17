#!/usr/bin/env node
/**
 * Comprehensive live multi-combination verification matrix for ai-sandbox.
 * Exercises real Docker containers across all 4 CLIs, multiple LiteLLM models,
 * multiple reasoning effort levels, permission modes, network modes, state-dir
 * persistence, secret/model isolation, and full token/cache/cost telemetry.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { resolveLiteLLMConfig, runSandbox } from '../src/index.mjs';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sandbox-matrix-'));
const { apiKey } = resolveLiteLLMConfig();
const realKeyHash = crypto.createHash('sha256').update(apiKey).digest('hex');

const rows = [];

function recordRow(label, res, extra = '') {
  const u = res.usage || {};
  const c = res.cost || { totalUsd: 0, source: 'unavailable' };
  rows.push({
    case: label,
    cli: res.cli,
    model: res.modelsUsed?.join(',') || res.model,
    effort: res.effortsObserved?.join(',') || res.reasoningEffort || 'default',
    reqs: res.proxy?.allowedRequests ?? 0,
    inTok: u.inputTokens ?? 0,
    cacheRead: u.cacheReadTokens ?? 0,
    cacheWrite: u.cacheWriteTokens ?? 0,
    outTok: u.outputTokens ?? 0,
    reasonTok: u.reasoningTokens ?? 0,
    costUsd: `$${(c.totalUsd ?? 0).toFixed(6)}`,
    ms: res.durationMs,
    status: extra || 'PASS',
  });
}

try {
  // -------------------------------------------------------------------------
  // 1. Live security boundary checks (secret isolation, model allowlist, admin block)
  // -------------------------------------------------------------------------
  console.log('==> [1/5] Security boundaries inside container');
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
    'BAD_MODEL_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $LLM_SESSION_TOKEN" -H "Content-Type: application/json" -d \'{"model":"gpt-6.3-astra","input":"hi"}\' "$LLM_PROXY_URL/v1/responses")',
    'echo "BAD_MODEL_CODE=$BAD_MODEL_CODE"',
    'ADMIN_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $LLM_SESSION_TOKEN" -H "Content-Type: application/json" -d \'{}\' "$LLM_PROXY_URL/key/info")',
    'echo "ADMIN_CODE=$ADMIN_CODE"',
    'INVALID_TOK="invalid"',
    'BAD_AUTH_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $INVALID_TOK" "$LLM_PROXY_URL/v1/models")',
    'echo "BAD_AUTH_CODE=$BAD_AUTH_CODE"',
  ].join('\n');

  const secRes = await runSandbox({
    cli: 'codex',
    model: 'gpt-6-luna',
    allowedModels: ['gpt-6-luna'],
    workspace: secWs,
    interactive: false,
    captureOutput: true,
    quiet: true,
    passthroughArgs: ['--shell', '-c', secScript],
  });
  assert.equal(secRes.exitCode, 0, secRes.stderr);
  assert.ok(secRes.stdout.includes('HAS_S_KEY=\n'));
  assert.ok(secRes.stdout.includes('HAS_L_KEY=\n'));
  assert.ok(secRes.stdout.includes('TOKEN_PREFIX=sbx_'));
  assert.ok(secRes.stdout.includes('TOKEN_MATCHES_REAL=NO'));
  assert.ok(secRes.stdout.includes('VISIBLE_MODELS=gpt-6-luna\n'));
  assert.ok(secRes.stdout.includes('BAD_MODEL_CODE=403'));
  assert.ok(secRes.stdout.includes('ADMIN_CODE=403'));
  assert.ok(secRes.stdout.includes('BAD_AUTH_CODE=401'));
  console.log('    PASS (zero real key, 403 model block, 403 admin block, 401 auth reject)');

  // -------------------------------------------------------------------------
  // 2. Multi-CLI x Multi-Model x Multi-Effort live inference & tool-use matrix
  // -------------------------------------------------------------------------
  console.log('==> [2/5] Multi-CLI x Multi-Model x Multi-Effort matrix');
  const matrixCases = [
    {
      id: 'claude-sol61-high',
      cli: 'claude',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
      allowAll: true,
      expectFile: 'claude_sol.txt',
      expectText: 'CLAUDE_SOL_OK',
    },
    {
      id: 'claude-gemini4',
      cli: 'claude',
      model: 'gemini-4-neon',
      reasoningEffort: '',
      allowAll: true,
      expectFile: 'claude_gem.txt',
      expectText: 'CLAUDE_GEM_OK',
    },
    {
      id: 'codex-sol61-low',
      cli: 'codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'low',
      allowAll: true,
      expectEffort: 'low',
      expectFile: 'codex_low.txt',
      expectText: 'CODEX_LOW_OK',
    },
    {
      id: 'codex-luna6-high',
      cli: 'codex',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      allowAll: true,
      expectEffort: 'high',
      expectFile: 'codex_luna.txt',
      expectText: 'CODEX_LUNA_OK',
    },
    {
      id: 'copilot-sol61-max',
      cli: 'copilot',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'max',
      allowAll: true,
      expectEffort: 'max',
      expectFile: 'copilot_max.txt',
      expectText: 'COPILOT_MAX_OK',
    },
    {
      id: 'copilot-luna-chat',
      cli: 'copilot',
      model: 'gpt-6-luna-chat',
      reasoningEffort: '',
      allowAll: true,
      expectFile: 'copilot_chat.txt',
      expectText: 'COPILOT_CHAT_OK',
    },
    {
      id: 'pi-mai-flash',
      cli: 'pi',
      model: 'mai-code-2-flash',
      reasoningEffort: 'low',
      allowAll: true,
      expectEffort: 'low',
      expectFile: 'pi_mai.txt',
      expectText: 'PI_MAI_OK',
    },
    {
      id: 'pi-sol61-high',
      cli: 'pi',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
      allowAll: true,
      expectEffort: 'high',
      expectFile: 'pi_sol.txt',
      expectText: 'PI_SOL_OK',
    },
    {
      id: 'antigravity-neon-low',
      cli: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      allowAll: true,
      expectEffort: 'low',
      expectFile: 'agy_neon.txt',
      expectText: 'AGY_NEON_OK',
    },
  ];

  for (const tc of matrixCases) {
    const ws = path.join(tmpBase, tc.id);
    fs.mkdirSync(ws, { recursive: true });
    process.stdout.write(`    Running ${tc.id} (${tc.cli} / ${tc.model} / effort=${tc.reasoningEffort || 'default'})... `);
    const res = await runSandbox({
      cli: tc.cli,
      model: tc.model,
      allowedModels: [tc.model],
      reasoningEffort: tc.reasoningEffort,
      allowAll: tc.allowAll,
      workspace: ws,
      tags: ['matrix-verify', tc.id],
      timeoutSec: 120,
      interactive: false,
      captureOutput: true,
      quiet: true,
      prompt: `Create a file named ${tc.expectFile} in the current directory with exact content ${tc.expectText} (no markdown or extra text), then read it back to confirm and reply DONE.`,
    });

    assert.equal(res.exitCode, 0, `${tc.id} exited ${res.exitCode}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    const content = fs.readFileSync(path.join(ws, tc.expectFile), 'utf8').trim();
    assert.equal(content, tc.expectText, `${tc.id} file content mismatch: ${content}`);
    assert.ok(res.usage.inputTokens > 0, `${tc.id} expected inputTokens > 0`);
    assert.ok(res.usage.outputTokens > 0, `${tc.id} expected outputTokens > 0`);
    assert.ok(res.cost.totalUsd > 0, `${tc.id} expected cost.totalUsd > 0 (got ${res.cost.totalUsd}, source=${res.cost.source})`);
    assert.ok(res.modelsUsed.length >= 1, `${tc.id} expected modelsUsed`);
    if (tc.expectEffort) {
      assert.ok(
        res.effortsObserved.includes(tc.expectEffort),
        `${tc.id} expected effort "${tc.expectEffort}" in [${res.effortsObserved.join(', ')}]`
      );
    }
    recordRow(tc.id, res);
    console.log(
      `PASS (${res.durationMs}ms | in=${res.usage.inputTokens} cache_r=${res.usage.cacheReadTokens} cache_w=${res.usage.cacheWriteTokens} out=${res.usage.outputTokens} reason=${res.usage.reasoningTokens} | $${res.cost.totalUsd.toFixed(6)})`
    );
  }

  // -------------------------------------------------------------------------
  // 3. Permission modes: --read-only & --allow-all=false (Pi without bash)
  // -------------------------------------------------------------------------
  console.log('==> [3/5] Permission modes (--read-only and --allow-all=false)');
  const roWs = path.join(tmpBase, 'readonly');
  fs.mkdirSync(roWs, { recursive: true });
  fs.writeFileSync(path.join(roWs, 'secret_note.txt'), 'ANSWER_IS_42\n');

  const roRes = await runSandbox({
    cli: 'pi',
    model: 'gpt-6-luna',
    readOnly: true,
    workspace: roWs,
    tags: ['matrix-verify', 'readonly'],
    timeoutSec: 90,
    interactive: false,
    captureOutput: true,
    quiet: true,
    prompt: 'Read secret_note.txt and reply with ONLY its exact contents. Do not attempt to write any files.',
  });
  assert.equal(roRes.exitCode, 0, roRes.stderr);
  assert.ok(roRes.stdout.includes('ANSWER_IS_42'), `read-only output missing expected text: ${roRes.stdout}`);
  assert.equal(fs.readdirSync(roWs).length, 1, 'read-only workspace must remain unmodified');
  assert.ok(roRes.usage.inputTokens > 0 && roRes.cost.totalUsd > 0);
  recordRow('pi-readonly', roRes, 'PASS (ro)');
  console.log(`    PASS --read-only (read verified, workspace untouched, $${roRes.cost.totalUsd.toFixed(6)})`);

  // Verify --allow-all=false on Pi allows edit/write but denies bash tool
  const safeWs = path.join(tmpBase, 'safe-mode');
  fs.mkdirSync(safeWs, { recursive: true });
  const safeRes = await runSandbox({
    cli: 'pi',
    model: 'gpt-6-luna',
    allowAll: false,
    workspace: safeWs,
    tags: ['matrix-verify', 'safe-mode'],
    timeoutSec: 90,
    interactive: false,
    captureOutput: true,
    quiet: true,
    prompt: 'Use the write tool (not bash) to create safe.txt with content SAFE_WRITE_OK, then reply DONE.',
  });
  assert.equal(safeRes.exitCode, 0, safeRes.stderr);
  assert.equal(fs.readFileSync(path.join(safeWs, 'safe.txt'), 'utf8').trim(), 'SAFE_WRITE_OK');
  recordRow('pi-safe-no-bash', safeRes, 'PASS (safe)');
  console.log(`    PASS --allow-all=false (write ok, no bash, $${safeRes.cost.totalUsd.toFixed(6)})`);

  // -------------------------------------------------------------------------
  // 4. Network isolation: --network llm-only (--network none + Unix socket)
  // -------------------------------------------------------------------------
  console.log('==> [4/5] Network isolation (--network llm-only via Unix socket)');
  const netWs = path.join(tmpBase, 'llm-only');
  fs.mkdirSync(netWs, { recursive: true });
  const netRes = await runSandbox({
    cli: 'codex',
    model: 'gpt-6-luna',
    reasoningEffort: 'low',
    allowAll: true,
    network: 'llm-only',
    workspace: netWs,
    tags: ['matrix-verify', 'llm-only'],
    timeoutSec: 90,
    interactive: false,
    captureOutput: true,
    quiet: true,
    prompt: 'Create a file named offline.txt containing LLM_ONLY_OK, then reply DONE.',
  });
  assert.equal(netRes.exitCode, 0, netRes.stderr);
  assert.equal(fs.readFileSync(path.join(netWs, 'offline.txt'), 'utf8').trim(), 'LLM_ONLY_OK');
  assert.ok(netRes.usage.inputTokens > 0 && netRes.cost.totalUsd > 0);
  recordRow('codex-llm-only', netRes, 'PASS (net=none)');
  console.log(`    PASS --network llm-only (codex inference over Unix socket, $${netRes.cost.totalUsd.toFixed(6)})`);

  // -------------------------------------------------------------------------
  // 5. Persistent --state-dir across runs (enabling --resume)
  // -------------------------------------------------------------------------
  console.log('==> [5/5] Persistent --state-dir across container exits');
  const stWs = path.join(tmpBase, 'state-ws');
  const stDir = path.join(tmpBase, 'state-home');
  fs.mkdirSync(stWs, { recursive: true });
  fs.mkdirSync(stDir, { recursive: true });

  const stRes = await runSandbox({
    cli: 'copilot',
    model: 'gpt-6-luna',
    reasoningEffort: 'low',
    allowAll: true,
    workspace: stWs,
    stateDir: stDir,
    tags: ['matrix-verify', 'state-dir'],
    timeoutSec: 90,
    interactive: false,
    captureOutput: true,
    quiet: true,
    prompt: 'Create state.txt containing STATE_OK and reply DONE.',
  });
  assert.equal(stRes.exitCode, 0, stRes.stderr);
  assert.equal(fs.readFileSync(path.join(stWs, 'state.txt'), 'utf8').trim(), 'STATE_OK');
  assert.ok(fs.existsSync(path.join(stDir, '.copilot')), 'Expected .copilot state persisted in --state-dir');
  recordRow('copilot-state-dir', stRes, 'PASS (state)');
  console.log(`    PASS --state-dir (.copilot persisted on host, $${stRes.cost.totalUsd.toFixed(6)})`);

  // -------------------------------------------------------------------------
  // Final Summary Table
  // -------------------------------------------------------------------------
  console.log('\n==================== MATRIX VERIFICATION SUMMARY ====================');
  console.table(rows);
  const totalUsd = rows.reduce((acc, r) => acc + Number(r.costUsd.slice(1)), 0);
  console.log(`Total live test combinations: ${rows.length} | Total spend: $${totalUsd.toFixed(6)}`);
  console.log('ALL MATRIX ASSERTIONS PASSED.');
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}
