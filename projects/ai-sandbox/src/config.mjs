import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { TRANSCRIPT_MAX_BYTES } from './transcript.mjs';
import { piProfile } from './pi-profiles.mjs';
import { normalizeSkills } from './skills.mjs';

export const SUPPORTED_CLIS = Object.freeze(['claude', 'codex', 'copilot', 'pi', 'antigravity', 'grok']);
export const MESSAGES_CLIS = Object.freeze(['claude', 'copilot', 'pi']);
// CLIs whose adapters continue a saved session; the others restart from the workspace.
export const RESUMABLE_CLIS = Object.freeze(['claude', 'codex', 'copilot', 'pi']);
export const SUPPORTED_NETWORKS = Object.freeze(['open', 'llm-only']);
export const SUPPORTED_WIRE_APIS = Object.freeze(['auto', 'responses', 'completions', 'messages', 'gemini']);
// What a writer can add past a disk limit is what it writes between two checks.
const DISK_POLL_MS = 5_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * Resolve LiteLLM base URL and API key from options or host environment.
 * Real credentials are kept strictly on the host and NEVER forwarded into containers.
 */
export function resolveLiteLLMConfig(options = {}, env = process.env) {
  const rawBaseUrl =
    options.litellmBaseUrl ||
    env.LITELLM_BASE_URL ||
    env.S_LITELLM_API_URL ||
    '';
  const apiKey =
    options.litellmApiKey ||
    env.LITELLM_API_KEY ||
    env.S_LITELLM_API_KEY ||
    '';

  const baseUrl = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(
      'Missing LiteLLM base URL. Set LITELLM_BASE_URL or S_LITELLM_API_URL (or pass --litellm-url).'
    );
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid LiteLLM base URL: ${baseUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`LiteLLM base URL must use http or https: ${baseUrl}`);
  }
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'Missing LiteLLM API key. Set LITELLM_API_KEY or S_LITELLM_API_KEY on the host.'
    );
  }

  return {
    baseUrl,
    apiKey: apiKey.trim(),
  };
}

/**
 * Parse comma-separated or array allowedModels specification.
 * - Omitted/empty => only primary `model` is allowed.
 * - Includes "*" => all models visible to the LiteLLM key are allowed.
 * - Otherwise => explicit allowlist always including primary `model`.
 */
export function resolveAllowedModels(model, allowedModels, cli = '') {
  const primary = typeof model === 'string' ? model.trim() : '';
  if (!primary) {
    throw new Error('A primary --model is required.');
  }

  let list = [];
  if (Array.isArray(allowedModels)) {
    list = allowedModels.flatMap((item) => String(item).split(','));
  } else if (typeof allowedModels === 'string' && allowedModels.trim().length > 0) {
    list = allowedModels.split(',');
  }

  const cleaned = list.map((s) => s.trim()).filter(Boolean);
  if (cleaned.includes('*')) {
    return {
      allowAllModels: true,
      allowedModels: new Set([primary]),
      allowedList: ['*'],
    };
  }

  const set = new Set([primary, ...cleaned]);
  if (cli === 'antigravity') {
    // Antigravity CLI strips provider prefix (e.g. github-copilot/gemini-4-neon -> gemini-4-neon) on wire paths
    for (const item of Array.from(set)) {
      const slash = item.lastIndexOf('/');
      if (slash !== -1 && slash < item.length - 1) {
        set.add(item.slice(slash + 1));
      }
    }
  }
  return {
    allowAllModels: false,
    allowedModels: set,
    allowedList: Array.from(set),
  };
}

/**
 * Resolve Docker image name for a CLI.
 */
export function resolveImageName(cli, options = {}, env = process.env) {
  if (!SUPPORTED_CLIS.includes(cli)) {
    throw new Error(`Unsupported CLI "${cli}". Supported: ${SUPPORTED_CLIS.join(', ')}`);
  }
  if (options.image) {
    return options.image;
  }
  const prefix = (options.imagePrefix ?? env.AI_SANDBOX_IMAGE_PREFIX ?? '').trim().replace(/\/+$/, '');
  const tag = (options.imageTag ?? env.AI_SANDBOX_IMAGE_TAG ?? 'latest').trim() || 'latest';
  const baseName = `ai-sandbox-${cli}:${tag}`;
  return prefix ? `${prefix}/${baseName}` : baseName;
}

/**
 * Infer recommended OpenAI wire API for a model ID on LiteLLM.
 */
export function inferWireApi(cli, model, override = 'auto') {
  if (override && override !== 'auto') {
    if (!SUPPORTED_WIRE_APIS.includes(override)) {
      throw new Error(`Unsupported wire API "${override}". Supported: ${SUPPORTED_WIRE_APIS.join(', ')}`);
    }
    return override;
  }
  if (cli === 'claude') return 'messages';
  if (cli === 'antigravity') return 'gemini';
  if (cli === 'copilot' && model.toLowerCase().includes('gemini')) return 'completions';
  if (model.endsWith('-chat')) return 'completions';
  return 'responses';
}

function advertisedLimit(limits, key) {
  const value = limits?.[key];
  return Number.isSafeInteger(value) && value > 0 && !limits.fallback?.includes(key) ? String(value) : undefined;
}

/**
 * Environment that gives Claude Code and Copilot the model's real context and output limits.
 * Only advertised limits are passed: without one the CLI keeps its own default instead of a guess.
 * The Codex, Pi and Grok adapters write the same limits from SANDBOX_MODEL_LIMITS into their config files.
 */
export function harnessEnv(cli, limits, reasoningEffort = '') {
  const contextWindow = advertisedLimit(limits, 'contextWindow');
  const maxTokens = advertisedLimit(limits, 'maxTokens');
  const env = {};
  if (cli === 'claude') {
    if (contextWindow) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = contextWindow;
    if (maxTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = maxTokens;
    // Claude Code decides per model ID whether to send the effort, and a gateway ID is not one it knows.
    if (reasoningEffort) env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = '1';
  } else if (cli === 'copilot') {
    if (contextWindow) env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS = contextWindow;
    if (maxTokens) env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS = maxTokens;
  }
  return env;
}

function normalizeDiskLimit({ bytes, entries, intervalMs = DISK_POLL_MS, minFreeBytes = 0, freeSpacePaths = [] }) {
  if (![bytes, entries, intervalMs].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0) {
    throw new Error('Invalid diskLimit: give positive whole numbers of bytes, entries and intervalMs, and minFreeBytes of 0 or more.');
  }
  if (!Array.isArray(freeSpacePaths) || freeSpacePaths.some((p) => typeof p !== 'string' || !path.isAbsolute(p))) {
    throw new Error('Invalid diskLimit.freeSpacePaths: give absolute paths.');
  }
  // A path the floor cannot measure would leave it silently unchecked.
  for (const p of freeSpacePaths) {
    try {
      fs.statfsSync(p);
    } catch (err) {
      throw new Error(`Invalid diskLimit.freeSpacePaths: cannot read the free space of ${p} (${err.code ?? err.message}).`);
    }
  }
  return { bytes, entries, intervalMs, minFreeBytes, freeSpacePaths: [...freeSpacePaths] };
}

/**
 * Normalize and validate sandbox run options.
 */
export function normalizeRunOptions(raw = {}, env = process.env) {
  const cli = String(raw.cli || '').trim().toLowerCase();
  if (!SUPPORTED_CLIS.includes(cli)) {
    throw new Error(`Invalid --cli "${raw.cli ?? ''}". Must be one of: ${SUPPORTED_CLIS.join(', ')}`);
  }

  const model = String(raw.model || env.AI_SANDBOX_DEFAULT_MODEL || '').trim();
  if (!model) {
    throw new Error('Missing --model. Run "ai-sandbox models" to inspect available LiteLLM models.');
  }

  const allowAll = Boolean(raw.allowAll);
  const readOnly = Boolean(raw.readOnly);
  if (allowAll && readOnly) {
    throw new Error('--allow-all and --read-only cannot be enabled together.');
  }

  const network = String(raw.network || 'open').trim().toLowerCase();
  if (!SUPPORTED_NETWORKS.includes(network)) {
    throw new Error(`Invalid --network "${network}". Must be one of: ${SUPPORTED_NETWORKS.join(', ')}`);
  }

  const workspace = path.resolve(raw.workspace || process.cwd());
  if (!fs.existsSync(workspace)) {
    throw new Error(`Workspace directory does not exist: ${workspace}`);
  }
  if (!fs.statSync(workspace).isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${workspace}`);
  }

  const native = raw.messagesClient !== undefined;
  const wireApi = inferWireApi(cli, model, raw.wireApi || (native ? 'messages' : 'auto'));
  const modelPolicy = resolveAllowedModels(model, raw.allowedModels, cli);
  if (raw.harnessProfile !== undefined) {
    piProfile(raw.harnessProfile, model);
    if (cli !== 'pi' || !allowAll || network !== 'llm-only' || raw.stateDir || raw.interactive || !raw.prompt ||
        raw.extraArgs?.length || raw.passthroughArgs?.length || modelPolicy.allowAllModels ||
        modelPolicy.allowedModels.size !== 1 || /[,*]/.test(model) || wireApi === 'gemini') {
      throw new Error('A Pi profile requires a single-model, headless, llm-only Pi run with --allow-all, an ephemeral home and no extra arguments.');
    }
  }
  if (native && (typeof raw.messagesClient !== 'function' || !MESSAGES_CLIS.includes(cli) ||
      wireApi !== 'messages' || raw.litellmBaseUrl || raw.litellmApiKey ||
      modelPolicy.allowAllModels || modelPolicy.allowedModels.size !== 1)) {
    throw new Error('A native Messages run requires one model, a compatible CLI and no LiteLLM credentials.');
  }
  const messagesLimits = normalizeMessagesLimits(raw.messagesLimits, native);
  const litellm = native ? null : resolveLiteLLMConfig(raw, env);
  const image = resolveImageName(cli, raw, env);

  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => String(t).trim()).filter(Boolean)
    : typeof raw.tags === 'string' && raw.tags.trim()
      ? raw.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

  const rawTimeoutSec = raw.timeoutSec ?? raw.timeout;
  const timeoutMs = rawTimeoutSec ? Number(rawTimeoutSec) * 1000 : 0;
  if (Number.isNaN(timeoutMs) || timeoutMs < 0) {
    throw new Error(`Invalid --timeout "${rawTimeoutSec}"`);
  }

  const oomScoreAdj = raw.oomScoreAdj ?? 500;
  if (!Number.isInteger(oomScoreAdj) || oomScoreAdj < 1 || oomScoreAdj > 1000) {
    throw new Error(`Invalid oomScoreAdj "${raw.oomScoreAdj}": use 1-1000 so the host outlives a sandbox.`);
  }
  const memory = String(raw.memory || '2g');
  const maxFileSize = raw.maxFileSize ?? 0;
  if (!Number.isSafeInteger(maxFileSize) || maxFileSize < 0) {
    throw new Error(`Invalid maxFileSize "${raw.maxFileSize}": use a whole number of bytes, or 0 for no limit.`);
  }
  const diskLimit = raw.diskLimit ? normalizeDiskLimit(raw.diskLimit) : null;

  const stateDir = raw.stateDir ? path.resolve(raw.stateDir) : '';
  const historyDir = raw.historyDir ? path.resolve(raw.historyDir) : '';
  const transcriptOut = raw.transcriptOut ? path.resolve(raw.transcriptOut) : '';
  if ((historyDir || transcriptOut) && stateDir) {
    throw new Error('Session history and transcripts require an ephemeral home.');
  }
  if (historyDir) {
    fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(historyDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid session directory.');
    if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Session directory must be private.');
  }
  if (stateDir) {
    fs.mkdirSync(stateDir, { recursive: true });
    if (!fs.statSync(stateDir).isDirectory()) {
      throw new Error(`State path is not a directory: ${stateDir}`);
    }
  }
  const summaryOut = raw.summaryOut ? path.resolve(raw.summaryOut) : '';
  // Scratch session history and proxy sockets are created in the temp directory during the run.
  const skills = normalizeSkills(raw.skills, [workspace, stateDir, historyDir],
    [os.tmpdir(), transcriptOut && path.dirname(transcriptOut), summaryOut && path.dirname(summaryOut)]);

  return {
    cli,
    harnessProfile: raw.harnessProfile,
    image,
    model,
    wireApi,
    allowAll,
    readOnly,
    network,
    workspace,
    stateDir,
    historyDir,
    resumeHistory: Boolean(historyDir && raw.resumeHistory && RESUMABLE_CLIS.includes(cli)),
    transcriptOut,
    transcriptMaxBytes: Number.isSafeInteger(raw.transcriptMaxBytes) && raw.transcriptMaxBytes > 0
      ? raw.transcriptMaxBytes
      : TRANSCRIPT_MAX_BYTES,
    prompt: raw.prompt != null ? String(raw.prompt) : '',
    reasoningEffort: raw.reasoningEffort ? String(raw.reasoningEffort).trim() : '',
    extraArgs: Array.isArray(raw.extraArgs) ? raw.extraArgs.map(String) : [],
    passthroughArgs: Array.isArray(raw.passthroughArgs) ? raw.passthroughArgs.map(String) : [],
    tags,
    skills,
    memory,
    memorySwap: String(raw.memorySwap || memory),
    oomScoreAdj,
    cpus: String(raw.cpus || '2'),
    pidsLimit: String(raw.pidsLimit || '512'),
    tmpfsSize: String(raw.tmpfsSize || '1g'),
    maxFileSize,
    diskLimit,
    keepContainer: Boolean(raw.keepContainer),
    summaryOut,
    interactive: raw.interactive !== undefined ? Boolean(raw.interactive) : !raw.prompt,
    timeoutMs,
    captureOutput: Boolean(raw.captureOutput),
    quiet: Boolean(raw.quiet),
    ...modelPolicy,
    litellm,
    messagesLimits,
  };
}

// The Messages client's advertised limits stand in for LiteLLM /model/info on the native route.
function normalizeMessagesLimits(limits, native) {
  if (limits === undefined) return null;
  if (!native || !limits || typeof limits !== 'object' || !Object.keys(limits).length ||
      Object.entries(limits).some(([key, value]) =>
        !['maxInputTokens', 'maxOutputTokens'].includes(key) || !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error('messagesLimits needs a native Messages run and positive whole maxInputTokens or maxOutputTokens.');
  }
  return { ...limits };
}
