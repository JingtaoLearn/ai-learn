// Stateless text and function-tool bridge. History is supplied by the caller, never cached here.
function text(value) {
  if (typeof value === 'string') return value;
  return value.map(part => {
    if (!['text', 'input_text', 'output_text'].includes(part.type) || typeof part.text !== 'string') {
      throw new Error('Expected text content');
    }
    return part.text;
  }).join('\n');
}

function toolCall(call) {
  const fn = call.function ?? call;
  return {
    type: 'tool_use', id: call.call_id ?? call.id, name: fn.name,
    input: JSON.parse(fn.arguments || '{}'),
  };
}

export function toMessages(body, path) {
  const chat = path === '/v1/chat/completions';
  const input = chat ? body.messages : body.input;
  const items = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
  if (!Array.isArray(items) || (body.n != null && body.n !== 1) ||
      (body.response_format?.type && body.response_format.type !== 'text') ||
      (body.text?.format?.type && body.text.format.type !== 'text')) {
    throw new Error('Unsupported input');
  }

  const system = body.instructions ? [text(body.instructions)] : [];
  const messages = [];
  function append(role, block) {
    if (messages.at(-1)?.role !== role) messages.push({ role, content: [] });
    messages.at(-1).content.push(block);
  }
  for (const item of items) {
    if (item.role === 'system' || item.role === 'developer') {
      system.push(text(item.content));
    } else if (item.role === 'tool' || item.type === 'function_call_output') {
      append('user', {
        type: 'tool_result', tool_use_id: item.tool_call_id ?? item.call_id,
        content: text(item.output ?? item.content),
      });
    } else if (item.type === 'function_call') {
      append('assistant', toolCall(item));
    } else if (item.role === 'user' || item.role === 'assistant') {
      const content = item.content == null ? '' : text(item.content);
      if (content) append(item.role, { type: 'text', text: content });
      for (const call of item.tool_calls ?? []) append('assistant', toolCall(call));
    } else if (item.type !== 'reasoning') {
      throw new Error('Unsupported input item');
    }
  }
  if (!messages.length) throw new Error('Empty messages');

  const result = {
    model: body.model, messages, stream: Boolean(body.stream),
    max_tokens: body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? 8192,
    temperature: body.temperature, top_p: body.top_p,
  };
  if (system.length) result.system = system.join('\n\n');
  if (body.stop) result.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  const effort = body.reasoning?.effort ?? body.reasoning_effort;
  if (effort && effort !== 'none') result.output_config = { effort };
  if (body.tools?.length && body.tool_choice !== 'none') {
    result.tools = body.tools.map(tool => {
      if (tool.type !== 'function') throw new Error('Unsupported tool');
      const fn = tool.function ?? tool;
      return { name: fn.name, description: fn.description, input_schema: fn.parameters ?? { type: 'object' } };
    });
    const choice = body.tool_choice ?? 'auto';
    if (choice === 'required') result.tool_choice = { type: 'any' };
    else if (choice === 'auto') result.tool_choice = { type: 'auto' };
    else if (choice.type === 'function') result.tool_choice = { type: 'tool', name: (choice.function ?? choice).name };
    else throw new Error('Unsupported tool choice');
    if (body.parallel_tool_calls === false) result.tool_choice.disable_parallel_tool_use = true;
  }
  return result;
}

function usage(raw, chat) {
  if (!Number.isSafeInteger(raw?.input_tokens) || !Number.isSafeInteger(raw.output_tokens)) return undefined;
  const details = {
    cached_tokens: raw.cache_read_input_tokens ?? 0, cache_write_tokens: raw.cache_creation_input_tokens ?? 0,
  };
  const input = raw.input_tokens + details.cached_tokens + details.cache_write_tokens;
  const output = raw.output_tokens;
  const reasoning = raw.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens;
  const outputDetails = Number.isSafeInteger(reasoning) ? { reasoning_tokens: reasoning } : undefined;
  const total_tokens = input + output;
  return chat
    ? { prompt_tokens: input, prompt_tokens_details: details, completion_tokens: output,
        completion_tokens_details: outputDetails, total_tokens }
    : { input_tokens: input, input_tokens_details: details, output_tokens: output,
        output_tokens_details: outputDetails, total_tokens };
}

function outputItem(block, id, index, status = 'completed') {
  if (block.type === 'tool_use') {
    return {
      type: 'function_call', id: `fc_${id}_${index}`, call_id: block.id, name: block.name, status,
      arguments: status === 'completed' ? (block.argumentText ?? JSON.stringify(block.input ?? {})) : '',
    };
  }
  return {
    type: 'message', id: `msg_${id}_${index}`, role: 'assistant', status,
    content: status === 'completed' ? [{ type: 'output_text', text: block.text, annotations: [] }] : [],
  };
}

function finishReason(message) {
  if (message.stop_reason === 'max_tokens') return 'length';
  return message.stop_reason === 'tool_use' ? 'tool_calls' : 'stop';
}

export function fromMessage(message, path, model, created = Math.floor(Date.now() / 1000)) {
  const chat = path === '/v1/chat/completions';
  const blocks = message.content.filter(b => b.type === 'text' || b.type === 'tool_use');
  const common = { model, usage: usage(message.usage, chat) };
  if (chat) {
    const tools = blocks.filter(b => b.type === 'tool_use').map(b => ({
      type: 'function', id: b.id, function: { name: b.name, arguments: JSON.stringify(b.input) },
    }));
    const content = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
    return {
      ...common, id: `chatcmpl-${message.id}`, object: 'chat.completion', created,
      choices: [{
        index: 0, finish_reason: finishReason(message),
        message: { role: 'assistant', content: content || null, ...(tools.length && { tool_calls: tools }) },
      }],
    };
  }
  const limited = message.stop_reason === 'max_tokens';
  return {
    ...common, id: `resp_${message.id}`, object: 'response', created_at: created,
    status: limited ? 'incomplete' : 'completed',
    incomplete_details: limited ? { reason: 'max_output_tokens' } : null,
    output: blocks.map((block, index) => outputItem(block, message.id, index)),
  };
}

async function* events(source) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of source) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > 4 * 1024 * 1024) throw new Error('Event too large');
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
      if (data) yield JSON.parse(data);
    }
  }
}

export async function* nativeStream(source) {
  for await (const part of events(source)) {
    if (part.type === 'error' || !/^[a-z_]+$/.test(part.type)) throw new Error('Provider stream failed');
    yield `event: ${part.type}\ndata: ${JSON.stringify(part)}\n\n`;
    if (part.type === 'message_stop') return;
  }
  throw new Error('Incomplete stream');
}

export async function* translateStream(source, path, model) {
  const chat = path === '/v1/chat/completions';
  const created = Math.floor(Date.now() / 1000);
  let sequence = 0;
  let message;
  let current;
  let toolIndex = -1;
  const event = (type, fields) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`;
  const chunk = (delta, reason = null, counts) => `data: ${JSON.stringify({
    object: 'chat.completion.chunk', id: `chatcmpl-${message.id}`, created, model, usage: counts,
    choices: counts ? [] : [{ index: 0, delta, finish_reason: reason }],
  })}\n\n`;

  for await (const part of events(source)) {
    if (part.type === 'error') throw new Error('Provider stream failed');
    if (part.type === 'message_start') {
      // message_start includes a provisional output count, not a final bill.
      message = { ...part.message, content: [], usage: { ...part.message.usage, output_tokens: undefined } };
      if (chat) yield chunk({ role: 'assistant' });
      else {
        const response = { ...fromMessage(message, path, model, created), status: 'in_progress', usage: null };
        yield event('response.created', { response });
        yield event('response.in_progress', { response });
      }
    } else if (part.type === 'content_block_start') {
      const block = part.content_block;
      if (!['text', 'tool_use'].includes(block.type)) continue;
      const tool = block.type === 'tool_use';
      if (tool) toolIndex++;
      const index = message.content.push(block) - 1;
      const item = outputItem(block, message.id, index, 'in_progress');
      const ref = { output_index: index, item_id: item.id, ...(!tool && { content_index: 0 }) };
      current = { block, tool, ref, args: '', index };
      if (chat && tool) {
        yield chunk({ tool_calls: [{
          index: toolIndex, type: 'function', id: block.id, function: { name: block.name, arguments: '' },
        }] });
      } else if (!chat) {
        yield event('response.output_item.added', { output_index: index, item });
        if (!tool) yield event('response.content_part.added', {
          ...ref, part: { type: 'output_text', text: '', annotations: [] },
        });
      }
    } else if (part.type === 'content_block_delta' && current) {
      const { tool, ref, block } = current;
      const delta = tool ? part.delta.partial_json : part.delta.text;
      if (typeof delta !== 'string') continue;
      if (tool) current.args += delta;
      else block.text += delta;
      if (chat) {
        yield chunk(tool ? { tool_calls: [{ index: toolIndex, function: { arguments: delta } }] } : { content: delta });
      } else {
        yield event(tool ? 'response.function_call_arguments.delta' : 'response.output_text.delta', { ...ref, delta });
      }
    } else if (part.type === 'content_block_stop' && current) {
      const { tool, block, ref, args, index } = current;
      if (tool) {
        // Output limits can truncate JSON. Forward the original argument string; never execute or parse it.
        block.argumentText = args || JSON.stringify(block.input ?? {});
        if (chat && !args) yield chunk({ tool_calls: [{ index: toolIndex, function: { arguments: block.argumentText } }] });
      }
      if (!chat) {
        const item = outputItem(block, message.id, index);
        if (tool) yield event('response.function_call_arguments.done', { ...ref, arguments: item.arguments });
        else {
          yield event('response.output_text.done', { ...ref, text: block.text });
          yield event('response.content_part.done', { ...ref, part: item.content[0] });
        }
        yield event('response.output_item.done', { output_index: index, item });
      }
      current = null;
    } else if (part.type === 'message_delta') {
      message.stop_reason = part.delta.stop_reason;
      message.usage = { ...message.usage, ...part.usage };
    } else if (part.type === 'message_stop' && message && !current) {
      if (chat) {
        yield chunk({}, finishReason(message));
        const counts = usage(message.usage, true);
        if (counts) yield chunk({}, null, counts);
        yield 'data: [DONE]\n\n';
      } else {
        const response = fromMessage(message, path, model, created);
        yield event(`response.${response.status}`, { response });
      }
      return;
    }
  }
  // Never synthesize a successful completion for a disconnected upstream.
  throw new Error('Incomplete stream');
}
