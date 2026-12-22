import os from 'node:os';
import { execFile, execFileSync, spawn } from 'node:child_process';
import process from 'node:process';
import { StringDecoder } from 'node:string_decoder';
import { checkDiskLimits } from './disk-usage.mjs';
import { SKILLS_MOUNT, SKILL_NAME_RE } from './skills.mjs';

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

/** Resolve the ID and package labels together so a retag cannot change the binary we run. */
export function inspectDockerImage(image) {
  const format = '{{.Id}} {{with index .Config "Labels"}}{{or (index . "ai-sandbox.cli-version") "-"}} ' +
    '{{or (index . "ai-sandbox.pi-profiles") "-"}} {{or (index . "ai-sandbox.skills") "-"}}{{end}}';
  let data;
  try {
    data = execFileSync('docker', ['image', 'inspect', '--format', format, image], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (/No such (image|object):/i.test(String(err.stderr))) return null;
    throw Object.assign(new Error(`Docker could not inspect "${image}".`, { cause: err }),
      { code: 'SANDBOX_IMAGE_PROBE_FAILED' });
  }
  const [id, version, piLabel, skillsLabel] = data.trim().split(' ');
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) {
    throw Object.assign(new Error(`Invalid Docker image ID for "${image}".`), { code: 'SANDBOX_IMAGE_PROBE_FAILED' });
  }
  return {
    id,
    cliVersion: /^\d+\.\d+\.\d+$/.test(version) ? version : undefined,
    piLabel,
    skills: skillsLabel && skillsLabel !== '-' ? skillsLabel : null,
  };
}

export function dockerImageExists(image) {
  return Boolean(inspectDockerImage(image));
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
  harnessProfile,
  wireApi = 'auto',
  reasoningEffort = '',
  extraArgs = [],
  passthroughArgs = [],
  proxyUrl,
  proxySocketHostPath = '',
  seatSocketPath = '',
  skills = [],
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
  // Bytes per file (RLIMIT_FSIZE) in every mount, bind mounts included; 0 leaves it unlimited.
  maxFileSize = 0,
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
    ...(maxFileSize > 0 ? ['--ulimit', `fsize=${maxFileSize}`] : []),
    // The image's own layer escapes every disk check, so only the mounts below take writes.
    '--read-only',
    // The home keeps exec: CLIs create and load helper binaries there (see sandbox-entrypoint.sh).
    ...(stateDir
      ? ['-v', `${stateDir}:/home/sandbox:rw`]
      : ['--tmpfs', `/home/sandbox:rw,exec,nosuid,nodev,size=${tmpfsSize},mode=1777`]),
    // Not noexec: /workspace and the home stay executable, so it would only break agents' scripts in /tmp.
    '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=512m',
    '--tmpfs', '/var/tmp:rw,exec,nosuid,nodev,size=512m',
    '--network', dockerNetwork,
    '-w', '/workspace',
    // Docker cannot bind-mount nosuid/nodev; no-new-privileges disarms setuid files and the device cgroup blocks device nodes.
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
  // Outside the home and the workspace, so no CLI can write into a mounted skill.
  for (const { name, dir } of skills) {
    if (!SKILL_NAME_RE.test(name)) throw new Error('Invalid skill name.');
    args.push('-v', `${dir}:${SKILLS_MOUNT}/${name}:ro`);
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
  // A run without skills keeps the environment it had before skills existed.
  if (skills.length) {
    envMap.SANDBOX_SKILLS_DIR = SKILLS_MOUNT;
    envMap.SANDBOX_SKILLS = skills.map((s) => s.name).join(',');
  }

  if (historyDir) {
    args.push('-v', `${historyDir}:/session-history:rw`);
    envMap.SANDBOX_HISTORY = resumeHistory ? 'resume' : 'new';
  }
  if (harnessProfile) {
    envMap.SANDBOX_PI_PROFILE = harnessProfile;
    // The extension also reads project policy, independently of Pi's --no-approve.
    args.push('--tmpfs', '/workspace/.cortexkit:ro,noexec,nosuid,nodev,size=1m,mode=0555');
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

// Characters kept at each end of a captured stream; the whole stream still reaches onOutput.
export const CAPTURE_KEEP_CHARS = 256 * 1024;
// A disk check that runs longer stops and judges only what it has counted.
const DISK_WALK_LIMIT_MS = 5_000;

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

// A stream's first and last `keep` characters and a marker for the rest: a flood cannot exhaust the host process.
// Chunks arrive whole-character from a StringDecoder; neither cut splits a surrogate pair.
function createOutputCapture(keep = CAPTURE_KEEP_CHARS) {
  let head = '';
  let headFull = false;
  const tail = [];
  let tailChars = 0;
  let omitted = 0;
  return {
    push(text) {
      if (!headFull) {
        let cut = Math.min(text.length, keep - head.length);
        if (cut < text.length && isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
        head += text.slice(0, cut);
        text = text.slice(cut);
        headFull = text.length > 0;
      }
      if (!text) return;
      tail.push(text);
      tailChars += text.length;
      // Whole chunks leave the front while the rest still fills the tail.
      while (tailChars - tail[0].length >= keep) {
        tailChars -= tail[0].length;
        omitted += tail.shift().length;
      }
    },
    text() {
      const rest = tail.join('');
      let start = Math.max(0, rest.length - keep);
      if (start > 0 && isLowSurrogate(rest.charCodeAt(start))) start += 1;
      const dropped = omitted + start;
      return dropped
        ? `${head}\n[ai-sandbox: ${dropped} characters omitted]\n${rest.slice(start)}`
        : head + rest;
    },
  };
}

/**
 * Spawn docker run and wait for completion (with optional timeout & output capture).
 * Optional diskWatch { roots: [{ path, label }], maxBytes, maxEntries, intervalMs, minFreeBytes, freeSpace }
 * checks the agent-writable host trees, and the free space of freeSpace's paths, until the run ends,
 * a graceful stop included. It kills the container once a limit breaks; the result's diskLimitExceeded says why.
 */
export function executeDockerRun(dockerArgs, {
  containerName, interactive = false, timeoutMs = 0, captureOutput = false, signal, onCpuControl, onMemoryProbe, onOutput,
  diskWatch = null,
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

    const captured = { stdout: createOutputCapture(), stderr: createOutputCapture() };
    // One per stream, so a character split across chunks is decoded whole.
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    let timedOut = false;
    let timer = null;
    let stopping = false;
    let killing = false;
    let closed = false;
    let diskTimer = null;
    let diskLimitExceeded = null;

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
    let observerFailed = false;
    const observe = (stream, text) => {
      try {
        onOutput?.(stream, text);
      } catch (err) {
        // Once per run: a flood of failing writes must not flood the host's log as well.
        if (!observerFailed) console.error('[ai-sandbox] Output observer failed:', err?.message);
        observerFailed = true;
      }
    };
    const take = (name, text) => {
      if (!text) return;
      captured[name].push(text);
      observe(name, text);
    };
    if (captureOutput) {
      for (const name of ['stdout', 'stderr']) child[name]?.on('data', (d) => take(name, decoders[name].write(d)));
    }

    // Keep docker run attached and the host event loop responsive while the container ends.
    const end = async (args) => {
      try {
        await docker(args, 15_000);
      } catch {
        if (closed) return;
        console.warn(`[ai-sandbox] docker ${args[0]} failed; forcing removal.`);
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
    // Graceful: the CLI gets ten seconds to flush. Listeners pass a signal name or an event, which it ignores.
    const stop = async () => {
      if (stopping || closed) return;
      stopping = true;
      clearTimeout(timer);
      if (!containerName) return child.kill('SIGTERM');
      await end(['stop', '--time', '10']);
    };
    // For a broken limit, even during a graceful stop: its ten seconds are room for a flood.
    const kill = async () => {
      if (killing || closed) return;
      killing = stopping = true;
      clearTimeout(timer);
      if (!containerName) return child.kill('SIGKILL');
      await end(['kill']);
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

    // Never rejects: it runs from a timer. The next check starts intervalMs after this one ends.
    const pollDisk = async () => {
      try {
        const broken = await checkDiskLimits(diskWatch, { timeLimitMs: DISK_WALK_LIMIT_MS });
        if (closed) return;
        if (broken) {
          diskLimitExceeded ??= broken;
          void kill();
          return;
        }
      } catch (err) {
        console.error('[ai-sandbox] Disk check failed:', err?.message);
      }
      if (!closed) diskTimer = setTimeout(pollDisk, diskWatch.intervalMs);
    };
    if (diskWatch?.roots?.length) diskTimer = setTimeout(pollDisk, diskWatch.intervalMs);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unregister) unregister();
      if (unregisterMemory) unregisterMemory();
      if (timer) clearTimeout(timer);
      clearTimeout(diskTimer);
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
      if (captureOutput) for (const name of ['stdout', 'stderr']) take(name, decoders[name].end());
      resolve({
        exitCode: timedOut ? 124 : code ?? (signal ? 1 : 0),
        signal: signal || null,
        timedOut,
        // Stopped from outside (abort or host signal) instead of ending on its own.
        interrupted: stopping && !timedOut && !diskLimitExceeded,
        diskLimitExceeded,
        stdout: captured.stdout.text(),
        stderr: captured.stderr.text(),
      });
    });
  });
}
