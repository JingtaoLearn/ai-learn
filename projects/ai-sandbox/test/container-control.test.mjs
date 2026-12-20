import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { executeDockerRun } from '../src/docker.mjs';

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
