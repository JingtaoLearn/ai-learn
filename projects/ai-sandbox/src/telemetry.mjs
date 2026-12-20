import { StringDecoder } from 'node:string_decoder';

/**
 * Protocol-aware telemetry extractor for LiteLLM inference requests and responses.
 * Supports OpenAI Responses (/v1/responses), OpenAI Chat Completions (/v1/chat/completions),
 * and Anthropic Messages (/v1/messages) in both streaming (SSE) and non-streaming JSON modes.
 */

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function createEmptyUsage() {
  return {
    inputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

export function addUsage(target, delta) {
  if (!delta) return target;
  target.inputTokens += delta.inputTokens || 0;
  target.uncachedInputTokens += delta.uncachedInputTokens || 0;
  target.cacheReadTokens += delta.cacheReadTokens || 0;
  target.cacheWriteTokens += delta.cacheWriteTokens || 0;
  target.outputTokens += delta.outputTokens || 0;
  target.reasoningTokens += delta.reasoningTokens || 0;
  target.totalTokens += delta.totalTokens || 0;
  return target;
}

export function computeCacheHitRate(usage) {
  if (!usage || !usage.inputTokens) return 0;
  return Number(((usage.cacheReadTokens / usage.inputTokens) * 100).toFixed(2));
}

/**
 * Extract effective reasoning effort requested by a CLI from the outgoing JSON body.
 */
export function extractRequestEffort(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object') return null;

  // OpenAI Responses API: { reasoning: { effort: "max" } }
  if (typeof parsedBody?.reasoning?.effort === 'string' && parsedBody.reasoning.effort.trim()) {
    return parsedBody.reasoning.effort.trim();
  }
  // OpenAI Chat Completions API: { reasoning_effort: "high" }
  if (typeof parsedBody?.reasoning_effort === 'string' && parsedBody.reasoning_effort.trim()) {
    return parsedBody.reasoning_effort.trim();
  }
  // Anthropic Messages API: { output_config: { effort: "high" } }
  if (typeof parsedBody?.output_config?.effort === 'string' && parsedBody.output_config.effort.trim()) {
    return parsedBody.output_config.effort.trim();
  }
  // Anthropic extended thinking: { thinking: { type: "enabled"|"adaptive", budget_tokens: N } }
  if (parsedBody?.thinking && typeof parsedBody.thinking === 'object') {
    if (parsedBody.thinking.type === 'disabled') return 'none';
    if (parsedBody.thinking.budget_tokens) {
      return `budget:${parsedBody.thinking.budget_tokens}`;
    }
    if (typeof parsedBody.thinking.type === 'string') {
      return parsedBody.thinking.type;
    }
  }
  // Google Gemini native API: { generationConfig: { thinkingConfig: { thinkingLevel: "LOW" | thinkingBudget: N } } }
  const gThink = parsedBody?.generationConfig?.thinkingConfig;
  if (gThink && typeof gThink === 'object') {
    if (typeof gThink.thinkingLevel === 'string' && gThink.thinkingLevel.trim()) {
      return gThink.thinkingLevel.trim().toLowerCase();
    }
    if (typeof gThink.thinkingBudget === 'number') {
      return gThink.thinkingBudget === 0 ? 'none' : `budget:${gThink.thinkingBudget}`;
    }
  }
  return null;
}

/**
 * Reasoning tokens as a usage object reports them, or undefined when it carries no such count.
 * LiteLLM's Anthropic-format usage has none: its output_tokens include the reasoning.
 */
export function reportedReasoningTokens(raw) {
  const value = raw?.output_tokens_details?.reasoning_tokens
    ?? raw?.completion_tokens_details?.reasoning_tokens
    ?? raw?.reasoning_tokens;
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Normalize an OpenAI Responses or Chat Completions usage object.
 * OpenAI reports `input_tokens`/`prompt_tokens` INCLUSIVE of cached & cache_write tokens.
 */
export function normalizeOpenAIUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hasAny =
    raw.input_tokens !== undefined ||
    raw.prompt_tokens !== undefined ||
    raw.output_tokens !== undefined ||
    raw.completion_tokens !== undefined;
  if (!hasAny) return null;

  const inputTokens = toInt(raw.input_tokens ?? raw.prompt_tokens);
  const outputTokens = toInt(raw.output_tokens ?? raw.completion_tokens);

  const inDetails = raw.input_tokens_details || raw.prompt_tokens_details || {};

  const cacheReadTokens = toInt(
    inDetails.cached_tokens ?? raw.cache_read_input_tokens ?? raw.cached_tokens
  );
  const cacheWriteTokens = toInt(
    inDetails.cache_write_tokens ?? raw.cache_creation_input_tokens
  );
  const reasoningTokens = toInt(reportedReasoningTokens(raw));

  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  const totalTokens = toInt(raw.total_tokens) || inputTokens + outputTokens;

  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

/**
 * Normalize an Anthropic Messages usage object (combined message_start + message_delta).
 * Anthropic reports `input_tokens` as UN-CACHED input tokens, separate from cache read/creation.
 */
export function normalizeAnthropicUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uncachedInputTokens = toInt(raw.input_tokens);
  const cacheReadTokens = toInt(raw.cache_read_input_tokens);
  const cacheWriteTokens = toInt(raw.cache_creation_input_tokens);
  const outputTokens = toInt(raw.output_tokens);
  const reasoningTokens = toInt(reportedReasoningTokens(raw));

  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = inputTokens + outputTokens;
  if (totalTokens === 0 && outputTokens === 0 && inputTokens === 0) return null;

  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

/**
 * Normalize a Google Gemini native usageMetadata object.
 * Google reports promptTokenCount inclusive of cachedContentTokenCount;
 * thoughtsTokenCount bills at the output token rate alongside candidatesTokenCount.
 */
export function normalizeGeminiUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = toInt(raw.promptTokenCount);
  const cacheReadTokens = toInt(raw.cachedContentTokenCount);
  const candidatesTokens = toInt(raw.candidatesTokenCount);
  const reasoningTokens = toInt(raw.thoughtsTokenCount);
  const totalTokensRaw = toInt(raw.totalTokenCount);

  if (inputTokens === 0 && candidatesTokens === 0 && reasoningTokens === 0 && totalTokensRaw === 0) {
    return null;
  }

  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens);
  // Google bills thoughtsTokenCount as output tokens; if totalTokenCount >= input + candidates + thoughts,
  // candidatesTokenCount excludes thoughts, so outputTokens = candidates + thoughts.
  const outputTokens =
    totalTokensRaw >= inputTokens + candidatesTokens + reasoningTokens && reasoningTokens > 0
      ? candidatesTokens + reasoningTokens
      : Math.max(candidatesTokens, reasoningTokens);
  const totalTokens = totalTokensRaw || inputTokens + outputTokens;

  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

/**
 * Create a lightweight observer that taps upstream response chunks without adding latency.
 */
export function createResponseTelemetryTap({ pathname = '', contentType = '', requireCompleteUsage = false } = {}) {
  const isAnthropic = pathname.endsWith('/messages');
  const isGemini = /^\/v1(?:beta)?\/models\/[^/:]+:(?:streamGenerateContent|generateContent|countTokens)$/.test(pathname);
  const isSse = contentType.toLowerCase().includes('text/event-stream');

  let sseBuffer = '';
  const decoder = new StringDecoder('utf8');
  const jsonChunks = [];
  let jsonBytes = 0;
  const MAX_JSON_TAP_BYTES = 4 * 1024 * 1024; // 4 MB cap for non-streaming JSON inspection

  let responseModel = null;
  let responseEffort = null;
  let openAiUsage = null;
  let geminiUsage = null;
  const anthropicAccum = {
    input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
  };
  let sawAnthropicUsage = false;
  let openAiReasoning = false;
  let anthropicReasoning = false;
  let hasInput = false;
  let hasOutput = false;
  let hasFinalUsage = false;
  let lastEventType = null;
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

  function inspectOpenAIUsage(raw) {
    const parsed = normalizeOpenAIUsage(raw);
    if (!parsed) return;
    openAiUsage = parsed;
    openAiReasoning = reportedReasoningTokens(raw) !== undefined;
    hasInput = isCount(raw.input_tokens ?? raw.prompt_tokens);
    hasOutput = isCount(raw.output_tokens ?? raw.completion_tokens);
  }

  function inspectEventPayload(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.type === 'string') lastEventType = ev.type;

    // 1. OpenAI Responses API events: response.created / response.completed / response.incomplete
    if (ev.response && typeof ev.response === 'object') {
      if (typeof ev.response.model === 'string' && ev.response.model) {
        responseModel = ev.response.model;
      }
      if (typeof ev.response?.reasoning?.effort === 'string' && ev.response.reasoning.effort) {
        responseEffort = ev.response.reasoning.effort;
      }
      if (ev.response.usage) {
        inspectOpenAIUsage(ev.response.usage);
        // A failed response that still reports usage was billed for it.
        if (ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') {
          hasFinalUsage = hasInput && hasOutput;
        }
      }
    }

    // 2. OpenAI Chat Completions chunk or full response
    if (!isAnthropic && !isGemini && typeof ev.model === 'string' && ev.model) {
      responseModel = ev.model;
    }
    if (!isAnthropic && !isGemini && ev.usage) {
      inspectOpenAIUsage(ev.usage);
      if (ev.choices?.length === 0) hasFinalUsage = hasInput && hasOutput;
    }

    // 2b. Google Gemini native response / SSE chunk
    if (isGemini) {
      if (typeof ev.modelVersion === 'string' && ev.modelVersion) {
        responseModel = ev.modelVersion;
      }
      if (ev.usageMetadata) {
        const parsed = normalizeGeminiUsage(ev.usageMetadata);
        if (parsed) geminiUsage = parsed;
      }
    }

    // 3. Anthropic Messages API events: message_start, message_delta, or non-stream message
    if (isAnthropic) {
      const reasoning = reportedReasoningTokens(ev.usage) ?? reportedReasoningTokens(ev.message?.usage);
      if (reasoning !== undefined) {
        anthropicAccum.reasoning_tokens = Math.max(anthropicAccum.reasoning_tokens ?? 0, reasoning);
        anthropicReasoning = true;
      }
      if (ev.type === 'message_start' && ev.message) {
        if (typeof ev.message.model === 'string' && ev.message.model) {
          responseModel = ev.message.model;
        }
        if (ev.message.usage) {
          sawAnthropicUsage = true;
          hasInput = isCount(ev.message.usage.input_tokens);
          anthropicAccum.input_tokens = Math.max(anthropicAccum.input_tokens, toInt(ev.message.usage.input_tokens));
          anthropicAccum.cache_read_input_tokens = Math.max(
            anthropicAccum.cache_read_input_tokens,
            toInt(ev.message.usage.cache_read_input_tokens)
          );
          anthropicAccum.cache_creation_input_tokens = Math.max(
            anthropicAccum.cache_creation_input_tokens,
            toInt(ev.message.usage.cache_creation_input_tokens)
          );
          anthropicAccum.output_tokens = Math.max(anthropicAccum.output_tokens, toInt(ev.message.usage.output_tokens));
        }
      } else if (ev.type === 'message_delta' && ev.usage) {
        sawAnthropicUsage = true;
        hasInput ||= isCount(ev.usage.input_tokens);
        hasOutput ||= isCount(ev.usage.output_tokens);
        if (ev.usage.input_tokens !== undefined) {
          anthropicAccum.input_tokens = Math.max(anthropicAccum.input_tokens, toInt(ev.usage.input_tokens));
        }
        if (ev.usage.cache_read_input_tokens !== undefined) {
          anthropicAccum.cache_read_input_tokens = Math.max(
            anthropicAccum.cache_read_input_tokens,
            toInt(ev.usage.cache_read_input_tokens)
          );
        }
        if (ev.usage.cache_creation_input_tokens !== undefined) {
          anthropicAccum.cache_creation_input_tokens = Math.max(
            anthropicAccum.cache_creation_input_tokens,
            toInt(ev.usage.cache_creation_input_tokens)
          );
        }
        if (ev.usage.output_tokens !== undefined) {
          anthropicAccum.output_tokens = Math.max(anthropicAccum.output_tokens, toInt(ev.usage.output_tokens));
        }
      } else if (ev.type === 'message_stop') {
        hasFinalUsage = hasInput && hasOutput;
      } else if (ev.type === 'message' && ev.usage) {
        sawAnthropicUsage = true;
        hasInput = isCount(ev.usage.input_tokens);
        hasOutput = isCount(ev.usage.output_tokens);
        if (typeof ev.model === 'string' && ev.model) responseModel = ev.model;
        anthropicAccum.input_tokens = toInt(ev.usage.input_tokens);
        anthropicAccum.cache_read_input_tokens = toInt(ev.usage.cache_read_input_tokens);
        anthropicAccum.cache_creation_input_tokens = toInt(ev.usage.cache_creation_input_tokens);
        anthropicAccum.output_tokens = toInt(ev.usage.output_tokens);
      }
    }
  }

  function processSseLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      if (!isAnthropic && !isGemini) hasFinalUsage = hasInput && hasOutput;
      return;
    }
    try {
      inspectEventPayload(JSON.parse(dataStr));
    } catch {
      // Ignore partial/malformed SSE frames
    }
  }

  return {
    get hasFinalUsage() { return hasFinalUsage; },
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      if (isSse) {
        sseBuffer += decoder.write(chunk);
        let idx;
        while ((idx = sseBuffer.indexOf('\n')) !== -1) {
          const line = sseBuffer.slice(0, idx);
          sseBuffer = sseBuffer.slice(idx + 1);
          processSseLine(line);
        }
      } else if (jsonBytes < MAX_JSON_TAP_BYTES) {
        jsonChunks.push(chunk);
        jsonBytes += chunk.length;
      }
    },

    finish() {
      if (isSse) {
        sseBuffer += decoder.end();
        if (sseBuffer.trim()) {
          processSseLine(sseBuffer);
          sseBuffer = '';
        }
      } else if (jsonChunks.length > 0) {
        try {
          const parsed = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));
          // Handle non-streaming Responses API top-level { model, reasoning, usage }
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.model === 'string' && parsed.model) {
              responseModel = parsed.model;
            }
            if (typeof parsed?.reasoning?.effort === 'string' && parsed.reasoning.effort) {
              responseEffort = parsed.reasoning.effort;
            }
            inspectEventPayload(parsed);
          }
        } catch {
          // Ignore non-JSON bodies
        }
      }

      const usage = isAnthropic
        ? (sawAnthropicUsage ? normalizeAnthropicUsage(anthropicAccum) : null)
        : isGemini
          ? geminiUsage
          : openAiUsage;

      return {
        responseModel,
        responseEffort,
        terminalEvent: lastEventType,
        usage: usage || createEmptyUsage(),
        // Normalization fills missing fields with zero for display, not for billing.
        hasUsage: Boolean(usage) && (!requireCompleteUsage || (hasInput && hasOutput && usage.totalTokens > 0)),
        // Whether usage.reasoningTokens is a count from the provider, not a zero filled in for a missing one.
        // Gemini omits a zero thoughtsTokenCount.
        reasoningReported: Boolean(usage) && (isGemini || (isAnthropic ? anthropicReasoning : openAiReasoning)),
      };
    },
  };
}

/**
 * Format a concise human-readable telemetry summary for CLI output.
 */
export function formatRunTelemetry(summary) {
  const u = summary.usage || createEmptyUsage();
  const c = summary.cost || { totalUsd: 0, source: 'unavailable' };
  const models = (summary.modelsUsed?.length ? summary.modelsUsed : [summary.model]).join(', ');
  const efforts = summary.effortsObserved?.length
    ? summary.effortsObserved.join(', ')
    : (summary.reasoningEffort || 'default');
  const sec = (summary.durationMs / 1000).toFixed(1);
  const costStr = c.source === 'unavailable' ? 'n/a' : `$${c.totalUsd.toFixed(6)}`;
  const reasoning = u.reasoningTokens === null ? 'not reported' : u.reasoningTokens.toLocaleString('en-US');

  return [
    `[ai-sandbox] Run Summary (${summary.cli} | exit=${summary.exitCode} | ${sec}s)`,
    `  Models:  ${models} | Effort: ${efforts} | Requests: ${summary.proxy?.allowedRequests ?? 0}`,
    `  Tokens:  in=${u.inputTokens.toLocaleString('en-US')} (uncached=${u.uncachedInputTokens.toLocaleString('en-US')}, cache_read=${u.cacheReadTokens.toLocaleString('en-US')}, cache_write=${u.cacheWriteTokens.toLocaleString('en-US')}, cache_hit=${u.cacheHitRate ?? 0}%) | out=${u.outputTokens.toLocaleString('en-US')} (reasoning=${reasoning}) | total=${u.totalTokens.toLocaleString('en-US')}`,
    `  Cost:    ${costStr} (source=${c.source}) | Blocked: auth=${summary.proxy?.blockedAuthRequests ?? 0}, path=${summary.proxy?.blockedPathRequests ?? 0}, model=${summary.proxy?.blockedModelRequests ?? 0}`,
  ].join('\n');
}
