import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { normalizeRunOptions } from '../src/config.mjs';
import { measureDiskUse } from '../src/disk-usage.mjs';
import { CAPTURE_KEEP_CHARS, buildDockerRunArgs, executeDockerRun } from '../src/docker.mjs';
import { runSandbox } from '../src/index.mjs';

const POSIX = process.platform !== 'win32';
// Root reads every folder, so permissions cannot hide anything from it.
const ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A docker run that never starts a container: spawn returns a stand-in, execFile records each docker command.
function fakeDocker(t, onCommand = () => {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const commands = [];
  const launches = [];
  t.mock.method(childProcess, 'spawn', (cmd, args) => {
    launches.push(args);
    return child;
  });
  t.mock.method(childProcess, 'execFile', (cmd, args, opts, callback) => {
    commands.push(args);
    callback(null, '', '');
    onCommand(args, child);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { child, commands, launches };
}

const closeOnKill = (args, child) => {
  if (args[0] === 'kill') setImmediate(() => child.emit('close', 137, null));
};

describe('Captured output', () => {
  it('keeps the start and the end of a flooded stream with a marker, while the observer sees all of it', async (t) => {
    const { child } = fakeDocker(t);
    let observed = 0;
    const run = executeDockerRun(['run'], { captureOutput: true, onOutput: (stream, text) => { observed += text.length; } });
    const chunk = `${'x'.repeat(64 * 1024 - 1)}\n`;
    child.stdout.emit('data', Buffer.from('first line\n'));
    for (let i = 0; i < 40; i++) child.stdout.emit('data', Buffer.from(chunk));
    child.stdout.emit('data', Buffer.from('last line\n'));
    child.emit('close', 0);
    const { stdout } = await run;
    const total = 'first line\n'.length + 40 * chunk.length + 'last line\n'.length;
    assert.equal(observed, total);
    assert.ok(stdout.startsWith('first line\nxxx'));
    assert.ok(stdout.endsWith('x\nlast line\n'));
    const marker = /\n\[ai-sandbox: (\d+) characters omitted\]\n/.exec(stdout);
    assert.equal(Number(marker[1]), total - 2 * CAPTURE_KEEP_CHARS);
    assert.equal(stdout.length, 2 * CAPTURE_KEEP_CHARS + marker[0].length);
  });

  it('reports a failing observer once and keeps feeding it', async (t) => {
    const { child } = fakeDocker(t);
    const errors = t.mock.method(console, 'error', () => {});
    let calls = 0;
    const run = executeDockerRun(['run'], {
      captureOutput: true,
      onOutput() {
        calls++;
        throw new Error('log disk full');
      },
    });
    for (let i = 0; i < 5; i++) child.stderr.emit('data', Buffer.from(`line ${i}\n`));
    child.emit('close', 1);
    const result = await run;
    assert.equal(calls, 5);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(result.stderr, 'line 0\nline 1\nline 2\nline 3\nline 4\n');
  });
});

describe('Container limits', () => {
  const base = { image: 'i', workspace: '/tmp/w', model: 'm', proxyUrl: 'http://127.0.0.1:4141' };

  it('caps every file with an fsize ulimit only when asked', () => {
    const capped = buildDockerRunArgs({ ...base, maxFileSize: 2 ** 30 });
    assert.equal(capped[capped.indexOf('--ulimit') + 1], 'fsize=1073741824');
    assert.ok(!buildDockerRunArgs(base).includes('--ulimit'));
  });

  it('mounts every tmpfs nosuid and nodev', () => {
    const args = buildDockerRunArgs(base);
    const mounts = args.filter((_, i) => args[i - 1] === '--tmpfs');
    assert.deepEqual(mounts.map((m) => m.split(':')[0]), ['/home/sandbox', '/tmp']);
    for (const mount of mounts) {
      const flags = mount.slice(mount.indexOf(':') + 1).split(',');
      assert.ok(flags.includes('nosuid') && flags.includes('nodev'), mount);
    }
  });

  it('validates the file size and disk limits', () => {
    const env = { S_LITELLM_API_URL: 'https://litellm.example.com', S_LITELLM_API_KEY: 'sk-test-placeholder' };
    const opts = { cli: 'pi', model: 'm', workspace: os.tmpdir() };
    const plain = normalizeRunOptions(opts, env);
    assert.deepEqual([plain.maxFileSize, plain.diskLimit], [0, null]);
    const limited = normalizeRunOptions({ ...opts, maxFileSize: 1024, diskLimit: { bytes: 10, entries: 5 } }, env);
    assert.deepEqual([limited.maxFileSize, limited.diskLimit], [1024, { bytes: 10, entries: 5, intervalMs: 5000 }]);
    for (const maxFileSize of [-1, 1.5, '1g']) {
      assert.throws(() => normalizeRunOptions({ ...opts, maxFileSize }, env), /maxFileSize/);
    }
    for (const diskLimit of [{ bytes: 10 }, { bytes: 0, entries: 1 }, { bytes: 1, entries: 2.5 }, { bytes: 1, entries: 1, intervalMs: 0 }]) {
      assert.throws(() => normalizeRunOptions({ ...opts, diskLimit }, env), /diskLimit/);
    }
  });
});

describe('Disk use of agent-writable trees', () => {
  it('counts allocated bytes and entries without following links, and stops at the entry cap', async (t) => {
    const root = tmpDir(t, 'ai-sandbox-disk-');
    const outside = tmpDir(t, 'ai-sandbox-outside-');
    fs.writeFileSync(path.join(outside, 'big'), Buffer.alloc(4 << 20, 1));
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a', 'b', 'f'), Buffer.alloc(100_000, 1));
    fs.writeFileSync(path.join(root, 'g'), 'x');
    fs.symlinkSync(outside, path.join(root, 'link'), POSIX ? 'dir' : 'junction');
    const roots = [{ path: root, label: '/workspace' }];
    const use = await measureDiskUse(roots, { maxEntries: 100, timeLimitMs: 5000 });
    assert.deepEqual([use.complete, use.hidden, use.entries], [true, null, 5]);
    assert.ok(use.bytes >= 100_000 && use.bytes < 1 << 20, `${use.bytes}`);
    const capped = await measureDiskUse(roots, { maxEntries: 2, timeLimitMs: 5000 });
    assert.deepEqual([capped.complete, capped.entries], [false, 3]);
  });

  it('names a folder that hides its contents from the host', { skip: (!POSIX || ROOT) && 'needs POSIX permissions as a non-root user' }, async (t) => {
    const root = tmpDir(t, 'ai-sandbox-disk-');
    const locked = path.join(root, 'sub', 'locked');
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(locked, 'f'), 'x');
    // Writable and searchable, but not listable: an agent can still fill it by name.
    fs.chmodSync(locked, 0o300);
    try {
      const use = await measureDiskUse([{ path: root, label: '/workspace' }], { maxEntries: 100, timeLimitMs: 5000 });
      assert.equal(use.hidden, '/workspace/sub/locked');
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('kills the container once its writable trees exceed the byte limit and says why', async (t) => {
    const root = tmpDir(t, 'ai-sandbox-disk-');
    fs.writeFileSync(path.join(root, 'flood'), Buffer.alloc(256 * 1024, 1));
    const { commands } = fakeDocker(t, closeOnKill);
    const result = await executeDockerRun(['run'], {
      containerName: 'test-sandbox',
      diskWatch: { roots: [{ path: root, label: '/workspace' }], maxBytes: 64 * 1024, maxEntries: 100, intervalMs: 5 },
    });
    assert.deepEqual(commands, [['kill', 'test-sandbox']]);
    assert.match(result.diskLimitExceeded.reason, /^\/workspace holds \d+ bytes, over the 65536 bytes limit\.$/);
    assert.equal(result.diskLimitExceeded.entries, 1);
    // An agent's own limit breach is neither a timeout nor an interruption from outside.
    assert.deepEqual([result.exitCode, result.timedOut, result.interrupted], [137, false, false]);
  });

  it('leaves a run within its limits alone, then stops it for too many entries', async (t) => {
    const root = tmpDir(t, 'ai-sandbox-disk-');
    fs.writeFileSync(path.join(root, 'strategy.js'), 'x');
    const { commands } = fakeDocker(t, closeOnKill);
    const run = executeDockerRun(['run'], {
      containerName: 'test-sandbox',
      diskWatch: { roots: [{ path: root, label: '/workspace' }], maxBytes: 1 << 20, maxEntries: 10, intervalMs: 5 },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(commands, []);
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(root, `f${i}`), '');
    const result = await run;
    assert.deepEqual(commands, [['kill', 'test-sandbox']]);
    assert.equal(result.diskLimitExceeded.reason, '/workspace holds more than 10 files and folders.');
  });
});

describe('Sandbox launch', () => {
  async function fakeLiteLLM(t) {
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  }

  function sandboxOptions(t, litellmBaseUrl, extra) {
    return {
      cli: 'codex', model: 'm', workspace: tmpDir(t, 'ai-sandbox-ws-'), prompt: 'go', captureOutput: true, quiet: true,
      litellmBaseUrl, litellmApiKey: 'sk-gateway-key-for-the-test-0123', ...extra,
    };
  }

  function mockDockerCli(t) {
    t.mock.method(childProcess, 'execFileSync', (cmd, args) => {
      if (args[0] === 'image') return '';
      throw new Error('no docker network here');
    });
  }

  it('tells shouldLaunch the network the container would get and starts nothing when declined', async (t) => {
    const litellm = await fakeLiteLLM(t);
    mockDockerCli(t);
    const { launches } = fakeDocker(t);
    const seen = [];
    await assert.rejects(runSandbox(sandboxOptions(t, litellm, {
      shouldLaunch(launch) {
        seen.push(launch);
        return false;
      },
    })), { code: 'SANDBOX_LAUNCH_DECLINED' });
    assert.deepEqual(seen, [{ network: 'open', dockerNetwork: 'bridge' }]);
    assert.equal(launches.length, 0);
  });

  it('gives an llm-only container its proxy socket for its owner only', { skip: !POSIX && 'Unix sockets' }, async (t) => {
    const litellm = await fakeLiteLLM(t);
    mockDockerCli(t);
    const seen = [];
    const modes = [];
    const { child } = fakeDocker(t);
    childProcess.spawn.mock.mockImplementation((cmd, args) => {
      const mount = args.find((a) => a.endsWith(':/run/ai-sandbox/llm-proxy.sock'));
      const socket = mount.slice(0, mount.lastIndexOf(':'));
      modes.push(fs.statSync(socket).mode & 0o777, fs.statSync(path.dirname(socket)).mode & 0o777);
      seen.push(args[args.indexOf('--network') + 1]);
      setImmediate(() => child.emit('close', 0, null));
      return child;
    });
    await runSandbox(sandboxOptions(t, litellm, {
      network: 'llm-only',
      shouldLaunch(launch) {
        seen.push(launch);
        return true;
      },
    }));
    assert.deepEqual(seen, [{ network: 'llm-only', dockerNetwork: 'none' }, 'none']);
    assert.deepEqual(modes, [0o600, 0o700]);
  });

  it('stops a sandbox whose workspace and session history outgrow the disk limit, and records why', async (t) => {
    const litellm = await fakeLiteLLM(t);
    mockDockerCli(t);
    const { launches } = fakeDocker(t, closeOnKill);
    const opts = sandboxOptions(t, litellm, {
      maxFileSize: 2 ** 30,
      diskLimit: { bytes: 64 * 1024, entries: 1000, intervalMs: 5 },
      transcriptOut: path.join(tmpDir(t, 'ai-sandbox-logs-'), 'a.attempt-1.jsonl'),
      summaryOut: path.join(tmpDir(t, 'ai-sandbox-bills-'), 'summary.json'),
    });
    fs.writeFileSync(path.join(opts.workspace, 'flood'), Buffer.alloc(256 * 1024, 1));
    const result = await runSandbox(opts);
    const args = launches[0];
    assert.equal(args[args.indexOf('--ulimit') + 1], 'fsize=1073741824');
    assert.match(result.diskLimitExceeded.reason, /^\/workspace and \/session-history hold \d+ bytes, over the 65536 bytes limit\.$/);
    assert.deepEqual([result.exitCode, result.interrupted], [137, false]);
    assert.deepEqual(JSON.parse(fs.readFileSync(opts.summaryOut, 'utf8')).diskLimitExceeded, result.diskLimitExceeded);
  });
});
