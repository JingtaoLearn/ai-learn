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
  assert.equal((await run).timedOut, false);
  assert.equal(control, undefined);
  assert.deepEqual(commands, [
    ['docker', 'update', '--cpus', '0.5', 'test-sandbox'],
    ['docker', 'stop', '--time', '10', 'test-sandbox'],
  ]);
});
