import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { CauldronClient, errorResponse } from '@cauldron/api-client';
import { startKit, until } from '../simulation/test-kit.ts';
import { Timeline } from './timeline.ts';

async function start(t: TestContext) {
  const kit = await startKit(t, { speed: 20, images: ['redis:alpine'] });
  const timeline = new Timeline(kit.cauldron, kit.docker);
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  void timeline.follow(stopped.signal);
  await until(() => timeline.state.get().known);
  const run = async (name: string) => kit.docker.containers.start((await kit.docker.containers.create({ name, Image: 'redis:alpine' })).Id);
  const names = () => timeline.since.get().map(({ action, name }) => `${action} ${name}`);
  return { ...kit, timeline, run, names };
}

test('what has happened belongs to the present until a moment knows it', async (t) => {
  const { cauldron, timeline, run, names } = await start(t);
  await cauldron.state.configure({ automatic: false });
  await cauldron.state.save();
  await until(() => timeline.state.get().moments.length > 0);
  await run('cache');
  await until(() => names().includes('start cache'));
  const { id, events } = await cauldron.state.save({ name: 'cache runs' });
  assert.ok(events.some(({ action }) => action === 'start'));
  await until(() => timeline.state.get().current === id);
  assert.deepEqual(names(), []);
});

test('going back says what it did, and offers the way back', async (t) => {
  const { cauldron, docker, timeline, run, names } = await start(t);
  await cauldron.state.configure({ automatic: false });
  const empty = await cauldron.state.save({ name: 'empty' });
  await until(() => timeline.state.get().moments.some(({ id }) => id === empty.id));
  await run('cache');
  await until(() => names().includes('start cache'));
  await timeline.restore(empty);
  const { to, saved, pause } = timeline.returned.get()!;
  assert.deepEqual([to.name, saved?.cause, pause > 0], ['empty', 'restore', true]);
  assert.deepEqual(await docker.containers.list({ all: true }), []);
  await until(() => timeline.state.get().current === empty.id);
  // Whatever the machine did to go back is nothing that has happened.
  assert.deepEqual(names(), []);
  await timeline.restore(saved!);
  assert.deepEqual((await docker.containers.list({ all: true })).map(({ Names, State }) => [Names, State]), [[['/cache'], 'running']]);
});

test('health checks are not what has happened, but programs that somebody runs are', async (t) => {
  const { cauldron, docker, timeline, names } = await start(t);
  await cauldron.state.configure({ automatic: false });
  const check = { Test: ['CMD-SHELL', 'redis-cli ping'], Interval: 1e9 };
  const { Id } = await docker.containers.create({ name: 'cache', Image: 'redis:alpine', Healthcheck: check });
  await docker.containers.start(Id);
  await until(async () => (await docker.containers.inspect(Id)).State.Health?.Status === 'healthy');
  const exec = await docker.exec.create(Id, { Cmd: ['redis-cli', 'dbsize'] });
  await docker.exec.start(exec.Id);
  await until(() => names().some((name) => name.startsWith('exec_die')));
  await sleep(200);
  assert.deepEqual([...new Set(names().map((name) => name.trim()))], ['create cache', 'start cache', 'health_status: healthy cache', 'exec_start: redis-cli dbsize cache', 'exec_die cache']);
  assert.equal(timeline.since.get().filter(({ action }) => action === 'exec_die').length, 1);
});

test('an engine that cannot save says so, and is not asked again', async (t) => {
  const { docker } = await start(t);
  const timeline = new Timeline(new CauldronClient({ request: async () => errorResponse(404, 'page not found') }), docker);
  await timeline.follow(new AbortController().signal);
  const { known, supported } = timeline.state.get();
  assert.deepEqual({ known, supported }, { known: true, supported: false });
});

test('what no moment knows has not happened once the machine went back', async (t) => {
  const { cauldron, docker, timeline, names } = await start(t);
  await cauldron.state.configure({ automatic: false });
  const { id } = await cauldron.state.save();
  await docker.volumes.create({ Name: 'lost' });
  await until(() => names().includes('create lost'));
  await cauldron.state.restore(id, { save: false });
  await until(() => names().length === 0);
  assert.deepEqual(timeline.since.get(), []);
});

test('what there was at a moment is asked for once', async (t) => {
  const { cauldron, timeline } = await start(t);
  const { id } = await cauldron.state.save();
  assert.equal(timeline.details(id), timeline.details(id));
  await assert.rejects(timeline.details('nothing'), /no moment/);
  await assert.rejects(timeline.details('nothing'), /no moment/);
});
