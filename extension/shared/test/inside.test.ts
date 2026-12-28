import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DockerClient, errorResponse, jsonResponse } from '@cauldron/api-client';
import { ANY_SHELL, insideOf, programsIn } from '../src/inside.ts';

const titles = ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD'];
/** `[pid, parent, terminal, command]` */
const programs = (...rows: [number, number, string, string][]) =>
  programsIn({ Titles: titles, Processes: rows.map(([pid, parent, terminal, command]) => ['root', String(pid), String(parent), '0', '10:00', terminal, '00:00:00', command]) }).map(({ command }) => command);

test('a shell that waits is nothing to lose, but what somebody has started in it is', () => {
  assert.deepEqual(programs([1, 0, '?', 'sleep infinity'], [20, 0, 'pts/0', '/bin/bash'], [30, 0, 'pts/1', '-zsh'], [40, 0, 'pts/2', '/bin/busybox sh'], [50, 0, 'pts/3', ANY_SHELL.join(' ')]), []);
  assert.deepEqual(programs([1, 0, '?', 'sleep infinity'], [20, 0, 'pts/0', 'bash -l'], [21, 20, 'pts/0', 'npm test -- --watch'], [22, 21, 'pts/0', 'node jest.js']), ['npm test -- --watch']);
  // A task has no shell around it, or one with a command.
  assert.deepEqual(programs([1, 0, '?', 'sleep infinity'], [20, 0, 'pts/0', 'npm run dev'], [30, 0, 'pts/1', 'bash -c make && ./app'], [31, 30, 'pts/1', 'make']), ['npm run dev', 'bash -c make && ./app']);
});

test('what runs without a terminal belongs to the container', () => {
  assert.deepEqual(programs([1, 0, '?', 'nginx: master process'], [7, 1, '?', 'nginx: worker process'], [20, 0, '?', 'typescript-language-server']), []);
  // As with `docker run -it`.
  assert.deepEqual(programs([1, 0, 'pts/0', 'node'], [20, 0, 'pts/1', 'sh'], [21, 20, 'pts/1', 'vim notes']), ['vim notes']);
  assert.deepEqual(programs([1, 0, 'pts/0', '/bin/sh'], [8, 1, 'pts/0', 'vim notes']), ['vim notes']);
});

test('only a removed or stopped container can count as empty after a failed process lookup', async () => {
  const inspect = (status: number, message: string) => {
    const docker = new DockerClient({ request: async () => errorResponse(status, message) });
    return insideOf({ docker }, ['web']);
  };
  assert.deepEqual(await inspect(404, 'No such container: web'), []);
  assert.deepEqual(await inspect(409, 'container web is not running'), []);
  await assert.rejects(inspect(500, 'Process lookup failed'), /Process lookup failed/);
  await assert.rejects(inspect(404, 'page not found'), /page not found/);
  await assert.rejects(inspect(404, 'Process lookup unavailable'), /Process lookup unavailable/);
  await assert.rejects(inspect(409, 'Container is restarting'), /Container is restarting/);
});

test('a failed lookup blocks the action but does not hide warnings from other containers', async () => {
  const docker = new DockerClient({
    request: async ({ path }) => path.includes('/web/')
      ? jsonResponse(200, { Titles: ['PID', 'PPID', 'TTY', 'CMD'], Processes: [['1', '0', '?', 'init'], ['2', '0', 'pts/1', 'vim notes']] })
      : errorResponse(500, 'Lookup failed'),
  });
  const containers = ['db', 'web'];
  await assert.rejects(insideOf({ docker }, containers), /Lookup failed/);
  const failed: string[] = [];
  const inside = await insideOf({ docker }, containers, (id, error) => failed.push(`${id}: ${String(error)}`));
  assert.deepEqual(inside, [{ container: 'web', kind: 'program', what: 'vim notes' }]);
  assert.equal(failed.length, 1);
  assert.match(failed[0]!, /^db: .*Lookup failed$/);
});
