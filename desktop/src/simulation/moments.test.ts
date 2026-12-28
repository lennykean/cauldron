import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Moment, TimelineNews } from '@cauldron/api-client';
import { TestClock } from './clock.ts';
import { startKit, until, type Kit } from './test-kit.ts';

const run = async ({ docker }: Kit, name: string) => {
  const { Id } = await docker.containers.create({ name, Image: 'redis:alpine' });
  await docker.containers.start(Id);
  return Id;
};

/** Follows the timeline until the test ends. */
async function follow(t: { after(action: () => void): void }, { cauldron }: Kit) {
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const known = new Map<string, Moment>();
  const lines: TimelineNews[] = [];
  const stream = await cauldron.state.follow({ signal: stopped.signal });
  void (async () => {
    for await (const news of stream) {
      lines.push(news);
      for (const moment of news.moments) known.set(moment.id, moment);
      for (const id of news.removed) known.delete(id);
    }
  })().catch(() => {});
  return { known, lines };
}

test('saves on its own, and says what has happened in between', async (t) => {
  const kit = await startKit(t, { speed: 20, images: ['redis:alpine'] });
  const { known, lines } = await follow(t, kit);
  await run(kit, 'cache');
  await until(() => [...known.values()].some(({ events }) => events.some(({ action, name }) => action === 'start' && name === 'cache')));
  const last = [...known.values()].at(-1)!;
  assert.equal(last.cause, 'time');
  assert.equal(lines.at(-1)!.current, last.id);
  assert.deepEqual((await kit.cauldron.state.inspect(last.id)).containers.map(({ State }) => State), ['running']);
});

test('going back brings containers back, and can be undone', async (t) => {
  const kit = await startKit(t, { speed: 20, images: ['redis:alpine'] });
  const { docker, cauldron } = kit;
  const { known, lines } = await follow(t, kit);
  const reloads: string[] = [];
  const events = await docker.events({ filters: { type: ['container', 'daemon'] } });
  void (async () => {
    for await (const { Action, Type } of events) if (Type === 'daemon') reloads.push(Action);
  })().catch(() => {});
  t.after(() => events.cancel().catch(() => {}));

  await run(kit, 'cache');
  const names = async () => (await docker.containers.list({ all: true })).map(({ Names, State }) => `${Names![0]} ${State}`).sort();
  const before = await cauldron.state.save({ name: 'before' });
  assert.equal(before.name, 'before');
  await docker.containers.remove('cache', { force: true });
  await run(kit, 'other');
  const { saved } = await cauldron.state.restore(before.id);
  assert.deepEqual(await names(), ['/cache running']);
  assert.equal(saved?.cause, 'restore');
  assert.ok(saved!.events.some(({ action, name }) => action === 'destroy' && name === 'cache'));
  await until(() => reloads.length > 0);
  assert.equal(lines.at(-1)!.current, before.id);
  // The ID in the moment is the one that the container has now.
  const [then] = (await cauldron.state.inspect(before.id)).containers;
  assert.equal((await docker.containers.inspect('cache')).Id, then!.Id);

  await cauldron.state.restore(saved!.id);
  assert.deepEqual(await names(), ['/other running']);
  await until(() => lines.at(-1)!.current === saved!.id);
  assert.ok(known.has(saved!.id));
});

test('names, removes and refuses', async (t) => {
  const { cauldron } = await startKit(t, { speed: 20 });
  const first = await cauldron.state.save();
  const second = await cauldron.state.save({ name: 'second' });
  const third = await cauldron.state.save();
  await cauldron.state.rename(second.id, null);
  assert.equal((await cauldron.state.inspect(second.id)).name, null);
  await cauldron.state.remove(second.id);
  assert.equal((await cauldron.state.inspect(third.id)).parent, first.id);
  await assert.rejects(cauldron.state.remove(third.id), { status: 409 });
  await assert.rejects(cauldron.state.restore('nothing'), { status: 404 });
  await cauldron.state.configure({ automatic: false, limit: 1 });
  await assert.rejects(cauldron.state.save(), /no space left/);
});

test('a file becomes a moment without a parent', async (t) => {
  const { cauldron } = await startKit(t, { speed: 20 });
  const moment = await cauldron.state.save({ name: 'to share' });
  const { data, size } = await cauldron.state.download(moment.id);
  assert.equal(size, null);
  const opened = await cauldron.state.open(data);
  assert.deepEqual([opened.cause, opened.parent, opened.name], ['file', null, 'to share']);
  await assert.rejects(cauldron.state.open(new Blob(['a photo']).stream()), /not a saved machine/);
});

test('the timeline gets thinner, but not where something begins, ends or went wrong', async (t) => {
  const clock = new TestClock();
  const { cauldron } = await startKit(t, { clock });
  await cauldron.state.configure({ automatic: false });
  const all = async () => {
    const reader = (await cauldron.state.follow()).getReader();
    const { value } = await reader.read();
    await reader.cancel();
    return value!.moments;
  };
  const ids: string[] = [];
  for (let i = 0; i < 100; i++) {
    ids.push((await cauldron.state.save()).id);
    await clock.pass(1000);
  }
  // One for each second of the last minute, and one for each ten seconds before it.
  assert.equal((await all()).length, 60 + 4 + 1);
  const [begin] = (await all()).slice(-20);
  const { saved } = await cauldron.state.restore(begin!.id);
  await clock.pass(30 * 60_000);
  await cauldron.state.save({ name: 'later' });
  const left = await all();
  for (const { id } of [begin!, saved!]) assert.ok(left.some((moment) => moment.id === id));
  assert.ok(left.length < 10, `${left.length} moments`);
  const known = new Set(left.map(({ id }) => id));
  assert.ok(left.every(({ parent }) => parent === null || known.has(parent)));
});
