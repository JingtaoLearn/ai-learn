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
const upstream = http.createServer(async (req, res) => {
  if (req.url === '/model/info') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [
      { model_name: model, model_info: { max_input_tokens: 1_050_000, max_output_tokens: 128_000 } },
    ] }));
    return;
  }
  if (req.url !== '/v1/responses') return res.writeHead(404).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  calls.push({
    model: body.model, effort: body.reasoning?.effort, tools: body.tools?.map(t => t.name).sort(),
    magic: raw.includes('## Magic Context'),
  });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-litellm-response-cost': '0.01' });
  let sequence = 0;
  const send = (type, event) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...event })}\n\n`);
  const response = { id: 'resp_fixture', object: 'response', created_at: 1700000000, model, status: 'in_progress', output: [] };
  const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const part = { type: 'output_text', text: '', annotations: [] };
  const ids = { item_id: item.id, output_index: 0, content_index: 0 };
  send('response.created', { response });
  send('response.output_item.added', { output_index: 0, item });
  send('response.content_part.added', { ...ids, part });
  part.text = 'SYNTHETIC';
  send('response.output_text.delta', { ...ids, delta: part.text });
  send('response.output_text.done', { ...ids, text: part.text });
  send('response.content_part.done', { ...ids, part });
  item.content.push(part);
  item.status = 'completed';
  send('response.output_item.done', { output_index: 0, item });
  response.status = 'completed';
  response.output.push(item);
  response.usage = { input_tokens: 25, output_tokens: 2, total_tokens: 27 };
  send('response.completed', { response });
  res.end();
});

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
      const result = await runSandbox({
        cli: 'pi', harnessProfile, profileImageId: piCatalog.imageId, workspace, model, reasoningEffort: 'max',
        network: 'llm-only', allowAll: true, prompt: 'Reply once.', timeoutSec: 45, captureOutput: true, quiet: true,
        litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`, litellmApiKey: 'fixture',
      });
      assert.equal(result.exitCode, 0, `${harnessProfile}: ${result.stderr.slice(-1000)}`);
      assert.deepEqual(calls, [{ model, effort: 'max', tools: tools.sort(), magic: harnessProfile !== 'bare-v1' }]);
      assert.deepEqual(result.profileTools?.slice().sort(), tools);
      assert.equal(result.cost.totalRequests, 1);
      console.log(`${harnessProfile}: ${tools.length} tools, ${model} @ max, synthetic response only`);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }
} finally {
  upstream.close();
}
