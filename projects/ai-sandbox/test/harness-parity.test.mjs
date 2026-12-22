import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { harnessEnv } from '../src/config.mjs';
import { buildDockerRunArgs } from '../src/docker.mjs';
import { runDoctor, runSandbox } from '../src/index.mjs';
import { resolveModelLimits } from '../src/pricing.mjs';
import { startLlmProxy } from '../src/proxy.mjs';
import { createResponseTelemetryTap, formatRunTelemetry } from '../src/telemetry.mjs';
import { collectTranscript, redactSecrets } from '../src/transcript.mjs';

const ADVERTISED = { contextWindow: 1_050_000, maxTokens: 128_000, fallback: [] };
const GUESSED = { contextWindow: 1_000_000, maxTokens: 65_536, fallback: ['contextWindow', 'maxTokens'] };
const SESSION_TOKEN = `sbx_${'ab'.repeat(32)}`;
const sse = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function dockerEnv(args) {
  return Object.fromEntries(args.filter((_, i) => args[i - 1] === '-e' && args[i].includes('='))
    .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
}

const adapterPath = (cli) => fileURLToPath(new URL(`../images/${cli}/adapter.sh`, import.meta.url));

// The multi-line `node -e '...'` block of an adapter that contains the marker, run as the container would.
function adapterScript(cli, marker) {
  const text = fs.readFileSync(adapterPath(cli), 'utf8');
  const block = [...text.matchAll(/node -e '\r?\n([\s\S]*?)\r?\n'/g)].map((m) => m[1]).find((s) => s.includes(marker));
  assert.ok(block, `${cli} adapter has no script with ${marker}`);
  return block;
}

function runScript(script, env, input) {
  return execFileSync(process.execPath, ['-e', script], { env: { ...process.env, ...env }, input, encoding: 'utf8' });
}

async function fakeLiteLLM(t, handler) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    handler(req, res, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

function writeFile(root, rel, text, mtime) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

describe('Reasoning token metering', () => {
  const tap = (pathname, body, contentType = 'text/event-stream') => {
    const t = createResponseTelemetryTap({ pathname, contentType });
    t.push(Buffer.from(body));
    return t.finish();
  };

  it('records reasoning only from usage that counts it, in every dialect', () => {
    // LiteLLM's Anthropic format folds the reasoning into output_tokens without a count of its own.
    const litellm = tap('/v1/messages', sse(
      { type: 'message_start', message: { model: 'gpt-6.3-astra', usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 21, output_tokens: 38 } },
      { type: 'message_stop' },
    ));
    assert.deepEqual([litellm.reasoningReported, litellm.usage.outputTokens], [false, 38]);

    const counted = tap('/v1/messages', sse(
      { type: 'message_start', message: { usage: { input_tokens: 21, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 } } } },
      { type: 'message_delta', usage: { output_tokens: 38, completion_tokens_details: { reasoning_tokens: 30 } } },
      { type: 'message_stop' },
    ));
    assert.deepEqual([counted.reasoningReported, counted.usage.reasoningTokens], [true, 30]);

    const message = tap('/v1/messages', JSON.stringify({ type: 'message', usage: { input_tokens: 5, output_tokens: 9, reasoning_tokens: 4 } }), 'application/json');
    assert.deepEqual([message.reasoningReported, message.usage.reasoningTokens], [true, 4]);

    const responses = tap('/v1/responses', sse({
      type: 'response.completed',
      response: { usage: { input_tokens: 21, output_tokens: 39, output_tokens_details: { reasoning_tokens: 31 } } },
    }));
    assert.deepEqual([responses.reasoningReported, responses.usage.reasoningTokens], [true, 31]);

    const chat = tap('/v1/chat/completions', `${sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })}data: [DONE]\n\n`);
    assert.equal(chat.reasoningReported, false);
  });

  it('keeps a run\'s reasoning total unknown, not zero, when a response gives no count', async (t) => {
    const base = await fakeLiteLLM(t, (req, res) => {
      if (req.url === '/model/info') return res.end('{"data":[]}');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(req.url === '/v1/messages'
        ? sse(
          { type: 'message_start', message: { model: 'gpt-6.3-astra', usage: { input_tokens: 0, output_tokens: 0 } } },
          { type: 'message_delta', usage: { input_tokens: 21, output_tokens: 38 } },
          { type: 'message_stop' },
        )
        : sse({
          type: 'response.completed',
          response: { usage: { input_tokens: 21, output_tokens: 39, output_tokens_details: { reasoning_tokens: 31 } } },
        }));
    });
    const run = async (paths) => {
      const proxy = await startLlmProxy({ litellmBaseUrl: base, litellmApiKey: 'fake', allowedModels: ['gpt-6.3-astra'] });
      for (const p of paths) {
        const res = await fetch(proxy.listenUrl + p, {
          method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
          body: JSON.stringify({ model: 'gpt-6.3-astra', stream: true }),
        });
        await res.text();
      }
      await proxy.close();
      return proxy.getMetrics();
    };

    const reported = await run(['/v1/responses']);
    assert.deepEqual([reported.usage.reasoningTokens, reported.reasoningUnreportedRequests], [31, 0]);

    const mixed = await run(['/v1/responses', '/v1/messages']);
    assert.equal(mixed.usage.reasoningTokens, null);
    assert.equal(mixed.reasoningUnreportedRequests, 1);
    assert.deepEqual(mixed.requests.map((r) => r.usage.reasoningTokens), [31, null]);
    assert.equal(mixed.byModel['gpt-6.3-astra'].usage.reasoningTokens, null);
    assert.equal(mixed.usage.outputTokens, 77);
    assert.match(formatRunTelemetry({ cli: 'claude', exitCode: 0, durationMs: 1, ...mixed }), /reasoning=not reported/);
  });
});

it('reports an inconclusive Docker inventory instead of withdrawing a previously available Pi image', async t => {
  let diagnostic = 'Cannot connect to the Docker daemon';
  t.mock.method(childProcess, 'execFileSync', (_cmd, args) => {
    if (args[0] === '--version') return 'Docker version 29';
    if (args.at(-1).includes('ai-sandbox-pi:')) throw Object.assign(new Error('inspect failed'), { stderr: diagnostic });
    return `sha256:${'b'.repeat(64)}`;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(runDoctor({ imagesOnly: true }), { code: 'SANDBOX_IMAGE_PROBE_FAILED' });
  diagnostic = 'Error response from daemon: No such image: ai-sandbox-pi:latest';
  const doctor = await runDoctor({ imagesOnly: true });
  assert.equal(doctor.images.pi.present, false);
  assert.equal(doctor.images.codex.present, true);
});

it('a Pi session cannot spend with the wrong tools, but its Historian can use the same metered proxy', async (t) => {
  let forwarded = 0;
  const base = await fakeLiteLLM(t, (req, res) => {
    if (req.url === '/model/info') return res.end('{"data":[]}');
    forwarded++;
    res.writeHead(200, { 'content-type': 'application/json', 'x-litellm-response-cost': '0.04' });
    res.end('{}');
  });
  const model = 'gpt-6.3-astra';
  const proxy = await startLlmProxy({
    cli: 'pi', litellmBaseUrl: base, litellmApiKey: 'fixture', allowedModels: [model],
    expectedProfileTools: ['read', 'ctx_reduce'],
  });
  t.after(() => proxy.close());
  const request = async (names) => {
    const res = await fetch(proxy.listenUrl + '/v1/responses', {
      method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` },
      body: JSON.stringify({ model, input: 'fixture', tools: names.map(name => ({ type: 'function', name })) }),
    });
    await res.text();
    return res.status;
  };
  assert.equal(await request(['read']), 400);
  assert.equal(await request(['read', 'unexpected']), 400);
  assert.equal(await request(['read', 'ctx_reduce', 'unexpected']), 400);
  assert.equal(forwarded, 0);
  assert.equal(await request(['ctx_reduce', 'read']), 200);
  assert.equal(await request([]), 200);
  assert.deepEqual(proxy.getMetrics().profileTools, ['ctx_reduce', 'read']);
  assert.equal(proxy.getMetrics().cost.totalUsd, 0.08);
});

describe('Reasoning effort per dialect', () => {
  it('forwards the configured effort in every dialect in the field LiteLLM passes upstream', async (t) => {
    const bodies = [];
    const base = await fakeLiteLLM(t, (req, res, body) => {
      if (req.url === '/model/info') return res.end('{"data":[]}');
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/v1/chat/completions'
        ? JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
        : '{}');
    });
    const proxy = await startLlmProxy({
      litellmBaseUrl: base, litellmApiKey: 'fake', allowedModels: ['gpt-6.3-astra', 'gemini-4-neon'],
    });
    t.after(() => proxy.close());
    const post = async (p, body) => (await fetch(proxy.listenUrl + p, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.sessionToken}` }, body: JSON.stringify(body),
    })).text();

    // Claude Code: LiteLLM maps output_config.effort to the upstream reasoning effort.
    await post('/v1/messages', { model: 'gpt-6.3-astra', max_tokens: 16, output_config: { effort: 'max' }, thinking: { type: 'adaptive' } });
    // Codex, Copilot, Pi and Grok on the Responses API.
    await post('/v1/responses', { model: 'gpt-6.3-astra', reasoning: { effort: 'max' }, input: 'hi' });
    // Chat Completions needs allowed_openai_params, or LiteLLM drops an effort it does not know the model takes.
    await post('/v1/chat/completions', { model: 'gpt-6.3-astra', reasoning_effort: 'max', messages: [] });
    // Antigravity through the Gemini bridge: gemini-4-neon tops out at xhigh.
    await post('/v1beta/models/gemini-4-neon:generateContent', {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingLevel: 'MAX' } },
    });

    assert.deepEqual(bodies[0].output_config, { effort: 'max' });
    assert.deepEqual(bodies[1].reasoning, { effort: 'max' });
    assert.deepEqual([bodies[2].reasoning_effort, bodies[2].allowed_openai_params], ['max', ['reasoning_effort']]);
    assert.deepEqual([bodies[3].reasoning_effort, bodies[3].allowed_openai_params], ['xhigh', ['reasoning_effort']]);
    assert.deepEqual(proxy.getMetrics().requests.map((r) => r.requestedEffort), ['max', 'max', 'max', 'xhigh']);
  });

  it('maps Antigravity to the highest effort its catalog lists for the model, up to the request', () => {
    const catalog = [
      'Fetching available models...', 'gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)', 'gemini-4-carbon-high\tGemini 4 Carbon (High)', 'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    ].join('\n');
    const script = adapterScript('antigravity', 'const levels');
    const agy = (model, effort, input = catalog) => runScript(script, { AGY_MODEL: model, AGY_EFFORT: effort }, input);
    assert.equal(agy('gemini-4-neon', 'max'), 'xhigh');
    assert.equal(agy('gemini-4-carbon', 'max'), 'high');
    assert.equal(agy('gemini-4-carbon', 'xhigh'), 'high');
    assert.equal(agy('gemini-4-neon', 'high'), 'high');
    assert.equal(agy('gemini-4-neon', 'medium'), 'low');
    // An unknown model or an unreadable catalog leaves the choice to agy.
    assert.equal(agy('gemini-9', 'max'), 'max');
    assert.equal(agy('gemini-4-neon', 'max', ''), 'max');
  });
});

describe('Context window per harness', () => {
  it('gives Claude Code and Copilot only advertised limits, and the effort switch only with an effort', () => {
    assert.deepEqual(harnessEnv('claude', ADVERTISED, 'max'), {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1050000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000', CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: '1',
    });
    assert.deepEqual(harnessEnv('copilot', ADVERTISED, 'max'), {
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: '1050000', COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '128000',
    });
    // A native Messages model has no advertised limits: Claude Code knows its own window.
    assert.deepEqual(harnessEnv('claude', GUESSED, ''), {});
    assert.deepEqual(harnessEnv('claude', { ...ADVERTISED, fallback: ['maxTokens'] }), { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1050000' });
    for (const cli of ['codex', 'pi', 'grok', 'antigravity']) assert.deepEqual(harnessEnv(cli, ADVERTISED, 'max'), {});

    const args = buildDockerRunArgs({
      image: 'ai-sandbox-claude:test', workspace: '/tmp/ws', model: 'gpt-6.3-astra', proxyUrl: 'http://127.0.0.1:4141',
      modelLimits: { 'gpt-6.3-astra': ADVERTISED }, harnessEnv: harnessEnv('claude', ADVERTISED, 'max'), uid: 1000, gid: 1000,
    });
    assert.equal(dockerEnv(args).CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1050000');
    assert.equal(dockerEnv(args).CLAUDE_CODE_MAX_OUTPUT_TOKENS, '128000');
  });

  it('writes the advertised window and a 90% compaction limit into Codex config, and nothing for a guess', (t) => {
    const script = adapterScript('codex', 'model_context_window');
    const config = (limits) => {
      const home = tmpDir(t, 'ai-sandbox-codex-');
      runScript(script, {
        CODEX_HOME: home, SANDBOX_MODEL: 'gpt-6.3-astra', LLM_PROXY_URL: 'http://127.0.0.1:4141', SANDBOX_REASONING_EFFORT: 'max',
        SANDBOX_MODEL_LIMITS: JSON.stringify({ 'gpt-6.3-astra': limits }),
      });
      return fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    };
    const advertised = config(ADVERTISED);
    assert.match(advertised, /^model_context_window = 1050000$/m);
    assert.match(advertised, /^model_auto_compact_token_limit = 945000$/m);
    assert.match(advertised, /^model_reasoning_effort = "max"$/m);
    // Top-level keys must precede the provider table.
    assert.ok(advertised.indexOf('model_context_window') < advertised.indexOf('[model_providers.litellm]'));
    assert.doesNotMatch(config(GUESSED), /model_context_window|model_auto_compact_token_limit/);
  });

  it('gives Grok the window, the output limit and every effort level up to max', (t) => {
    const home = tmpDir(t, 'ai-sandbox-grok-');
    fs.mkdirSync(path.join(home, '.grok'));
    runScript(adapterScript('grok', 'reasoning_efforts'), {
      HOME: home, LLM_PROXY_URL: 'http://127.0.0.1:4141', SANDBOX_MODEL: 'gpt-6.3-astra',
      SANDBOX_MODEL_LIMITS: JSON.stringify({ 'gpt-6.3-astra': ADVERTISED }),
    });
    const config = fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8');
    assert.match(config, /^context_window = 1050000$/m);
    assert.match(config, /^max_completion_tokens = 128000$/m);
    assert.match(config, /^reasoning_efforts = \["low", "medium", "high", "xhigh", "max"\]$/m);
  });

  it('marks a limit LiteLLM does not advertise as a guess', () => {
    const limits = resolveModelLimits(
      new Map([['gpt-6.3-astra', { maxInputTokens: 1_050_000, maxOutputTokens: 128_000 }]]), ['gpt-6.3-astra', 'unknown']
    );
    assert.deepEqual(limits['gpt-6.3-astra'], ADVERTISED);
    assert.deepEqual(limits.unknown, GUESSED);
  });
});

// The real adapter beside skills.sh as in /opt/sandbox, with a stand-in CLI that records how it was launched.
function launchAdapter(t, cli, command, env, stub = '') {
  const dir = tmpDir(t, `ai-sandbox-${cli}-`);
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  const opt = path.join(dir, 'opt');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.mkdirSync(opt);
  fs.copyFileSync(adapterPath(cli), path.join(opt, 'adapter.sh'));
  fs.copyFileSync(fileURLToPath(new URL('../images/base/skills.sh', import.meta.url)), path.join(opt, 'skills.sh'));
  const out = path.join(dir, 'launch.json');
  const record = `node -e 'require("fs").writeFileSync(process.env.STUB_OUT, JSON.stringify(process.argv.slice(1)))' -- "$@"`;
  fs.writeFileSync(path.join(bin, command), `#!/usr/bin/env bash\n${stub}\n${record}\n`, { mode: 0o755 });
  execFileSync('bash', [path.join(opt, 'adapter.sh')], {
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, STUB_OUT: out, LLM_PROXY_URL: 'http://127.0.0.1:4141',
      LLM_SESSION_TOKEN: SESSION_TOKEN, SANDBOX_ALLOW_ALL: 'true', SANDBOX_READ_ONLY: 'false', SANDBOX_WIRE_API: 'auto', ...env,
    },
  });
  return { args: JSON.parse(fs.readFileSync(out, 'utf8')), home };
}

const flag = (args, name) => args[args.indexOf(name) + 1];

describe('Adapters launch their CLI with the effort and the session directory', { skip: process.platform === 'win32' && 'adapters run on Linux' }, () => {
  it('passes max to Grok and keeps its sessions in the mounted history', (t) => {
    const { args, home } = launchAdapter(t, 'grok', 'grok', {
      SANDBOX_MODEL: 'gpt-6.3-astra', SANDBOX_REASONING_EFFORT: 'max', SANDBOX_HISTORY: 'new', SANDBOX_PROMPT: 'go',
    });
    assert.equal(flag(args, '--reasoning-effort'), 'max');
    assert.equal(fs.readlinkSync(path.join(home, '.grok', 'sessions')), '/session-history');
  });

  it('launches Antigravity at the model\'s highest effort and keeps its conversations in the mounted history', (t) => {
    const catalog = 'if [[ "${1:-}" == "models" ]]; then printf "gemini-4-neon-high\\tHigh\\ngemini-4-neon-xhigh\\tXHigh\\n"; exit 0; fi';
    const { args, home } = launchAdapter(t, 'antigravity', 'agy', {
      SANDBOX_MODEL: 'gemini-4-neon', SANDBOX_REASONING_EFFORT: 'max', SANDBOX_HISTORY: 'new', SANDBOX_PROMPT: 'go',
    }, catalog);
    assert.equal(flag(args, '--effort'), 'xhigh');
    assert.equal(fs.readlinkSync(path.join(home, '.gemini', 'antigravity-cli', 'brain')), '/session-history');
  });

  it('still launches Antigravity when its catalog cannot be read', (t) => {
    const { args } = launchAdapter(t, 'antigravity', 'agy', {
      SANDBOX_MODEL: 'gemini-4-neon', SANDBOX_REASONING_EFFORT: 'high', SANDBOX_PROMPT: 'go',
    }, 'if [[ "${1:-}" == "models" ]]; then exit 3; fi');
    assert.equal(flag(args, '--effort'), 'high');
  });
});

describe('Session transcripts', () => {
  const records = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('copies only each CLI\'s own conversation files, and only those this run touched', (t) => {
    const layouts = {
      claude: [['-workspace/s1.jsonl', true], ['-workspace/s1/subagents/agent-a.jsonl', true]],
      codex: [['2026/12/20/rollout-2026-12-20T09-49-45-x.jsonl', true], ['history.jsonl', false]],
      copilot: [['a2ca/events.jsonl', true], ['a2ca/workspace.yaml', false]],
      pi: [['2026-12-20_s.jsonl', true]],
      grok: [['%2Fworkspace/01a2/chat_history.jsonl', true], ['%2Fworkspace/01a2/updates.jsonl', false], ['%2Fworkspace/prompt_history.jsonl', false]],
      antigravity: [['fccc/.system_generated/logs/transcript_full.jsonl', true], ['fccc/.system_generated/logs/transcript.jsonl', false]],
    };
    const since = Date.now() - 60_000;
    for (const [cli, files] of Object.entries(layouts)) {
      const dir = tmpDir(t, `ai-sandbox-history-${cli}-`);
      for (const [rel] of files) writeFile(dir, rel, `${JSON.stringify({ cli, rel })}\n`);
      // An earlier run's session in a retained history.
      writeFile(dir, `earlier/${files[0][0]}`, '{"earlier":true}\n', new Date(since - 3_600_000));
      const out = path.join(tmpDir(t, 'ai-sandbox-out-'), 'a.attempt-1.jsonl');
      const result = collectTranscript({ cli, dir, out, sinceMs: since, maxBytes: 1 << 20 });
      const copied = records(out).filter((r) => r.transcriptFile).map((r) => r.transcriptFile).sort();
      assert.deepEqual(copied, files.filter(([, kept]) => kept).map(([rel]) => rel).sort(), cli);
      assert.ok(!fs.readFileSync(out, 'utf8').includes('"earlier":true'), cli);
      assert.deepEqual([result.files, result.truncated], [copied.length, false]);
      if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    }
    const empty = tmpDir(t, 'ai-sandbox-history-empty-');
    assert.deepEqual(collectTranscript({ cli: 'pi', dir: empty, out: path.join(empty, 'x.jsonl'), maxBytes: 100 }), {
      path: null, files: 0, bytes: 0, truncated: false,
    });
    assert.ok(!fs.existsSync(path.join(empty, 'x.jsonl')));
  });

  it('never follows a link the agent planted in its history directory', (t) => {
    const dir = tmpDir(t, 'ai-sandbox-history-link-');
    const outside = writeFile(tmpDir(t, 'ai-sandbox-outside-'), 'host/secret.jsonl', '{"host":"private"}\n');
    writeFile(dir, 'real.jsonl', '{"turn":1}\n');
    try {
      fs.symlinkSync(outside, path.join(dir, 'planted.jsonl'));
      fs.symlinkSync(path.dirname(outside), path.join(dir, 'planted-dir'), 'dir');
    } catch (err) {
      t.skip(`symlinks unavailable: ${err.code}`);
      return;
    }
    const out = path.join(tmpDir(t, 'ai-sandbox-out-'), 't.jsonl');
    collectTranscript({ cli: 'pi', dir, out, maxBytes: 1 << 20 });
    const text = fs.readFileSync(out, 'utf8');
    assert.ok(text.includes('"turn":1'));
    assert.ok(!text.includes('private'));
  });

  it('keeps the start and the end of an oversized session in whole lines and says what it left out', (t) => {
    const dir = tmpDir(t, 'ai-sandbox-history-big-');
    const turns = Array.from({ length: 4000 }, (_, i) => JSON.stringify({ turn: i, text: 'x'.repeat(200) }));
    writeFile(dir, '-workspace/s1.jsonl', `${turns.join('\n')}\n`);
    const out = path.join(tmpDir(t, 'ai-sandbox-out-'), 't.jsonl');
    const result = collectTranscript({ cli: 'claude', dir, out, maxBytes: 100_000 });
    assert.equal(result.truncated, true);
    assert.ok(result.bytes <= 101_000, `${result.bytes} bytes`);
    const lines = records(out);
    const marker = lines.findIndex((r) => r.transcriptTruncated);
    assert.ok(marker > 0);
    assert.ok(lines[marker].omittedBytes > 700_000);
    assert.equal(lines[1].turn, 0);
    assert.equal(lines.at(-1).turn, 3999);
    assert.ok(lines[marker + 1].fromByte > 0);
    const kept = lines.filter((r) => Number.isInteger(r.turn)).map((r) => r.turn);
    assert.deepEqual(kept, [...kept].sort((a, b) => a - b));
  });

  it('redacts the session token, the gateway key and known credential formats', () => {
    const seatKey = `seat_${'A'.repeat(43)}`;
    const text = [
      `LLM_SESSION_TOKEN=${SESSION_TOKEN}`, `another run sbx_${'0'.repeat(64)}`, 'litellm sk-live-gateway-key-0123456789abcdef',
      `seat ${seatKey}`, 'gh ghp_0123456789abcdefghijklmnopqrstuvwxyzAB', 'aws AKIAABCDEFGHIJKLMNOP',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----', `content hash ${'f'.repeat(64)}`,
    ].join('\n');
    const out = redactSecrets(text, [undefined, 'short']);
    for (const secret of [SESSION_TOKEN, `sbx_${'0'.repeat(64)}`, 'sk-live-gateway-key', seatKey, 'ghp_', 'AKIA', 'b3BlbnNzaA==']) {
      assert.ok(!out.includes(secret), secret);
    }
    assert.ok(out.includes('f'.repeat(64)), 'a content hash is not a credential');
    assert.equal(redactSecrets('key=gateway-only-secret-value;', ['gateway-only-secret-value']), 'key=[REDACTED];');
    // A key inside a JSONL record has escaped newlines.
    const record = JSON.stringify({ output: '-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----' });
    assert.equal(redactSecrets(record), '{"output":"[REDACTED]"}');
  });

  it('keeps redaction linear and inside one key when agent text only looks like a key', () => {
    const begin = '-----BEGIN A PRIVATE KEY-----';
    const flood = `${begin}\n`.repeat(300_000);
    const started = performance.now();
    assert.equal(redactSecrets(flood), flood);
    assert.ok(performance.now() - started < 2_000, 'an unterminated key header must not stall the Runner');
    const records = `${JSON.stringify({ a: begin })}\n${JSON.stringify({ b: 'kept' })}\n${JSON.stringify({ c: '-----END A PRIVATE KEY-----' })}\n`;
    assert.equal(redactSecrets(records), records);
  });

  it('saves the transcript of a run without a retained history and leaves no session files behind', async (t) => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    const base = await fakeLiteLLM(t, (req, res) => res.end(JSON.stringify({
      data: [{ model_name: 'gpt-6.3-astra', model_info: { max_input_tokens: 1_050_000, max_output_tokens: 128_000 } }],
    })));
    const launches = [];
    let scratch;
    t.mock.method(childProcess, 'execFileSync', (cmd, args) => {
      if (args[0] === 'image') return `${imageId} 2.1.353`;
      throw new Error('no docker network here');
    });
    t.mock.method(childProcess, 'spawn', (cmd, args, options) => {
      launches.push({ args, env: options.env });
      const mount = args.find((a) => a.endsWith(':/session-history:rw'));
      scratch = mount.slice(0, mount.lastIndexOf(':/session-history:rw'));
      // What the CLI leaves in its history: a conversation that echoed its environment.
      writeFile(scratch, '-workspace/s1.jsonl', `${JSON.stringify({ tool: 'env', output: `ANTHROPIC_AUTH_TOKEN=${options.env.LLM_SESSION_TOKEN}` })}\n`);
      // The agent runs as the host user and can lock its own directories.
      fs.chmodSync(path.join(scratch, '-workspace'), 0o500);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit('close', 0));
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    const out = path.join(tmpDir(t, 'ai-sandbox-logs-'), 'a.attempt-1.jsonl');
    const result = await runSandbox({
      cli: 'claude', model: 'gpt-6.3-astra', reasoningEffort: 'max', workspace: tmpDir(t, 'ai-sandbox-ws-'), prompt: 'go',
      litellmBaseUrl: base, litellmApiKey: 'sk-gateway-key-for-the-test-0123', captureOutput: true, quiet: true, transcriptOut: out,
    });

    const env = dockerEnv(launches[0].args);
    assert.equal(result.cliVersion, '2.1.353');
    assert.ok(launches[0].args.includes(imageId), 'run the image whose version was recorded, not a mutable tag');
    assert.equal(env.SANDBOX_HISTORY, 'new');
    assert.deepEqual(
      [env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT],
      ['1050000', '128000', '1'],
    );
    assert.deepEqual(result.transcript, { path: out, files: 1, bytes: fs.statSync(out).size, truncated: false });
    const text = fs.readFileSync(out, 'utf8');
    assert.ok(text.includes('ANTHROPIC_AUTH_TOKEN=[REDACTED]'));
    assert.ok(!text.includes(launches[0].env.LLM_SESSION_TOKEN));
    assert.ok(!fs.existsSync(scratch), 'the scratch history is removed');
  });
});
