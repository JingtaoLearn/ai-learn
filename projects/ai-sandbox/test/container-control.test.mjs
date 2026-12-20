import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { executeDockerRun, parseMemUsage } from '../src/docker.mjs';

test('a live CPU adjustment keeps the job running and pause waits for the named container to stop', async t => {
  const commands = [];
  const child = new EventEmitter();
  const stopped = Promise.withResolvers();
  t.mock.method(childProcess, 'spawn', () => child);
  t.mock.method(childProcess, 'execFile', (command, args, opts, callback) => {
    commands.push([command, ...args]);
    if (args[0] === 'stop') stopped.resolve();
    callback(null, '', '');
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const pause = new AbortController();
  let control;
  let finished = false;
  const run = executeDockerRun(['run'], {
    containerName: 'test-sandbox', signal: pause.signal,
    onCpuControl(update) {
      control = update;
      return () => { control = undefined; };
    },
  }).then(result => { finished = true; return result; });
  await control(0.5);
  assert.equal(finished, false);
  pause.abort();
  await stopped.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  child.emit('close', 143);
  const result = await run;
  assert.deepEqual([result.timedOut, result.interrupted], [false, true]);
  assert.equal(control, undefined);
  assert.deepEqual(commands, [
    ['docker', 'update', '--cpus', '0.5', 'test-sandbox'],
    ['docker', 'stop', '--time', '10', 'test-sandbox'],
  ]);
});

test('captured output reaches the observer while the container is still running', async t => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const seen = [];
  const run = executeDockerRun(['run'], {
    captureOutput: true,
    onOutput(stream, text) {
      seen.push([stream, text]);
      if (text === 'boom') throw new Error('log disk full');
    },
  });
  child.stdout.emit('data', Buffer.from('step 1\n'));
  child.stderr.emit('data', Buffer.from('boom'));
  assert.deepEqual(seen, [['stdout', 'step 1\n'], ['stderr', 'boom']]);
  child.stdout.emit('data', Buffer.from('step 2\n'));
  child.emit('close', 0);
  const result = await run;
  assert.equal(result.stdout, 'step 1\nstep 2\n');
  assert.equal(result.stderr, 'boom');
  assert.equal(result.interrupted, false);
  assert.equal(seen.length, 3);
});

test('the memory probe reads only this job\'s container and is withdrawn when the job ends', async t => {
  const commands = [];
  let fail = false;
  const child = new EventEmitter();
  t.mock.method(childProcess, 'spawn', () => child);
  t.mock.method(childProcess, 'execFile', (command, args, opts, callback) => {
    commands.push([command, ...args]);
    if (fail) callback(new Error('daemon busy'), '', '');
    else callback(null, '1.5GiB / 4GiB\n', '');
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  let read;
  const run = executeDockerRun(['run'], {
    containerName: 'test-sandbox',
    onMemoryProbe(probe) {
      read = probe;
      return () => { read = undefined; };
    },
  });
  assert.equal(await read(), 1.5 * 2 ** 30);
  assert.deepEqual(commands, [['docker', 'stats', '--no-stream', '--format', '{{.MemUsage}}', 'test-sandbox']]);
  // An unreadable reading is unknown, never zero.
  fail = true;
  assert.equal(await read(), null);
  child.emit('close', 0);
  await run;
  assert.equal(read, undefined);
});

test('memory use parses from docker stats in binary and decimal units', () => {
  assert.equal(parseMemUsage('512MiB / 4GiB'), 512 * 2 ** 20);
  assert.equal(parseMemUsage('1.953GiB / 4GiB'), Math.round(1.953 * 2 ** 30));
  assert.equal(parseMemUsage('0B / 0B'), 0);
  assert.equal(parseMemUsage('12.5MB / 4GB'), 12.5e6);
  assert.equal(parseMemUsage('-- / --'), null);
  assert.equal(parseMemUsage(''), null);
});
