#!/usr/bin/env node
// Real Pi and Magic Context, synthetic Responses only. No gateway, credentials or Arena required.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runDoctor, runSandbox } from '../src/index.mjs';

const model = 'gpt-6.3-astra';
const { piCatalog } = await runDoctor({ imagesOnly: true });
assert.ok(piCatalog, 'Build a profile-capable Pi image and select its AI_SANDBOX_IMAGE_TAG.');
const calls = [];
const history = process.argv.includes('--history');
const marker = 'HISTORY_FIXTURE_SUMMARY';
let exerciseHistory = false;
let turns = 0;
let published = false;
const upstream = http.createServer(async (req, res) => {
  if (req.url === '/model/info') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [
      { model_name: model, model_info: { max_input_tokens: 100_000, max_output_tokens: 12_000 } },
    ] }));
    return;
  }
  if (req.url !== '/v1/responses') return res.writeHead(404).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const tools = (body.tools ?? []).map(t => t.name).sort();
  const primary = tools.includes('read');
  calls.push({ model: body.model, effort: body.reasoning?.effort, tools });
  const id = calls.length;
  if (primary && exerciseHistory) {
    turns++;
    if (raw.includes(marker)) published = true;
    // Give the background child time to finish and publish before the print-mode parent exits.
    if (turns > 8) await new Promise(resolve => setTimeout(resolve, 650));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-litellm-response-cost': '0.01' });
  let sequence = 0;
  const send = (type, event) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...event })}\n\n`);
  const response = { id: `resp_${id}`, object: 'response', created_at: 1700000000, model, status: 'in_progress', output: [] };
  send('response.created', { response });
  if (exerciseHistory && primary && !published && turns <= 25) {
    const item = { id: `fc_${id}`, type: 'function_call', name: turns === 1 ? 'ctx_note' : 'read',
      call_id: `call_${id}`, status: 'in_progress', arguments: '' };
    send('response.output_item.added', { output_index: 0, item });
    item.arguments = JSON.stringify(turns === 1 ? { action: 'read' } : { path: `${turns}.txt` });
    send('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
    send('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: item.arguments });
    response.output.push({ ...item, status: 'completed' });
  } else {
    const end = Math.max(2, turns - 4);
    const text = primary ? 'SYNTHETIC' : `<output><compartments>
<compartment start="1" end="${end}" title="${marker}" episode_type="investigation" importance="4">
<p1>${marker}. The agent compared synthetic trial results in numbered files and can continue with the next batch.</p1>
<p2>${marker}. Synthetic scores compared.</p2><p3>${marker}</p3><p4/></compartment>
</compartments><facts></facts><meta><messages_processed>1-${end}</messages_processed>
<unprocessed_from>${end + 1}</unprocessed_from></meta></output>`;
    response.output.push(textItem(send, id, text));
  }
  send('response.output_item.done', { output_index: 0, item: response.output[0] });
  response.status = 'completed';
  response.usage = { input_tokens: Math.min(92000, Math.ceil(raw.length / 3.7)), output_tokens: 100 };
  send('response.completed', { response });
  res.end();
});

function textItem(send, id, text) {
  const item = { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const part = { type: 'output_text', text: '', annotations: [] };
  const ids = { item_id: item.id, output_index: 0, content_index: 0 };
  send('response.output_item.added', { output_index: 0, item });
  send('response.content_part.added', { ...ids, part });
  part.text = text;
  send('response.output_text.delta', { ...ids, delta: part.text });
  send('response.output_text.done', { ...ids, text: part.text });
  send('response.content_part.done', { ...ids, part });
  item.content.push(part);
  item.status = 'completed';
  return item;
}

upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
try {
  const base = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
  const memory = [...base, 'ctx_search', 'ctx_memory', 'ctx_note', 'ctx_expand'];
  for (const [harnessProfile, tools] of [
    ['bare-v1', base], ['magic-memory-v1', memory], ['magic-astra-v1', [...memory, 'ctx_reduce']],
  ]) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-profile-'));
    try {
      calls.length = 0;
      exerciseHistory = history && harnessProfile === 'magic-astra-v1';
      if (exerciseHistory) {
        for (let n = 2; n <= 25; n++) {
          const lines = Array.from({ length: 200 }, (_, i) =>
            `Trial ${n} with position ${i}: score for sequence of opponent ${n * 1000 + i} was ${17 * i + n}.`);
          fs.writeFileSync(path.join(workspace, `${n}.txt`), lines.join('\n'));
        }
      }
      const result = await runSandbox({
        cli: 'pi', harnessProfile, profileImageId: piCatalog.imageId, workspace, model, reasoningEffort: 'max',
        network: 'llm-only', allowAll: true, prompt: exerciseHistory ? 'Compare the trial files.' : 'Reply once.',
        timeoutSec: 100, captureOutput: true, quiet: true,
        litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`, litellmApiKey: 'fixture',
      });
      assert.equal(result.exitCode, 0, `${harnessProfile} did not complete`);
      assert.deepEqual(calls[0], { model, effort: 'max', tools: tools.sort() });
      assert.deepEqual(result.profileTools?.slice().sort(), tools);
      assert.equal(result.cost.totalRequests, calls.length);
      assert.equal(result.cost.totalUsd, calls.length / 100);
      if (exerciseHistory) {
        assert.ok(turns < calls.length && published, 'The parent must receive the helper-only summary marker');
        assert.ok(calls.every(c => c.model === model && c.effort === 'max'));
      } else assert.equal(calls.length, 1);
      console.log(`${harnessProfile}: ${tools.length} tools, ${model} @ max, ${calls.length} synthetic calls` +
        (exerciseHistory ? ` including ${calls.length - turns} helper calls, summary reused` : ''));
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }
} finally {
  upstream.close();
}
