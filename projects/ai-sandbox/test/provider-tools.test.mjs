import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { startLlmProxy, stripProviderTools } from '../src/proxy.mjs';

// Only tools the CLI runs inside its own sandbox may reach the provider.
describe('Provider-run tools never reach the upstream', () => {
  const received = [];
  let upstream;
  let proxy;
  // A fresh session per case: the blocked-request diagnostics are capped per session.
  const session = () => startLlmProxy({
    litellmBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
    litellmApiKey: 'sk-upstream-provider-tools',
    allowedModels: ['m', 'gemini-4-neon'],
    pricingMap: new Map(),
  });

  before(async () => {
    upstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      received.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json', 'x-litellm-response-cost': '0' });
      res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
  });

  beforeEach(async () => {
    proxy = await session();
  });

  afterEach(() => proxy.close());

  after(() => upstream.close());

  const send = async (path, body) => {
    const before = received.length;
    const raw = JSON.stringify(body);
    const res = await fetch(`${proxy.listenUrl}${path}`, {
      method: 'POST', body: raw, signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${proxy.sessionToken}`, 'content-type': 'application/json' },
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    assert.equal(received.length, before + 1);
    return { raw, forwarded: received.at(-1).body };
  };
  const blockedTools = () => proxy.getMetrics().blocked.filter((b) => b.reason === 'tool').map((b) => b.param);

  it('keeps Anthropic custom tools and strips server tools, MCP servers and a choice of a removed tool', async () => {
    const custom = [
      { name: 'Bash', description: 'Run a command', input_schema: { type: 'object' } },
      { type: 'custom', name: 'Edit', input_schema: { type: 'object' } },
    ];
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      const { forwarded } = await send(path, {
        model: 'm', messages: [{ role: 'user', content: 'go' }],
        tools: [
          ...custom,
          { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
          { type: 'web_fetch_20250910', name: 'web_fetch' },
          { type: 'code_execution_20250825', name: 'code_execution' },
          { type: 'bash_20250124', name: 'bash' },
        ],
        mcp_servers: [{ type: 'url', url: 'https://mcp.example.org/sse', name: 'remote' }],
        tool_choice: { type: 'tool', name: 'web_search' },
      });
      const body = JSON.parse(forwarded);
      assert.deepEqual(body.tools, custom, path);
      assert.ok(!('mcp_servers' in body) && !('tool_choice' in body), path);
    }
    const onlyServer = JSON.parse((await send('/v1/messages', {
      model: 'm', messages: [], tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'any' },
    })).forwarded);
    assert.ok(!('tools' in onlyServer) && !('tool_choice' in onlyServer));
    assert.deepEqual(blockedTools().slice(0, 5), [
      'web_search_20250305', 'web_fetch_20250910', 'code_execution_20250825', 'bash_20250124', 'mcp_servers',
    ]);
  });

  it('keeps OpenAI function and custom tools and strips hosted Responses and Chat Completions tools', async () => {
    const shell = { type: 'function', name: 'shell', parameters: { type: 'object' } };
    const patch = { type: 'custom', name: 'apply_patch', format: { type: 'text' } };
    const responses = JSON.parse((await send('/v1/responses', {
      model: 'm', input: 'go', tool_choice: { type: 'function', name: 'shell' },
      tools: [
        shell, patch, { type: 'web_search' }, { type: 'web_search_preview' }, { type: 'file_search', vector_store_ids: ['vs'] },
        { type: 'code_interpreter', container: { type: 'auto' } }, { type: 'computer_use_preview' },
        { type: 'mcp', server_label: 'x', server_url: 'https://mcp.example.org' }, { type: 'image_generation' },
      ],
    })).forwarded);
    assert.deepEqual(responses.tools, [shell, patch]);
    assert.deepEqual(responses.tool_choice, { type: 'function', name: 'shell' });
    const hostedChoice = JSON.parse((await send('/v1/responses', {
      model: 'm', input: 'go', tools: [shell, { type: 'web_search' }], tool_choice: { type: 'web_search' },
    })).forwarded);
    assert.ok(!('tool_choice' in hostedChoice));

    const fn = { type: 'function', function: { name: 'f', parameters: { type: 'object' } } };
    const chat = JSON.parse((await send('/v1/chat/completions', {
      model: 'm', messages: [{ role: 'user', content: 'go' }], tool_choice: 'required',
      tools: [fn, { googleSearch: {} }, { type: 'web_search' }, { type: 'mcp', server_url: 'https://mcp.example.org' }],
      web_search_options: { search_context_size: 'high' },
    })).forwarded);
    assert.deepEqual(chat.tools, [fn]);
    assert.equal(chat.tool_choice, 'required');
    assert.ok(!('web_search_options' in chat));
  });

  it('forwards only Gemini function declarations and records the dropped search, URL and code tools', async () => {
    const { forwarded } = await send('/v1beta/models/gemini-4-neon:generateContent', {
      contents: [{ role: 'user', parts: [{ text: 'go' }] }],
      tools: [{ functionDeclarations: [{ name: 'run', parameters: { type: 'object' } }] }, { googleSearch: {} }, { urlContext: {} }, { codeExecution: {} }],
    });
    assert.deepEqual(JSON.parse(forwarded).tools.map((t) => [t.type, t.function.name]), [['function', 'run']]);
    assert.deepEqual(blockedTools(), ['googleSearch', 'urlContext', 'codeExecution']);
  });

  it('forwards a request with only client tools byte for byte', async () => {
    const { raw, forwarded } = await send('/v1/messages', {
      model: 'm', messages: [], tools: [{ name: 'Read', input_schema: { type: 'object' } }], tool_choice: { type: 'auto' },
    });
    assert.equal(forwarded, raw);
  });
});

it('keeps Codex namespaces of client tools and strips provider tools nested in them', () => {
  const close = { type: 'function', name: 'close_agent', parameters: { type: 'object' } };
  const body = {
    tools: [
      { type: 'namespace', name: 'multi_agent_v1', tools: [close, { type: 'web_search' }] },
      { type: 'namespace', name: 'hosted', tools: [{ type: 'code_interpreter' }] },
      { type: 'web_search_preview' },
    ],
    tool_choice: { type: 'function', name: 'close_agent' },
  };
  assert.deepEqual(stripProviderTools('/v1/responses', body), ['web_search', 'code_interpreter', 'web_search_preview']);
  assert.deepEqual(body, {
    tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [close] }],
    tool_choice: { type: 'function', name: 'close_agent' },
  });
  const messages = { tools: [{ type: 'namespace', name: 'n', tools: [{ name: 'Read' }] }] };
  assert.deepEqual(stripProviderTools('/v1/messages', messages), ['namespace']);
});

it('keeps a generic tool choice while client tools remain', () => {
  const body = { tools: [{ name: 'Read' }, { type: 'web_fetch_20250910', name: 'web_fetch' }], tool_choice: { type: 'auto' } };
  assert.deepEqual(stripProviderTools('/v1/messages', body), ['web_fetch_20250910']);
  assert.deepEqual(body, { tools: [{ name: 'Read' }], tool_choice: { type: 'auto' } });
  assert.deepEqual(stripProviderTools('/v1/responses', { tools: 'invalid' }), []);
});
