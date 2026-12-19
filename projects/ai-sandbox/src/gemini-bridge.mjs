/**
 * Gemini native protocol adapter for LiteLLM gateways whose upstream Gemini models
 * are served via OpenAI-compatible Chat Completions (which causes LiteLLM's own
 * /v1beta/:streamGenerateContent translator to drop usageMetadata and reject
 * Antigravity CLI's role:"model" functionResponse turns).
 *
 * Translates:
 *   Gemini native POST /v1beta/models/<model>:streamGenerateContent|generateContent
 *     -> LiteLLM POST /v1/chat/completions (with stream_options.include_usage: true)
 *   OpenAI Chat Completions response / SSE stream
 *     -> Gemini native response / SSE stream (preserving tool calls, text & usageMetadata)
 *
 * This gives Antigravity CLI full multi-turn tool execution AND exact token/cache/USD telemetry.
 */
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

function invalidRequest(message) {
  return Object.assign(new TypeError(message), { statusCode: 400 });
}

function optionalArray(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalidRequest(`"${field}" must be an array.`);
  return value;
}

/**
 * Normalize Gemini thinkingLevel / reasoning_effort to values accepted by LiteLLM + copilot-api
 * for Gemini 4 models (neon/hydrogen: low|medium|high|xhigh; carbon/argon: low|medium|high).
 */
export function normalizeGeminiReasoningEffort(rawEffort, model = '') {
  if (!rawEffort || typeof rawEffort !== 'string') return null;
  const level = rawEffort.trim().toLowerCase();
  if (!level || level === 'none' || level === 'off') return null;

  const bareModel = String(model || '').toLowerCase();
  const capsAtHigh = bareModel.includes('gemini-4-carbon') || bareModel.includes('gemini-4-argon');

  if (level === 'minimal' || level === 'low') return 'low';
  if (level === 'medium') return 'medium';
  if (level === 'high') return 'high';
  if (level === 'xhigh' || level === 'max') {
    return capsAtHigh ? 'high' : 'xhigh';
  }
  return level;
}

function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);

  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'type' && typeof v === 'string') {
      out.type = v.toLowerCase();
    } else if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeGeminiSchema(pv);
      }
      out.properties = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out.items = sanitizeGeminiSchema(v);
    } else if (k === 'anyOf' || k === 'oneOf' || k === 'allOf') {
      out[k] = Array.isArray(v) ? v.map(sanitizeGeminiSchema) : v;
    } else if (k === 'nullable') {
      // Drop Gemini-specific nullable keyword unsupported by strict OpenAI schemas
    } else {
      out[k] = v;
    }
  }
  return out;
}

function extractTextParts(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('\n');
}

function extractThoughtText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && p.thought === true && typeof p.text === 'string' && p.text.length > 0)
    .map((p) => p.text)
    .join('\n');
}

function extractThoughtSignature(parts) {
  if (!Array.isArray(parts)) return '';
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const sig = p.thoughtSignature ?? p.thought_signature;
    if (typeof sig === 'string' && sig.length > 0) return sig;
  }
  return '';
}

function extractOpenAIReasoning(obj) {
  if (!obj || typeof obj !== 'object') return { text: '', opaque: '' };
  const psf =
    obj.provider_specific_fields && typeof obj.provider_specific_fields === 'object'
      ? obj.provider_specific_fields
      : null;
  const text =
    (typeof obj.reasoning_text === 'string' && obj.reasoning_text) ||
    (typeof obj.reasoning_content === 'string' && obj.reasoning_content) ||
    (typeof psf?.reasoning_text === 'string' && psf.reasoning_text) ||
    (typeof psf?.reasoning_content === 'string' && psf.reasoning_content) ||
    '';
  const opaque =
    (typeof obj.reasoning_opaque === 'string' && obj.reasoning_opaque) ||
    (typeof psf?.reasoning_opaque === 'string' && psf.reasoning_opaque) ||
    '';
  return { text, opaque };
}

/**
 * Convert a Gemini native generateContent / streamGenerateContent JSON body
 * into an OpenAI Chat Completions JSON body for LiteLLM.
 */
export function geminiRequestToOpenAIChat(geminiBody, model, { stream = false } = {}) {
  const messages = [];

  // System instruction
  const sysParts = geminiBody?.systemInstruction?.parts || geminiBody?.system_instruction?.parts;
  const sysText = extractTextParts(sysParts);
  if (sysText) {
    messages.push({ role: 'system', content: sysText });
  }

  // Track tool call IDs by function name in FIFO order for functionResponses lacking IDs
  const pendingIdsByName = new Map();

  for (const turn of optionalArray(geminiBody?.contents, 'contents')) {
    if (!turn || typeof turn !== 'object') throw invalidRequest('Each "contents" entry must be an object.');
    const parts = optionalArray(turn.parts, 'contents[].parts');
    const fnCalls = parts.filter((p) => p && p.functionCall);
    const fnResponses = parts.filter((p) => p && p.functionResponse);
    const textContent = extractTextParts(parts);

    // Handle function responses FIRST (Antigravity CLI sometimes sends them with role="model"!)
    if (fnResponses.length > 0) {
      for (const part of fnResponses) {
        const fr = part.functionResponse;
        const name = fr.name || 'tool';
        let id = fr.id;
        if (!id) {
          const queue = pendingIdsByName.get(name);
          id = queue && queue.length > 0 ? queue.shift() : `call_${crypto.randomBytes(8).toString('hex')}`;
        }
        const payload = fr.response !== undefined ? fr.response : fr;
        const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
        messages.push({
          role: 'tool',
          tool_call_id: id,
          name,
          content,
        });
      }
      if (textContent) {
        messages.push({ role: 'user', content: textContent });
      }
      continue;
    }

    if (turn.role === 'model' || turn.role === 'assistant') {
      const thoughtText = extractThoughtText(parts);
      const thoughtSignature = extractThoughtSignature(parts);
      const msg = {
        role: 'assistant',
        content: textContent || null,
      };
      if (thoughtText) {
        msg.reasoning_text = thoughtText;
      }
      if (thoughtSignature) {
        msg.reasoning_opaque = thoughtSignature;
      }
      if (fnCalls.length > 0) {
        msg.tool_calls = fnCalls.map((part) => {
          const fc = part.functionCall;
          const id = fc.id || `call_${crypto.randomBytes(8).toString('hex')}`;
          const name = fc.name || 'tool';
          if (!pendingIdsByName.has(name)) pendingIdsByName.set(name, []);
          pendingIdsByName.get(name).push(id);
          return {
            id,
            type: 'function',
            function: {
              name,
              arguments: JSON.stringify(fc.args ?? {}),
            },
          };
        });
      }
      messages.push(msg);
    } else {
      messages.push({
        role: 'user',
        content: textContent || '',
      });
    }
  }

  // Convert Gemini tool declarations -> OpenAI tools
  const tools = [];
  for (const toolGroup of optionalArray(geminiBody?.tools, 'tools')) {
    const decls = optionalArray(toolGroup?.functionDeclarations ?? toolGroup?.function_declarations, 'tools[].functionDeclarations');
    for (const fn of decls) {
      if (!fn?.name) continue;
      tools.push({
        type: 'function',
        function: {
          name: fn.name,
          description: fn.description || '',
          parameters: sanitizeGeminiSchema(fn.parameters || fn.parametersJsonSchema),
        },
      });
    }
  }

  const out = {
    model,
    messages,
    stream: Boolean(stream),
  };

  if (stream) {
    out.stream_options = { include_usage: true };
  }
  if (tools.length > 0) {
    out.tools = tools;
  }

  const genCfg = geminiBody?.generationConfig || geminiBody?.generation_config || {};
  if (typeof genCfg.temperature === 'number') out.temperature = genCfg.temperature;
  if (typeof genCfg.topP === 'number') out.top_p = genCfg.topP;
  if (typeof genCfg.maxOutputTokens === 'number') out.max_tokens = genCfg.maxOutputTokens;
  if (Array.isArray(genCfg.stopSequences) && genCfg.stopSequences.length > 0) {
    out.stop = genCfg.stopSequences;
  }

  // Forward Gemini thinkingLevel as OpenAI reasoning_effort with allowed_openai_params so LiteLLM
  // passes it through to copilot-api instead of rejecting with 400 UnsupportedParamsError.
  const thinkCfg = genCfg.thinkingConfig || genCfg.thinking_config;
  const mappedEffort = normalizeGeminiReasoningEffort(thinkCfg?.thinkingLevel || thinkCfg?.thinking_level, model);
  if (mappedEffort) {
    out.reasoning_effort = mappedEffort;
    out.allowed_openai_params = ['reasoning_effort'];
  }

  return out;
}

function parseToolArgs(raw, name) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Upstream returned unparsable arguments for tool "${name}".`);
  }
}

const GEMINI_ERROR_STATUS = { 400: 'INVALID_ARGUMENT', 429: 'RESOURCE_EXHAUSTED', 503: 'UNAVAILABLE' };

function upstreamErrorMessage(error) {
  if (typeof error === 'string') return error;
  return typeof error?.message === 'string' ? error.message : JSON.stringify(error);
}

// Gemini's in-stream error shape, so a failed turn is never read as a completed one.
function geminiErrorChunk(message, rawCode) {
  const n = Number(rawCode);
  const code = Number.isInteger(n) && n >= 400 && n <= 599 ? n : 502;
  return `data: ${JSON.stringify({ error: { code, message, status: GEMINI_ERROR_STATUS[code] ?? 'INTERNAL' } })}\n\n`;
}

function mapFinishReason(reason) {
  if (reason === 'length') return 'MAX_TOKENS';
  if (reason === 'content_filter') return 'SAFETY';
  return 'STOP';
}

function openAIUsageToGeminiMetadata(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const promptTokenCount = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const cachedContentTokenCount =
    Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens ?? 0) || 0;
  const thoughtsTokenCount =
    Number(usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokenCount = Number(usage.total_tokens ?? promptTokenCount + completionTokens) || 0;

  return {
    promptTokenCount,
    candidatesTokenCount: Math.max(0, completionTokens - thoughtsTokenCount),
    ...(thoughtsTokenCount > 0 ? { thoughtsTokenCount } : {}),
    ...(cachedContentTokenCount > 0 ? { cachedContentTokenCount } : {}),
    totalTokenCount,
  };
}

/**
 * Convert a non-streaming OpenAI Chat Completions JSON response into a Gemini generateContent JSON response.
 */
export function openAIChatToGeminiResponse(openaiResp) {
  if (openaiResp?.error) throw new Error(upstreamErrorMessage(openaiResp.error));
  const choice = openaiResp?.choices?.[0];
  const msg = choice?.message || {};
  const reasoning = extractOpenAIReasoning(msg);
  const parts = [];

  if (reasoning.text) {
    parts.push({ text: reasoning.text, thought: true });
  }

  let lastVisibleTextPart = null;
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    lastVisibleTextPart = { text: msg.content };
    parts.push(lastVisibleTextPart);
  }

  let firstFnCallPart = null;
  for (const tc of msg.tool_calls || []) {
    const name = tc.function?.name || 'tool';
    const fnPart = {
      functionCall: {
        ...(tc.id ? { id: tc.id } : {}),
        name,
        args: parseToolArgs(tc.function?.arguments, name),
      },
    };
    if (!firstFnCallPart) firstFnCallPart = fnPart;
    parts.push(fnPart);
  }

  if (reasoning.opaque) {
    if (firstFnCallPart) {
      firstFnCallPart.thoughtSignature = reasoning.opaque;
    } else if (lastVisibleTextPart) {
      lastVisibleTextPart.thoughtSignature = reasoning.opaque;
    } else if (parts.length > 0) {
      parts[parts.length - 1].thoughtSignature = reasoning.opaque;
    } else {
      parts.push({ text: '', thoughtSignature: reasoning.opaque });
    }
  }

  const usageMetadata = openAIUsageToGeminiMetadata(openaiResp?.usage);

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason: mapFinishReason(choice?.finish_reason),
        index: 0,
      },
    ],
    ...(usageMetadata ? { usageMetadata } : {}),
    ...(openaiResp?.model ? { modelVersion: openaiResp.model } : {}),
  };
}

/**
 * Stateful translator from OpenAI Chat Completions SSE chunks -> Gemini streamGenerateContent SSE chunks.
 * Buffers tool_call argument deltas until the turn completes so each Gemini functionCall part has valid JSON args.
 */
export function createOpenAISseToGeminiSseTranslator() {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let failed = false;
  let sawDone = false;
  let finishReason = null;
  let modelVersion = null;
  let lastUsage = null;
  let reasoningOpaque = '';
  const toolCalls = new Map(); // index -> { id, name, argsStr }

  function emitSse(obj) {
    return `data: ${JSON.stringify(obj)}\n\n`;
  }

  function fail(message, code) {
    if (failed) return '';
    failed = true;
    return geminiErrorChunk(message, code);
  }

  function processLine(line, outChunks) {
    if (failed) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const dataStr = trimmed.slice(5).trim();
    if (dataStr === '[DONE]') sawDone = true;
    if (!dataStr || dataStr === '[DONE]') return;

    let ev;
    try {
      ev = JSON.parse(dataStr);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object') return;
    if (ev.error) {
      outChunks.push(fail(upstreamErrorMessage(ev.error), ev.error?.code));
      return;
    }

    if (typeof ev.model === 'string' && ev.model) {
      modelVersion = ev.model;
    }
    if (ev.usage) {
      lastUsage = ev.usage;
    }

    const choice = ev?.choices?.[0];
    if (!choice) return;

    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta || {};
    const reasoning = extractOpenAIReasoning(delta);
    if (reasoning.text) {
      outChunks.push(
        emitSse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: reasoning.text, thought: true }],
              },
              index: 0,
            },
          ],
          ...(modelVersion ? { modelVersion } : {}),
        })
      );
    }
    if (reasoning.opaque && reasoning.opaque !== reasoningOpaque) {
      reasoningOpaque += reasoning.opaque;
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      outChunks.push(
        emitSse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: delta.content }],
              },
              index: 0,
            },
          ],
          ...(modelVersion ? { modelVersion } : {}),
        })
      );
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        if (!toolCalls.has(idx)) {
          toolCalls.set(idx, {
            id: tc.id || `call_${crypto.randomBytes(8).toString('hex')}`,
            name: tc.function?.name || '',
            argsStr: '',
          });
        }
        const entry = toolCalls.get(idx);
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name = tc.function.name;
        if (typeof tc.function?.arguments === 'string') {
          entry.argsStr += tc.function.arguments;
        }
      }
    }
  }

  return {
    push(chunk) {
      const outChunks = [];
      buffer += decoder.write(chunk);
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        processLine(line, outChunks);
      }
      return outChunks.join('');
    },

    finish() {
      const outChunks = [];
      buffer += decoder.end();
      if (buffer.trim()) {
        processLine(buffer, outChunks);
        buffer = '';
      }
      if (failed) return outChunks.join('');
      if (!finishReason && !sawDone) return outChunks.join('') + fail('Upstream stream ended before completion.');

      const finalParts = [];
      for (const [, tc] of Array.from(toolCalls.entries()).sort((a, b) => a[0] - b[0])) {
        let args;
        try {
          args = parseToolArgs(tc.argsStr, tc.name || 'tool');
        } catch (err) {
          return outChunks.join('') + fail(err.message);
        }
        finalParts.push({
          functionCall: {
            id: tc.id,
            name: tc.name || 'tool',
            args,
          },
        });
      }

      if (reasoningOpaque) {
        if (finalParts.length > 0) {
          finalParts[0].thoughtSignature = reasoningOpaque;
        } else {
          finalParts.push({ text: '', thoughtSignature: reasoningOpaque });
        }
      }

      const usageMetadata = openAIUsageToGeminiMetadata(lastUsage);
      outChunks.push(
        emitSse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: finalParts,
              },
              finishReason: mapFinishReason(finishReason),
              index: 0,
            },
          ],
          ...(usageMetadata ? { usageMetadata } : {}),
          ...(modelVersion ? { modelVersion } : {}),
        })
      );

      return outChunks.join('');
    },

    // Ends a stream the upstream broke off; empty if an error was already sent.
    fail(message) {
      return fail(message);
    },
  };
}
