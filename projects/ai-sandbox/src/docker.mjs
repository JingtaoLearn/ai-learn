import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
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

/**
 * Build hardened `docker run` argument list.
 * Real LiteLLM credentials MUST NEVER appear here.
 */
export function buildDockerRunArgs({
  image,
  containerName,
  workspace,
  stateDir = '',
  readOnly = false,
  allowAll = false,
  model,
  allowedList = [],
  modelLimits = {},
  wireApi = 'auto',
  prompt = '',
  reasoningEffort = '',
  extraArgs = [],
  passthroughArgs = [],
  proxyUrl,
  proxySocketHostPath = '',
  sessionToken,
  dockerNetwork = 'bridge',
  addHostGateway = false,
  memory = '2g',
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

  // Unified sandbox environment contract (NO real secrets)
  const envMap = {
    LLM_PROXY_URL: proxyUrl,
    LLM_PROXY_SOCK: proxySocketHostPath ? '/run/ai-sandbox/llm-proxy.sock' : '',
    LLM_SESSION_TOKEN: sessionToken,
    SANDBOX_MODEL: model,
    SANDBOX_ALLOWED_MODELS: allowedList.join(','),
    SANDBOX_MODEL_LIMITS: Object.keys(modelLimits).length > 0 ? JSON.stringify(modelLimits) : '',
    SANDBOX_ALLOW_ALL: allowAll ? 'true' : 'false',
    SANDBOX_READ_ONLY: readOnly ? 'true' : 'false',
    SANDBOX_WIRE_API: wireApi,
    SANDBOX_PROMPT: prompt,
    SANDBOX_REASONING_EFFORT: reasoningEffort,
    SANDBOX_EXTRA_ARGS: extraArgs.length > 0 ? JSON.stringify(extraArgs) : '',
  };

  for (const [k, v] of Object.entries(envMap)) {
    args.push('-e', `${k}=${v}`);
  }

  args.push(image);
  if (passthroughArgs.length > 0) {
    args.push(...passthroughArgs);
  }

  return args;
}

/**
 * Spawn docker run and wait for completion (with optional timeout & output capture).
 */
export function executeDockerRun(dockerArgs, { containerName, interactive = false, timeoutMs = 0, captureOutput = false, signal } = {}) {
  return new Promise((resolve, reject) => {
    const stdio = interactive && !captureOutput
      ? 'inherit'
      : captureOutput
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'inherit', 'inherit'];

    const child = spawn('docker', dockerArgs, { stdio });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;

    if (captureOutput) {
      child.stdout?.on('data', (d) => {
        stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d) => {
        stderr += d.toString('utf8');
      });
    }

    const forwardSignal = (sig) => {
      if (!child.killed) {
        child.kill(sig);
      }
      if (containerName) {
        try {
          execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
        } catch {
          // ignore
        }
      }
    };

    const onSigInt = () => forwardSignal('SIGINT');
    const onSigTerm = () => forwardSignal('SIGTERM');
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    signal?.addEventListener('abort', onSigTerm, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        forwardSignal('SIGTERM');
      }, timeoutMs);
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      signal?.removeEventListener('abort', onSigTerm);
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
        stdout,
        stderr,
      });
    });
  });
}
