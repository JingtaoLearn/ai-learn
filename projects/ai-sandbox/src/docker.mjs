import os from 'node:os';
import { execFile, execFileSync, spawn } from 'node:child_process';
import process from 'node:process';

function getLocalIpv4Addresses() {
  const out = new Set();
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4') {
        out.add(entry.address);
      }
    }
  }
  return out;
}

/**
 * Inspect the IPv4 gateway of a Docker bridge network.
 */
export function getDockerNetworkGateway(networkName = 'bridge') {
  try {
    const output = execFileSync(
      'docker',
      ['network', 'inspect', networkName, '--format', '{{(index .IPAM.Config 0).Gateway}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    return output || null;
  } catch {
    return null;
  }
}

/**
 * Determine how the host proxy binds and what URL the container should call.
 * - On Linux Docker: bind strictly to the Docker bridge gateway IP (not 0.0.0.0), so the proxy
 *   is reachable from containers but NOT exposed on public network interfaces.
 * - On macOS / Windows Docker Desktop: bind to 127.0.0.1 and reach via host.docker.internal.
 */
export function resolveProxyBinding(networkName = 'bridge') {
  const localIps = getLocalIpv4Addresses();
  const gateway = getDockerNetworkGateway(networkName);
  if (gateway && localIps.has(gateway)) {
    return {
      bindHost: gateway,
      containerHost: gateway,
      addHostGateway: false,
    };
  }
  return {
    bindHost: '127.0.0.1',
    containerHost: 'host.docker.internal',
    addHostGateway: true,
  };
}

/**
 * Check if a local Docker image exists.
 */
export function dockerImageExists(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

// Passed by name only so their values stay out of `ps`; docker reads them from its own environment.
const SECRET_ENV_KEYS = ['LLM_SESSION_TOKEN', 'SANDBOX_PROMPT'];

/**
 * Values for the name-only secret `-e` flags, for the environment of the docker CLI process.
 */
export function buildDockerRunEnv({ sessionToken, prompt = '' }) {
  return { LLM_SESSION_TOKEN: sessionToken, SANDBOX_PROMPT: prompt };
}

/**
 * Build hardened `docker run` argument list.
 * Real LiteLLM credentials MUST NEVER appear here, nor the session token or prompt values.
 */
export function buildDockerRunArgs({
  image,
  containerName,
  workspace,
  stateDir = '',
  historyDir = '',
  resumeHistory = false,
  readOnly = false,
  allowAll = false,
  model,
  allowedList = [],
  modelLimits = {},
  harnessEnv = {},
  wireApi = 'auto',
  reasoningEffort = '',
  extraArgs = [],
  passthroughArgs = [],
  proxyUrl,
  proxySocketHostPath = '',
  seatSocketPath = '',
  dockerNetwork = 'bridge',
  addHostGateway = false,
  memory = '2g',
  // Equal to memory: no swap, so a runaway sandbox is killed at its limit instead of thrashing the host.
  memorySwap = memory,
  // Positive: under host memory pressure the kernel kills a sandbox before the processes that manage it.
  oomScoreAdj = 500,
  cpus = '2',
  pidsLimit = '512',
  tmpfsSize = '1g',
  keepContainer = false,
  interactive = false,
  uid = typeof process.getuid === 'function' ? process.getuid() : 1000,
  gid = typeof process.getgid === 'function' ? process.getgid() : 1000,
}) {
  const args = ['run'];
  if (!keepContainer) args.push('--rm');
  args.push('--init');
  if (containerName) args.push('--name', containerName);

  if (interactive) {
    args.push('-i');
    if (process.stdin.isTTY && process.stdout.isTTY) {
      args.push('-t');
    }
  }

  // Container hardening
  args.push(
    '--user', `${uid}:${gid}`,
    '--cap-drop=ALL',
    '--security-opt', 'no-new-privileges:true',
    '--pids-limit', String(pidsLimit),
    '--memory', String(memory),
    '--memory-swap', String(memorySwap),
    '--oom-score-adj', String(oomScoreAdj),
    '--cpus', String(cpus),
    ...(stateDir
      ? ['-v', `${stateDir}:/home/sandbox:rw`]
      : ['--tmpfs', `/home/sandbox:rw,exec,nosuid,nodev,size=${tmpfsSize},mode=1777`]),
    '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=512m',
    '--network', dockerNetwork,
    '-w', '/workspace',
    '-v', `${workspace}:/workspace:${readOnly ? 'ro' : 'rw'}`
  );

  if (addHostGateway) {
    args.push('--add-host', 'host.docker.internal:host-gateway');
  }

  if (proxySocketHostPath) {
    args.push('-v', `${proxySocketHostPath}:/run/ai-sandbox/llm-proxy.sock`);
  }
  if (seatSocketPath) {
    if (dockerNetwork !== 'none') throw new Error('The game socket requires an isolated sandbox.');
    args.push('-v', `${seatSocketPath}:/run/ai-sandbox/seat.sock:ro`);
  }

  // Unified sandbox environment contract (NO real secrets)
  const envMap = {
    LLM_PROXY_URL: proxyUrl,
    LLM_PROXY_SOCK: proxySocketHostPath ? '/run/ai-sandbox/llm-proxy.sock' : '',
    SANDBOX_MODEL: model,
    SANDBOX_ALLOWED_MODELS: allowedList.join(','),
    SANDBOX_MODEL_LIMITS: Object.keys(modelLimits).length > 0 ? JSON.stringify(modelLimits) : '',
    SANDBOX_ALLOW_ALL: allowAll ? 'true' : 'false',
    SANDBOX_READ_ONLY: readOnly ? 'true' : 'false',
    SANDBOX_WIRE_API: wireApi,
    SANDBOX_REASONING_EFFORT: reasoningEffort,
    SANDBOX_EXTRA_ARGS: extraArgs.length > 0 ? JSON.stringify(extraArgs) : '',
    ...harnessEnv,
  };

  if (historyDir) {
    args.push('-v', `${historyDir}:/session-history:rw`);
    envMap.SANDBOX_HISTORY = resumeHistory ? 'resume' : 'new';
  }

  for (const [k, v] of Object.entries(envMap)) {
    args.push('-e', `${k}=${v}`);
  }
  for (const k of SECRET_ENV_KEYS) args.push('-e', k);

  args.push(image);
  if (passthroughArgs.length > 0) {
    args.push(...passthroughArgs);
  }

  return args;
}

const MEMORY_UNITS = {
  B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, TiB: 2 ** 40, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12,
};

/** Bytes in use from a `docker stats` MemUsage cell such as "1.5GiB / 4GiB"; null when unreadable. */
export function parseMemUsage(text) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*\//.exec(String(text));
  const unit = match && MEMORY_UNITS[match[2]];
  return unit ? Math.round(Number(match[1]) * unit) : null;
}

/**
 * Spawn docker run and wait for completion (with optional timeout & output capture).
 */
export function executeDockerRun(dockerArgs, {
  containerName, interactive = false, timeoutMs = 0, captureOutput = false, signal, onCpuControl, onMemoryProbe, onOutput,
  env = {},
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Sandbox launch cancelled'), { code: 'SANDBOX_LAUNCH_DECLINED' }));
      return;
    }
    const stdio = interactive && !captureOutput
      ? 'inherit'
      : captureOutput
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'inherit', 'inherit'];

    const child = spawn('docker', dockerArgs, { stdio, env: { ...process.env, ...env } });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    let stopping = false;
    let closed = false;

    const docker = (args, timeout) => new Promise((done, fail) => {
      execFile('docker', [...args, containerName], { timeout }, (err, out) => {
        if (err) fail(new Error(`Docker ${args[0]} failed`));
        else done(String(out ?? ''));
      });
    });
    // The caller gets a capability for just this job, never a client-selected container name.
    const unregister = containerName && onCpuControl?.(async cpus => {
      if (closed || stopping) return;
      if (!Number.isFinite(cpus) || cpus <= 0) throw new Error('Invalid CPU limit');
      await docker(['update', '--cpus', String(cpus)], 10_000);
    });
    // What this job's container uses now, so the caller counts only the headroom it may still take.
    const unregisterMemory = containerName && onMemoryProbe?.(async () => {
      if (closed || stopping) return null;
      try {
        return parseMemUsage(await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}'], 10_000));
      } catch {
        return null;
      }
    });

    // A host-side observer sees output as it arrives, so a run cut short still leaves its log.
    const observe = (stream, text) => {
      try {
        onOutput?.(stream, text);
      } catch (err) {
        console.error('[ai-sandbox] Output observer failed:', err.message);
      }
    };
    if (captureOutput) {
      child.stdout?.on('data', (d) => {
        const text = d.toString('utf8');
        stdout += text;
        observe('stdout', text);
      });
      child.stderr?.on('data', (d) => {
        const text = d.toString('utf8');
        stderr += text;
        observe('stderr', text);
      });
    }

    const stop = async () => {
      if (stopping || closed) return;
      stopping = true;
      clearTimeout(timer);
      if (!containerName) return child.kill('SIGTERM');
      // Keep docker run attached and the host event loop responsive while the CLI flushes.
      try {
        await docker(['stop', '--time', '10'], 15_000);
      } catch {
        if (closed) return;
        console.warn('[ai-sandbox] Graceful stop failed; forcing removal.');
        try {
          await docker(['rm', '-f'], 10_000);
        } catch {
          if (!closed) {
            console.error('[ai-sandbox] Container stop unconfirmed; waiting for docker run to exit.');
            child.kill('SIGTERM');
          }
        }
      }
    };

    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    signal?.addEventListener('abort', stop, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void stop();
      }, timeoutMs);
    }

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unregister) unregister();
      if (unregisterMemory) unregisterMemory();
      if (timer) clearTimeout(timer);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      signal?.removeEventListener('abort', stop);
    };
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });

    child.on('close', (code, signal) => {
      cleanup();
      resolve({
        exitCode: timedOut ? 124 : code ?? (signal ? 1 : 0),
        signal: signal || null,
        timedOut,
        // Stopped from outside (abort or host signal) instead of ending on its own.
        interrupted: stopping && !timedOut,
        stdout,
        stderr,
      });
    });
  });
}
