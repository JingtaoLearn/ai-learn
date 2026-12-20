import { resolveLiteLLMConfig } from './config.mjs';

/**
 * Classify a LiteLLM model ID by protocol compatibility based on observed routing conventions.
 */
export function classifyModel(id) {
  if (/embed|embedding/i.test(id)) {
    return { kind: 'embedding', clis: [], wireApi: 'embeddings' };
  }
  if (/tts|transcribe|whisper|diarize/i.test(id)) {
    return { kind: 'audio', clis: [], wireApi: 'audio' };
  }
  if (id.endsWith('-chat')) {
    return {
      kind: 'chat',
      clis: ['copilot', 'pi', 'claude', 'grok'],
      wireApi: 'completions',
    };
  }
  if (id.includes('gemini')) {
    return {
      kind: 'universal',
      clis: ['claude', 'codex', 'copilot', 'pi', 'antigravity', 'grok'],
      wireApi: 'responses',
    };
  }
  return {
    kind: 'responses',
    clis: ['claude', 'codex', 'copilot', 'pi', 'grok'],
    wireApi: 'responses',
  };
}

/**
 * Fetch available models directly from the host's configured LiteLLM endpoint.
 */
export async function listModels(options = {}) {
  const { baseUrl, apiKey } = resolveLiteLLMConfig(options);
  const res = await fetch(`${baseUrl}/v1/models`, {
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Failed to fetch models from ${baseUrl}/v1/models (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  const data = await res.json();
  const ids = Array.isArray(data?.data)
    ? data.data.map((m) => m.id).filter(Boolean).sort()
    : [];

  return ids.map((id) => ({
    id,
    ...classifyModel(id),
  }));
}
