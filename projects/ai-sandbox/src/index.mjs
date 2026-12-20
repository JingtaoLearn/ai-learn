import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  PROJECT_ROOT,
  MESSAGES_CLIS,
  SUPPORTED_CLIS,
  normalizeRunOptions,
  resolveImageName,
  resolveLiteLLMConfig,
} from './config.mjs';
import { startLlmProxy } from './proxy.mjs';
import { listModels } from './models.mjs';
import { resolveModelLimits } from './pricing.mjs';
import { formatRunTelemetry } from './telemetry.mjs';
import {
  buildDockerRunArgs,
  buildDockerRunEnv,
  dockerImageExists,
  executeDockerRun,
  resolveProxyBinding,
} from './docker.mjs';

export {
  MESSAGES_CLIS,
  SUPPORTED_CLIS,
  normalizeRunOptions,
  resolveImageName,
  resolveLiteLLMConfig,
  startLlmProxy,
  listModels,
  formatRunTelemetry,
};

/**
 * Run an AI coding CLI inside an isolated Docker sandbox connected to LiteLLM
 * via an ephemeral host-side credential-injecting proxy.
 * Optional host-only onInferenceCost(usd) observes each inference result once.
 * The charge comes from a response header or priced usage, or is null if unknown.
 * Observation is passive: neither pricing nor the callback controls forwarding.
 * Optional shouldLaunch() is checked right before the container starts; false rejects
 * with code SANDBOX_LAUNCH_DECLINED and nothing runs.
 * Optional onOutput(stream, text) observes captured CLI output as it arrives.
 * Optional onMemoryProbe(read) receives read(), which resolves to the container's memory use
 * in bytes, or null when Docker cannot tell; it may return an unregister function.
 */
export async function runSandbox(rawOptions = {}) {
  const opts = normalizeRunOptions(rawOptions);
  const runId = crypto.randomUUID();
  const containerName = `ai-sandbox-${opts.cli}-${runId.slice(0, 8)}`;

  if (!dockerImageExists(opts.image)) {
    throw Object.assign(new Error(
      `Docker image "${opts.image}" not found locally. Build it first with: ai-sandbox build ${opts.cli}`
    ), { code: 'SANDBOX_IMAGE_MISSING' });
  }

  let dockerNetwork = 'bridge';
  let socketDir = '';
  let socketPath = '';
  let proxy = null;
  const startedAt = Date.now();

  try {
    let containerProxyUrl = '';
    let addHostGateway = false;

    const provider = opts.litellm
      ? { litellmBaseUrl: opts.litellm.baseUrl, litellmApiKey: opts.litellm.apiKey }
      : { messagesClient: rawOptions.messagesClient };
    // Native Messages is always scoped to this container's socket, even with outbound game access.
    if (opts.network === 'llm-only' || rawOptions.messagesClient) {
      if (opts.network === 'llm-only') dockerNetwork = 'none';
      socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sandbox-sock-'));
      fs.chmodSync(socketDir, 0o755);
      socketPath = path.join(socketDir, 'llm-proxy.sock');

      proxy = await startLlmProxy({
        ...provider,
        allowedModels: opts.allowedModels,
        allowAllModels: opts.allowAllModels,
        cli: opts.cli,
        tags: opts.tags,
        runId,
        onInferenceCost: rawOptions.onInferenceCost,
        socketPath,
      });
      fs.chmodSync(socketPath, 0o666);
      containerProxyUrl = 'http://127.0.0.1:4141';
    } else {
      const binding = resolveProxyBinding(dockerNetwork);
      addHostGateway = binding.addHostGateway;
      proxy = await startLlmProxy({
        ...provider,
        allowedModels: opts.allowedModels,
        allowAllModels: opts.allowAllModels,
        cli: opts.cli,
        tags: opts.tags,
        runId,
        onInferenceCost: rawOptions.onInferenceCost,
        bindHost: binding.bindHost,
      });
      containerProxyUrl = `http://${binding.containerHost}:${proxy.port}`;
    }

    const modelLimits = resolveModelLimits(proxy.pricingMap, [opts.model, ...opts.allowedList]);
    for (const [id, { fallback, contextWindow, maxTokens }] of Object.entries(modelLimits)) {
      // Only the Pi adapter consumes these limits.
      if (fallback.length && opts.cli === 'pi') {
        console.warn(
          `[ai-sandbox] ${id}: ${opts.litellm ? 'LiteLLM' : 'Messages client'} does not advertise ${fallback.join(', ')}; using contextWindow=${contextWindow}, maxTokens=${maxTokens}.`
        );
      }
    }

    const dockerArgs = buildDockerRunArgs({
      image: opts.image,
      containerName,
      workspace: opts.workspace,
      stateDir: opts.stateDir,
      historyDir: opts.historyDir,
      resumeHistory: opts.resumeHistory,
      readOnly: opts.readOnly,
      allowAll: opts.allowAll,
      model: opts.model,
      allowedList: opts.allowedList,
      modelLimits,
      wireApi: opts.wireApi,
      reasoningEffort: opts.reasoningEffort,
      extraArgs: opts.extraArgs,
      passthroughArgs: opts.passthroughArgs,
      proxyUrl: containerProxyUrl,
      proxySocketHostPath: socketPath,
      seatSocketPath: rawOptions.seatSocketPath,
      dockerNetwork,
      addHostGateway,
      memory: opts.memory,
      memorySwap: opts.memorySwap,
      oomScoreAdj: opts.oomScoreAdj,
      cpus: opts.cpus,
      pidsLimit: opts.pidsLimit,
      tmpfsSize: opts.tmpfsSize,
      keepContainer: opts.keepContainer,
      interactive: opts.interactive,
    });

    // Host-side admission gate after async setup (pricing load), right before any model can run.
    if (rawOptions.signal?.aborted || (rawOptions.shouldLaunch && !rawOptions.shouldLaunch())) {
      throw Object.assign(new Error('Sandbox launch declined by shouldLaunch()'), { code: 'SANDBOX_LAUNCH_DECLINED' });
    }

    const execResult = await executeDockerRun(dockerArgs, {
      containerName,
      signal: rawOptions.signal,
      onCpuControl: rawOptions.onCpuControl,
      onMemoryProbe: rawOptions.onMemoryProbe,
      onOutput: rawOptions.onOutput,
      interactive: opts.interactive,
      timeoutMs: opts.timeoutMs,
      captureOutput: opts.captureOutput,
      env: buildDockerRunEnv({ sessionToken: proxy.sessionToken, prompt: opts.prompt }),
    });

    // A CLI may exit before the last streamed usage event reaches the host.
    await proxy.close();
    const proxyMetrics = proxy.getMetrics();
    proxy = null;
    const summary = {
      runId,
      cli: opts.cli,
      image: opts.image,
      model: opts.model,
      modelsUsed: proxyMetrics.modelsUsed,
      allowedModels: opts.allowedList,
      modelLimits,
      wireApi: opts.wireApi,
      reasoningEffort: opts.reasoningEffort || null,
      effortsObserved: proxyMetrics.effortsObserved,
      allowAll: opts.allowAll,
      readOnly: opts.readOnly,
      network: opts.network,
      workspace: opts.workspace,
      stateDir: opts.stateDir || null,
      exitCode: execResult.exitCode,
      timedOut: execResult.timedOut,
      interrupted: execResult.interrupted,
      durationMs: Date.now() - startedAt,
      usage: proxyMetrics.usage,
      cost: proxyMetrics.cost,
      proxy: proxyMetrics,
    };

    if (opts.summaryOut) {
      fs.mkdirSync(path.dirname(opts.summaryOut), { recursive: true });
      fs.writeFileSync(opts.summaryOut, `${JSON.stringify(summary, null, 2)}\n`);
    }

    return {
      ...summary,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
    };
  } finally {
    if (proxy) {
      await proxy.close().catch(() => {});
    }
    if (socketDir) {
      fs.rmSync(socketDir, { recursive: true, force: true });
    }
  }
}

/**
 * Build one or all sandbox Docker images.
 */
export function buildImages(targets = ['all'], options = {}) {
  const scriptPath = path.join(PROJECT_ROOT, 'scripts', 'build-images.sh');
  const env = { ...process.env };
  if (options.imagePrefix) env.AI_SANDBOX_IMAGE_PREFIX = options.imagePrefix;
  if (options.imageTag) env.AI_SANDBOX_IMAGE_TAG = options.imageTag;

  const args = Array.isArray(targets) && targets.length > 0 ? targets : ['all'];
  const res = spawnSync(scriptPath, args, {
    cwd: PROJECT_ROOT,
    env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`Image build failed with exit code ${res.status ?? 1}`);
  }
}

/**
 * Verify host readiness (Docker daemon, images, LiteLLM connectivity) without printing secrets.
 */
export async function runDoctor(options = {}) {
  const report = {
    docker: { ok: false, version: null, error: null },
    litellm: { ok: false, baseUrl: null, modelCount: 0, error: null },
    images: {},
  };

  try {
    report.docker.version = execFileSync('docker', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    report.docker.ok = true;
  } catch (err) {
    report.docker.error = err.message;
  }

  for (const target of ['base', ...SUPPORTED_CLIS]) {
    const prefix = (options.imagePrefix ?? process.env.AI_SANDBOX_IMAGE_PREFIX ?? '').trim().replace(/\/+$/, '');
    const tag = (options.imageTag ?? process.env.AI_SANDBOX_IMAGE_TAG ?? 'latest').trim() || 'latest';
    const image = prefix ? `${prefix}/ai-sandbox-${target}:${tag}` : `ai-sandbox-${target}:${tag}`;
    report.images[target] = {
      image,
      present: report.docker.ok ? dockerImageExists(image) : false,
    };
  }

  if (options.imagesOnly) return report;
  try {
    const cfg = resolveLiteLLMConfig(options);
    report.litellm.baseUrl = cfg.baseUrl;
    const models = await listModels(options);
    report.litellm.ok = true;
    report.litellm.modelCount = models.length;
  } catch (err) {
    report.litellm.error = err.message;
  }

  return report;
}
