import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  PROJECT_ROOT,
  MESSAGES_CLIS,
  SUPPORTED_CLIS,
  harnessEnv,
  normalizeRunOptions,
  resolveImageName,
  resolveLiteLLMConfig,
} from './config.mjs';
import { startLlmProxy } from './proxy.mjs';
import { listModels } from './models.mjs';
import { resolveModelLimits } from './pricing.mjs';
import { formatRunTelemetry } from './telemetry.mjs';
import { collectTranscript } from './transcript.mjs';
import { piCatalogFromImage, piProfile } from './pi-profiles.mjs';
import {
  buildDockerRunArgs,
  buildDockerRunEnv,
  inspectDockerImage,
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

export function inspectPiCatalog(options = {}) {
  const image = resolveImageName('pi', options);
  const info = inspectDockerImage(image);
  if (!info) throw Object.assign(new Error(`Cannot inspect the Pi image "${image}".`),
    { code: 'SANDBOX_PROFILE_UNAVAILABLE' });
  return piCatalogFromImage(info);
}

/**
 * Run an AI coding CLI inside an isolated Docker sandbox connected to LiteLLM
 * via an ephemeral host-side credential-injecting proxy.
 * Optional host-only onInferenceCost(usd) observes each inference result once.
 * The charge comes from a response header or priced usage, or is null if unknown.
 * Observation is passive: neither pricing nor the callback controls forwarding.
 * Optional shouldLaunch({ network, dockerNetwork, skills }) is checked right before the container starts, with the
 * network it is about to get; false rejects with code SANDBOX_LAUNCH_DECLINED and nothing runs.
 * Optional skills [{ name, dir }] mounts each host directory read-only at /run/ai-sandbox/skills/<name>, where the
 * CLI's adapter registers it; the summary's skillReads lists the first request that carried each read marker
 * found in the skill files.
 * Optional onOutput(stream, text) observes captured CLI output as it arrives; the result keeps only
 * the start and the end of each stream.
 * Optional maxFileSize caps every file the container writes, in bytes. Optional diskLimit { bytes, entries,
 * intervalMs = 5000, minFreeBytes = 0, freeSpacePaths = [] } kills the container once its writable host mounts
 * (workspace, session history, state) hold more, or once their filesystems or those of freeSpacePaths have
 * less than minFreeBytes free; the result's diskLimitExceeded then gives the reason.
 * Optional onMemoryProbe(read) receives read(), which resolves to the container's memory use
 * in bytes, or null when Docker cannot tell; it may return an unregister function.
 * Optional transcriptOut is a host file that receives the CLI's session transcript after the run,
 * with credentials redacted and its size bounded by transcriptMaxBytes.
 */
export async function runSandbox(rawOptions = {}) {
  const opts = normalizeRunOptions(rawOptions);
  const runId = crypto.randomUUID();
  const containerName = `ai-sandbox-${opts.cli}-${runId.slice(0, 8)}`;

  const image = inspectDockerImage(opts.image);
  if (!image) {
    throw Object.assign(new Error(
      `Docker image "${opts.image}" not found locally. Build it first with: ai-sandbox build ${opts.cli}`
    ), { code: 'SANDBOX_IMAGE_MISSING' });
  }
  const profile = opts.harnessProfile && piProfile(opts.harnessProfile, opts.model);
  const catalog = profile && piCatalogFromImage(image);
  if (profile && (!catalog?.profiles.includes(opts.harnessProfile) ||
      (rawOptions.profileImageId !== undefined && rawOptions.profileImageId !== catalog.imageId))) {
    throw Object.assign(new Error('Pi profile unavailable on the selected image, or the pinned image changed.'),
      { code: 'SANDBOX_PROFILE_UNAVAILABLE' });
  }
  const identity = profile ? { harnessProfile: opts.harnessProfile, profileImageId: catalog.imageId } : {};
  const skillNames = opts.skills.map((s) => s.name);
  if (skillNames.length && image.skills !== 'v1') {
    throw Object.assign(new Error(`Image "${opts.image}" cannot register mounted skills; rebuild it.`),
      { code: 'SANDBOX_SKILLS_UNSUPPORTED' });
  }
  const skillMarkers = skillNames.length ? opts.skills.flatMap((s) => s.markers) : null;

  let dockerNetwork = 'bridge';
  let socketDir = '';
  let socketPath = '';
  let proxy = null;
  // Without a retained history the transcript comes from a private directory used for this run only.
  let historyDir = opts.historyDir;
  let scratchHistory = '';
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
      socketPath = path.join(socketDir, 'llm-proxy.sock');

      proxy = await startLlmProxy({
        ...provider,
        allowedModels: opts.allowedModels,
        allowAllModels: opts.allowAllModels,
        cli: opts.cli,
        tags: opts.tags,
        runId,
        expectedProfileTools: profile?.tools,
        skillMarkers,
        onInferenceCost: rawOptions.onInferenceCost,
        socketPath,
      });
      // The container runs as this process's UID (see buildDockerRunArgs), so only the owner has to connect.
      fs.chmodSync(socketPath, 0o600);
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
        skillMarkers,
        onInferenceCost: rawOptions.onInferenceCost,
        bindHost: binding.bindHost,
      });
      containerProxyUrl = `http://${binding.containerHost}:${proxy.port}`;
    }

    const limitSource = opts.messagesLimits ? new Map([[opts.model, opts.messagesLimits]]) : proxy.pricingMap;
    const modelLimits = resolveModelLimits(limitSource, [opts.model, ...opts.allowedList]);
    for (const [id, { fallback, contextWindow, maxTokens }] of Object.entries(modelLimits)) {
      // Pi and Grok fill a missing limit with the fallback; the other CLIs keep their own default.
      if (fallback.length && (opts.cli === 'pi' || opts.cli === 'grok')) {
        console.warn(
          `[ai-sandbox] ${id}: ${opts.litellm ? 'LiteLLM' : 'Messages client'} does not advertise ${fallback.join(', ')}; using contextWindow=${contextWindow}, maxTokens=${maxTokens}.`
        );
      }
    }

    if ((opts.transcriptOut || profile) && !historyDir) {
      scratchHistory = historyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sandbox-history-'));
    }

    const dockerArgs = buildDockerRunArgs({
      // Run the inspected ID rather than resolving a mutable tag again at launch.
      image: image.id,
      harnessProfile: opts.harnessProfile,
      containerName,
      workspace: opts.workspace,
      stateDir: opts.stateDir,
      historyDir,
      resumeHistory: opts.resumeHistory,
      readOnly: opts.readOnly,
      allowAll: opts.allowAll,
      model: opts.model,
      allowedList: opts.allowedList,
      modelLimits,
      harnessEnv: harnessEnv(opts.cli, modelLimits[opts.model], opts.reasoningEffort),
      wireApi: opts.wireApi,
      reasoningEffort: opts.reasoningEffort,
      extraArgs: opts.extraArgs,
      passthroughArgs: opts.passthroughArgs,
      proxyUrl: containerProxyUrl,
      proxySocketHostPath: socketPath,
      seatSocketPath: rawOptions.seatSocketPath,
      skills: opts.skills,
      dockerNetwork,
      addHostGateway,
      memory: opts.memory,
      memorySwap: opts.memorySwap,
      oomScoreAdj: opts.oomScoreAdj,
      cpus: opts.cpus,
      pidsLimit: opts.pidsLimit,
      tmpfsSize: opts.tmpfsSize,
      maxFileSize: opts.maxFileSize,
      keepContainer: opts.keepContainer,
      interactive: opts.interactive,
    });

    // Host-side admission gate after async setup (pricing load), right before any model can run.
    const launch = { network: opts.network, dockerNetwork, ...identity, skills: skillNames };
    if (rawOptions.signal?.aborted || (rawOptions.shouldLaunch && !rawOptions.shouldLaunch(launch))) {
      throw Object.assign(new Error('Sandbox launch declined by shouldLaunch()'), { code: 'SANDBOX_LAUNCH_DECLINED' });
    }

    // Every host directory the agent can write to; a read-only workspace or skill cannot grow.
    const writable = [
      !opts.readOnly && { path: opts.workspace, label: '/workspace' },
      historyDir && { path: historyDir, label: '/session-history' },
      opts.stateDir && { path: opts.stateDir, label: '/home/sandbox' },
    ].filter(Boolean);
    const execResult = await executeDockerRun(dockerArgs, {
      containerName,
      signal: rawOptions.signal,
      onCpuControl: rawOptions.onCpuControl,
      onMemoryProbe: rawOptions.onMemoryProbe,
      onOutput: rawOptions.onOutput,
      interactive: opts.interactive,
      timeoutMs: opts.timeoutMs,
      captureOutput: opts.captureOutput,
      diskWatch: opts.diskLimit && {
        roots: writable,
        maxBytes: opts.diskLimit.bytes,
        maxEntries: opts.diskLimit.entries,
        intervalMs: opts.diskLimit.intervalMs,
        minFreeBytes: opts.diskLimit.minFreeBytes,
        freeSpace: [...writable, ...opts.diskLimit.freeSpacePaths.map((p) => ({ path: p, label: p }))],
      },
      env: buildDockerRunEnv({ sessionToken: proxy.sessionToken, prompt: opts.prompt }),
    });

    // A CLI may exit before the last streamed usage event reaches the host.
    await proxy.close();
    const proxyMetrics = proxy.getMetrics();
    const transcript = opts.transcriptOut
      ? saveTranscript(opts, historyDir, startedAt, [proxy.sessionToken, opts.litellm?.apiKey])
      : undefined;
    proxy = null;
    const summary = {
      runId,
      cli: opts.cli,
      image: opts.image,
      cliVersion: image.cliVersion,
      ...identity,
      ...(profile && { piCatalog: catalog, profileTools: proxyMetrics.profileTools }),
      skills: skillNames,
      ...(skillNames.length && { skillReads: proxyMetrics.skillReads }),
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
      diskLimitExceeded: execResult.diskLimitExceeded,
      durationMs: Date.now() - startedAt,
      usage: proxyMetrics.usage,
      cost: proxyMetrics.cost,
      transcript,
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
    if (scratchHistory) removeScratch(scratchHistory);
  }
}

// The agent owns the scratch history and may have locked its directories; cleanup never fails the run.
function removeScratch(dir) {
  for (const unlock of [false, true]) {
    try {
      if (unlock) restoreOwnerAccess(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (unlock) console.warn(`[ai-sandbox] Scratch session directory not removed: ${err.message}`);
    }
  }
}

function restoreOwnerAccess(dir) {
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) restoreOwnerAccess(path.join(dir, entry.name));
  }
}

// A transcript that cannot be saved never fails the run it documents.
function saveTranscript(opts, historyDir, startedAt, secrets) {
  try {
    return collectTranscript({
      cli: opts.cli,
      dir: historyDir,
      out: opts.transcriptOut,
      // A retained history also holds earlier runs; one second absorbs coarse file times.
      sinceMs: startedAt - 1000,
      maxBytes: opts.transcriptMaxBytes,
      secrets,
    });
  } catch (err) {
    console.warn(`[ai-sandbox] Transcript not saved: ${err.message}`);
    return { path: null, error: err.message };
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
    const info = report.docker.ok && inspectDockerImage(image);
    report.images[target] = { image, present: Boolean(info), cliVersion: info?.cliVersion, skills: info?.skills ?? null };
    if (target === 'pi' && info) report.piCatalog = piCatalogFromImage(info);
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
