import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nameOf } from '@cauldron/shared';
import { startKit, until, type Kit } from '../simulation/test-kit.ts';
import { JoinedLogs } from './joined-logs.ts';

/** Prints a line about every number that it gets, with a pause in between. */
const script = (name: string, pause: number) => `i=0; while [ $i -lt 5 ]; do i=$((i+1)); echo "${name} $i"; sleep ${pause}; done; sleep 1000`;

async function run({ docker }: Kit, name: string, command: string): Promise<string> {
  const { Id } = await docker.containers.create({ name, Image: 'alpine', Cmd: ['sh', '-c', command] });
  await docker.containers.start(Id);
  return Id;
}

async function sources({ docker }: Kit) {
  const containers = await docker.containers.list({ all: true });
  return containers.map((container) => ({ id: container.Id, name: nameOf(container), index: 0, runs: container.State === 'running' })).sort((a, b) => a.name.localeCompare(b.name));
}

test('puts the lines of several containers into the order of time, old ones and new ones', async (t) => {
  const kit = await startKit(t, { images: ['alpine'] });
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  await run(kit, 'api', script('api', 0.1));
  await run(kit, 'web', script('web', 0.07));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const logs = new JoinedLogs(kit.docker, 1000, stopped.signal);
  await logs.follow(await sources(kit));
  assert.ok(logs.lines.length >= 4, 'what was there before comes at once');
  await until(() => logs.lines.length === 10);
  const times = logs.lines.map(({ time }) => time!);
  assert.deepEqual(times, times.toSorted((a, b) => a - b));
  assert.deepEqual(logs.lines.map(({ number }) => number), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const name of ['api', 'web']) assert.deepEqual(logs.lines.filter(({ source }) => source!.name === name).map(({ text }) => text), [1, 2, 3, 4, 5].map((i) => `${name} ${i}`));
});

test('goes on after a restart, takes in new containers, and keeps the lines of those that are gone', async (t) => {
  const kit = await startKit(t, { images: ['alpine'] });
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const first = await run(kit, 'api', 'echo hello; sleep 1000');
  const logs = new JoinedLogs(kit.docker, 1000, stopped.signal);
  const texts = () => logs.lines.map(({ source, text }) => `${source!.name}: ${text}`);
  await logs.follow(await sources(kit));
  // On a busy PC, the program has not written yet when the container runs.
  await until(() => texts().length > 0);
  assert.deepEqual(texts(), ['api: hello']);
  await kit.docker.containers.restart(first, { timeout: 0 });
  await logs.follow(await sources(kit));
  await until(() => texts().filter((text) => text === 'api: hello').length === 2);
  assert.ok(texts().includes('api: Started'));
  await run(kit, 'web', 'echo good morning; exit 3');
  await until(async () => (await sources(kit)).some(({ name, runs }) => name === 'web' && !runs));
  await kit.docker.containers.remove(first, { force: true });
  await logs.follow(await sources(kit));
  const fromWeb = () => texts().filter((text) => text.startsWith('web'));
  await until(() => fromWeb().length === 2);
  assert.deepEqual(fromWeb(), ['web: good morning', 'web: Exited with code 3']);
  assert.equal(texts()[0], 'api: hello');
});
