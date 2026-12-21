import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import * as sandbox from "../../ai-sandbox/src/index.mjs";

const models = new Map([["fixture-claude", "claude"], ["fixture-pi-chat", "pi"]]);

// Return tool calls, not files. Only the real CLI can write into the empty workspace.
function strategy(cli, round, tactical) {
  const turn = (cli === "pi" ? -1 : 1) * (round + 1) / 10;
  const move = `{ drive: 0.65, turn: ${turn}, fire: true }`;
  return tactical
    ? `function decideSquad(state) { return Object.fromEntries(state.allies.map(a => [a.id, ${move}])); }\n`
    : `function decide() { return ${move}; }\n`;
}

function messages(res, body, code, round) {
  const actions = body.messages.flatMap(m => m.role === "assistant" && Array.isArray(m.content) ? m.content : [])
    .filter(block => block.type === "tool_use").map(block => block.name);
  const name = !body.tools?.length || actions.includes("Write") ? null
    : round > 1 && !actions.includes("Read") ? "Read" : "Write";
  const input = { file_path: "/workspace/strategy.js", ...(name === "Write" && { content: code }) };
  const message = {
    id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: body.model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 }
  };
  const block = name ? { type: "tool_use", id: `toolu_${randomUUID()}`, name, input: {} } : { type: "text", text: "" };
  const stop = { stop_reason: name ? "tool_use" : "end_turn", stop_sequence: null };
  if (!body.stream) {
    return res.end(JSON.stringify({ ...message, ...stop, content: [name ? { ...block, input } : { ...block, text: "Done." }] }));
  }
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("message_start", { message });
  event("content_block_start", { index: 0, content_block: block });
  event("content_block_delta", {
    index: 0,
    delta: name ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "Done." }
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: stop, usage: { output_tokens: 10 } });
  event("message_stop", {});
  res.end();
}

function completions(res, body, code) {
  const done = body.messages.some(m => m.role === "tool");
  const meta = { id: `chatcmpl-${randomUUID()}`, object: "chat.completion.chunk", model: body.model, created: Math.floor(Date.now() / 1000) };
  const chunk = (delta, finish_reason = null) => res.write(
    `data: ${JSON.stringify({ ...meta, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  );
  chunk({ role: "assistant" });
  if (done) chunk({ content: "Done." });
  else chunk({
    tool_calls: [{
      index: 0, id: `call_${randomUUID()}`, type: "function",
      function: { name: "write", arguments: JSON.stringify({ path: "strategy.js", content: code }) }
    }]
  });
  chunk({}, done ? "stop" : "tool_calls");
  const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
  res.end(`data: ${JSON.stringify({ ...meta, choices: [], usage })}\n\ndata: [DONE]\n\n`);
}

export async function createFixture() {
  const litellmApiKey = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${litellmApiKey}`) return res.writeHead(401).end();
    const path = req.url.split("?")[0];
    res.setHeader("Content-Type", "application/json");
    const ids = [...models.keys()];
    if (path === "/v1/models") return res.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
    if (path === "/model/info") return res.end(JSON.stringify({
      data: ids.map(model_name => ({ model_name, model_info: { max_input_tokens: 128000, max_output_tokens: 8192 } }))
    }));
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const cli = models.get(body.model);
      const round = Number(req.headers["x-litellm-tags"]?.match(/round:(\d+)/)?.[1] ?? 1);
      const code = strategy(cli, round, JSON.stringify(body.messages).includes("tactical-fog"));
      res.setHeader("x-litellm-response-cost", "0");
      if (body.stream) res.setHeader("Content-Type", "text/event-stream");
      if (cli === "claude" && path === "/v1/messages") return messages(res, body, code, round);
      if (cli === "pi" && path === "/v1/chat/completions" && body.stream) return completions(res, body, code);
      res.writeHead(404).end();
    } catch (err) {
      console.error("[fixture] Invalid request:", err.name);
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const config = {
    litellmBaseUrl: `http://127.0.0.1:${server.address().port}`, litellmApiKey,
    imagePrefix: "", imageTag: "local-preview"
  };
  return {
    SUPPORTED_CLIS: [...models.values()],
    runDoctor: () => sandbox.runDoctor({ ...config, imagesOnly: true }),
    inspectPiCatalog: () => sandbox.inspectPiCatalog(config),
    listModels: async () => (await sandbox.listModels(config)).map(({ id }) => ({ id, clis: [models.get(id)] })),
    runSandbox: options => sandbox.runSandbox({ ...options, ...config, network: "llm-only" }),
    close: () => new Promise(resolve => server.close(resolve))
  };
}
