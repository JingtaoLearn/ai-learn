/**
 * Live model pricing discovery and token cost calculation using LiteLLM's /model/info endpoint.
 */

function toFiniteNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Normalize LiteLLM /model/info JSON into a map keyed by model_name.
 */
export function parseLiteLLMModelInfo(payload) {
  const table = new Map();
  const list = Array.isArray(payload?.data) ? payload.data : [];

  for (const item of list) {
    const name = typeof item?.model_name === 'string' ? item.model_name.trim() : '';
    const info = item?.model_info;
    if (!name || !info || typeof info !== 'object') continue;

    const inputCostPerToken = toFiniteNumber(info.input_cost_per_token);
    const outputCostPerToken = toFiniteNumber(info.output_cost_per_token);
    const hasPrice = inputCostPerToken !== null && outputCostPerToken !== null;
    const maxInputTokens = toFiniteNumber(info.max_input_tokens);
    const maxOutputTokens = toFiniteNumber(info.max_output_tokens) ?? toFiniteNumber(info.max_tokens);
    if (!hasPrice && !(maxInputTokens > 0) && !(maxOutputTokens > 0)) continue;

    const prev = table.get(name);
    const cacheReadCostPerToken = hasPrice
      ? toFiniteNumber(info.cache_read_input_token_cost) ?? inputCostPerToken
      : prev?.cacheReadCostPerToken ?? null;
    const cacheWriteCostPerToken = hasPrice
      ? toFiniteNumber(info.cache_creation_input_token_cost) ?? inputCostPerToken
      : prev?.cacheWriteCostPerToken ?? null;

    table.set(name, {
      inputCostPerToken: hasPrice ? inputCostPerToken : prev?.inputCostPerToken ?? null,
      outputCostPerToken: hasPrice ? outputCostPerToken : prev?.outputCostPerToken ?? null,
      cacheReadCostPerToken,
      cacheWriteCostPerToken,
      maxInputTokens: maxInputTokens > 0 ? maxInputTokens : prev?.maxInputTokens ?? null,
      maxOutputTokens: maxOutputTokens > 0 ? maxOutputTokens : prev?.maxOutputTokens ?? null,
    });
  }

  return table;
}

/**
 * Fetch pricing table from host-side LiteLLM /model/info.
 * Never throws on failure; returns empty Map if gateway does not expose /model/info.
 */
export async function fetchLiteLLMPricing(baseUrl, apiKey, { timeoutMs = 10_000 } = {}) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/model/info`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return new Map();
    const data = await res.json();
    return parseLiteLLMModelInfo(data);
  } catch {
    return new Map();
  }
}

/**
 * Resolve pricing entry by requested or response model name (with prefix fallback).
 */
export function lookupModelPricing(pricingMap, ...candidates) {
  if (!pricingMap || pricingMap.size === 0) return null;
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name) continue;
    if (pricingMap.has(name)) return pricingMap.get(name);
    const slashIdx = name.indexOf('/');
    if (slashIdx !== -1) {
      const stripped = name.slice(slashIdx + 1);
      if (pricingMap.has(stripped)) return pricingMap.get(stripped);
    }
  }
  return null;
}

export const FALLBACK_CONTEXT_WINDOW = 1_000_000;
export const FALLBACK_MAX_TOKENS = 65_536;

/**
 * Per-model context and output limits for the sandbox CLI, from the advertised /model/info values.
 * `fallback` lists the limits that were not advertised and use a default instead.
 */
export function resolveModelLimits(pricingMap, modelIds) {
  const limits = {};
  for (const id of new Set(modelIds)) {
    if (!id || id === '*') continue;
    const info = lookupModelPricing(pricingMap, id);
    const fallback = [];
    let contextWindow = info?.maxInputTokens;
    if (!(contextWindow > 0)) {
      contextWindow = FALLBACK_CONTEXT_WINDOW;
      fallback.push('contextWindow');
    }
    let maxTokens = info?.maxOutputTokens;
    if (!(maxTokens > 0)) {
      // A guessed output budget must never exceed the advertised context.
      maxTokens = Math.min(FALLBACK_MAX_TOKENS, contextWindow);
      fallback.push('maxTokens');
    }
    limits[id] = { contextWindow, maxTokens, fallback };
  }
  return limits;
}

/**
 * Compute USD breakdown for a normalized token usage record.
 */
export function calculateTokenCost(usage, pricing) {
  if (!usage || !pricing || pricing.inputCostPerToken === null || pricing.outputCostPerToken === null) {
    return {
      inputUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      outputUsd: 0,
      totalUsd: 0,
      available: false,
    };
  }

  const inputUsd = (usage.uncachedInputTokens || 0) * pricing.inputCostPerToken;
  const cacheReadUsd = (usage.cacheReadTokens || 0) * pricing.cacheReadCostPerToken;
  const cacheWriteUsd = (usage.cacheWriteTokens || 0) * pricing.cacheWriteCostPerToken;
  const outputUsd = (usage.outputTokens || 0) * pricing.outputCostPerToken;
  const totalUsd = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;

  return {
    inputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    outputUsd,
    totalUsd,
    available: true,
  };
}
