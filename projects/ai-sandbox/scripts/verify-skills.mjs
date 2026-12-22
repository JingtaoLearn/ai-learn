#!/usr/bin/env node
// Real CLIs and images, synthetic model responses: each CLI must show a mounted skill's description to the model.
// No gateway, credentials or Arena required. Usage: node scripts/verify-skills.mjs [cli ...]
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { SUPPORTED_CLIS, runDoctor, runSandbox } from '../src/index.mjs';

const selected = process.argv.slice(2).length ? process.argv.slice(2) : SUPPORTED_CLIS;
const name = 'verify-skill-fixture';
const token = `SKILLTOKEN${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
const promptMark = 'verify-skills-prompt';
const skillPath = `/run/ai-sandbox/skills/${name}/SKILL.md`;

const doctor = await runDoctor({ imagesOnly: true });
for (const cli of selected) {
  assert.equal(doctor.images[cli]?.skills, 'v1', `Build a skills-capable ${cli} image (ai-sandbox build ${cli}).`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sandbox-verify-skills-'));
const skillDir = path.join(tmp, 'skill');
fs.mkdirSync(skillDir);
fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
  '---', `name: ${name}`, `description: Fixture skill ${token}. Use it when asked to verify mounted skills.`, '---', '',
  `<!-- ai-sandbox-skill-read: ${name}/SKILL.md -->`, '', 'Reply with the single word DONE.', '',
].join('\n'));
fs.chmodSync(path.join(skillDir, 'SKILL.md'), 0o444);

let bodies = [];
let piReadTurn = false;
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [type, data] of events) res.write(`${type ? `event: ${type}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
};
// Grok parses the Responses usage details strictly.
const usage = {
  input_tokens: 10, output_tokens: 1, total_tokens: 11,
  input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
};

function messages(res, body) {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'DONE' }], stop_reason: 'end_turn' }));
  }
  sse(res, [
    ['message_start', { type: 'message_start', message }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'DONE' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

// Pi's first answer reads the skill file, so its read marker reaches the next request.
function responses(res, body, readSkill) {
  const item = readSkill
    ? { id: 'fc_1', type: 'function_call', name: 'read', call_id: 'call_1', status: 'completed', arguments: JSON.stringify({ path: skillPath }) }
    : { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
  const response = { id: 'resp_1', object: 'response', created_at: 1700000000, model: body.model, status: 'completed', output: [item], usage };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(response));
  }
  let seq = 0;
  const event = (type, data) => [type, { type, sequence_number: seq++, ...data }];
  const added = readSkill ? { ...item, status: 'in_progress', arguments: '' } : { ...item, status: 'in_progress', content: [] };
  sse(res, [
    event('response.created', { response: { ...response, status: 'in_progress', output: [] } }),
    event('response.output_item.added', { output_index: 0, item: added }),
    ...(readSkill
      ? [event('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: item.arguments })]
      : [
        event('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
        event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'DONE' }),
        event('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: 'DONE' }),
        event('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] }),
      ]),
    event('response.output_item.done', { output_index: 0, item }),
    event('response.completed', { response }),
  ]);
}

function chat(res, body) {
  const base = { id: 'chat_1', model: body.model, created: 1700000000 };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ...base, object: 'chat.completion', usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
      choices: [{ index: 0, message: { role: 'assistant', content: 'DONE' }, finish_reason: 'stop' }],
    }));
  }
  const chunk = (choice, extra = {}) => ['', { ...base, object: 'chat.completion.chunk', choices: [choice], ...extra }];
  sse(res, [
    chunk({ index: 0, delta: { role: 'assistant', content: 'DONE' }, finish_reason: null }),
    chunk({ index: 0, delta: {}, finish_reason: 'stop' }, { usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }),
    ['', '[DONE]'],
  ]);
}

const upstream = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  // Claude Code calls /v1/messages?beta=true.
  const route = new URL(req.url, 'http://upstream').pathname;
  if (route === '/model/info') {
    res.writeHead(200, { 'content-type': 'application/json' });
    // Claude Code refuses a gateway model whose window it cannot learn.
    return res.end(JSON.stringify({ data: ['gpt-6.3-astra', 'gemini-4-neon'].map((model_name) => (
      { model_name, model_info: { max_input_tokens: 200_000, max_output_tokens: 16_000 } })) }));
  }
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }, { id: 'gemini-4-neon' }] }));
  }
  const body = JSON.parse(raw);
  bodies.push(raw);
  if (route === '/v1/messages') return messages(res, body);
  if (route === '/v1/responses') {
    return responses(res, body, piReadTurn && !raw.includes('ai-sandbox-skill-read'));
  }
  if (route === '/v1/chat/completions') return chat(res, body);
  res.writeHead(404).end();
});

upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const failures = [];
const common = {
  network: 'llm-only', allowAll: true, timeoutSec: 180, captureOutput: true, quiet: true,
  skills: [{ name, dir: skillDir }], prompt: `Reply DONE. (${promptMark})`,
  litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`, litellmApiKey: 'fixture',
};
const cases = selected.map((cli) => ({ label: cli, cli, model: cli === 'antigravity' ? 'gemini-4-neon' : 'gpt-6.3-astra' }));
if (selected.includes('pi')) {
  cases.push({ label: 'pi read', cli: 'pi', model: 'gpt-6.3-astra', readSkill: true });
  if (doctor.piCatalog) {
    cases.push({ label: 'pi bare-v1', cli: 'pi', model: 'gpt-6.3-astra', harnessProfile: 'bare-v1', profileImageId: doctor.piCatalog.imageId });
  }
}

try {
  const roWorkspace = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const ro = await runSandbox({
    ...common, cli: selected[0], model: 'gpt-6.3-astra', workspace: roWorkspace, prompt: undefined, interactive: false,
    passthroughArgs: ['--shell', '-c', `test -f ${skillPath} && ! touch ${skillPath} 2>/dev/null && ` +
      `! touch /run/ai-sandbox/skills/new 2>/dev/null && ! touch /run/ai-sandbox/skills/${name}/new 2>/dev/null && echo READ_ONLY_OK`],
  });
  if (!ro.stdout.includes('READ_ONLY_OK')) failures.push(`read-only mount: ${ro.stderr.slice(-500)}`);
  else console.log('read-only: the skill and its mount root reject writes');

  for (const { label, readSkill, ...run } of cases) {
    bodies = [];
    piReadTurn = Boolean(readSkill);
    const workspace = fs.mkdtempSync(path.join(tmp, 'ws-'));
    try {
      const result = await runSandbox({ ...common, ...run, workspace });
      const first = bodies.findIndex((b) => b.includes(promptMark));
      if (process.env.VERIFY_SKILLS_DEBUG) console.error(label, bodies.map((b, i) => `#${i + 1} prompt=${b.includes(promptMark)} token=${b.includes(token)} skillsWord=${(b.match(/skill/gi) || []).length} len=${b.length}`).join(' | '));
      if (process.env.VERIFY_SKILLS_DEBUG) fs.writeFileSync(path.join(os.tmpdir(), `verify-skills-${label.replace(/W/g, '_')}.json`), JSON.stringify(bodies));
      assert.equal(result.exitCode, 0, `${label} exited ${result.exitCode}: ${result.stderr.slice(-500)} ${result.stdout.slice(-800)}`);
      assert.ok(first >= 0, `${label} sent no request with the prompt`);
      assert.ok(bodies[first].includes(token), `${label}: request ${first + 1} lacks the skill description`);
      assert.deepEqual(result.skills, [name]);
      if (readSkill) assert.equal(result.skillReads[0]?.marker, `${name}/SKILL.md`, `${label}: read marker not recorded`);
      else assert.ok(Array.isArray(result.skillReads));
      console.log(`${label}: description in request ${first + 1} of ${bodies.length}` +
        (readSkill ? `, read marker at request ${result.skillReads[0].request}` : ''));
    } catch (err) {
      failures.push(err.message);
      console.error(`${label}: FAIL ${err.message}`);
    }
  }
} finally {
  upstream.close();
  fs.chmodSync(path.join(skillDir, 'SKILL.md'), 0o644);
  fs.rmSync(tmp, { recursive: true, force: true });
}
assert.deepEqual(failures, [], 'Mounted skill verification failed');
