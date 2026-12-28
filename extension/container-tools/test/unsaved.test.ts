import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ContainerSummary } from '@cauldron/api-client';
import { aroundOf, type WorkPlace } from '../../shared/src/ending.ts';
import { answerForUnsaved, askForUnsaved } from '../unsaved.ts';

function target(name: string, id: string, project?: string): WorkPlace {
  const Labels: Record<string, string> = project ? { 'cauldron.environment': project } : {};
  return aroundOf({ Names: ['/' + name], Id: id, Labels } as ContainerSummary).place!;
}

// Each browser document has a client ID. A second window can have the same project or container.
function browser(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held: { name: string; clientId: string }[] = [];
  const channels = new Set<Channel>();
  let clientId = '';
  class Channel {
    constructor() { channels.add(this); }
    onmessage?: (event: { data: unknown }) => void;
    postMessage(data: unknown) {
      for (const peer of channels) if (peer !== this) queueMicrotask(() => peer.onmessage?.({ data }));
    }
    close() { channels.delete(this); }
  }
  const locks = {
    request(name: string, _options: unknown, run: () => Promise<void>) {
      const lock = { name, clientId };
      held.push(lock);
      return run().then(() => held.splice(held.indexOf(lock), 1));
    },
    async query() { return { held: [...held] }; },
  };
  for (const [key, value] of Object.entries({ navigator: { locks }, BroadcastChannel: Channel })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  return function open(client: string, place: WorkPlace) {
    clientId = client;
    const calls: boolean[] = [];
    const update = answerForUnsaved(place, async (save) => {
      calls.push(save);
      return save ? [] : ['/' + client];
    });
    return {
      calls,
      rename(name: string) {
        clientId = client;
        place.name = name;
        update?.();
      },
    };
  };
}

test('Stop follows both editors of a renamed container, even with a stale display name', async (t) => {
  const open = browser(t);
  const first = open('one', target('web', 'a'));
  const other = open('two', target('web', 'a'));
  first.rename('archive');
  other.rename('archive');
  const next = open('next', target('web', 'b'));
  assert.deepEqual(await askForUnsaved(target('archive', 'a')), { windows: 2, silent: 0, files: ['/one', '/two'] });
  assert.deepEqual(await askForUnsaved(target('web', 'b')), { windows: 1, silent: 0, files: ['/next'] });
  assert.deepEqual(await askForUnsaved(target('web', 'a'), true), { windows: 2, silent: 0, files: [] });
  assert.deepEqual(first.calls, [false, true]);
  assert.deepEqual(other.calls, [false, true]);
  assert.deepEqual(next.calls, [false]);
});

test('projects keep their name while work container IDs change', async (t) => {
  const open = browser(t);
  const project = open('project', { ...target('shop-dev', 'old', 'shop'), container: 'old' });
  const plain = open('plain', target('shop', 'plain-id'));
  const rebuilt = target('shop-dev', 'new', 'shop');
  assert.deepEqual(rebuilt, { name: 'shop', isEnvironment: true });
  assert.deepEqual(await askForUnsaved(rebuilt, true), { windows: 1, silent: 0, files: [] });
  assert.deepEqual(project.calls, [true]);
  assert.deepEqual(plain.calls, []);
});

test('name-only callers still find the right editor after a rename', async (t) => {
  const open = browser(t);
  const first = open('one', target('web', 'a'));
  first.rename('archive');
  const next = open('next', target('web', 'b'));
  await Promise.resolve();
  assert.deepEqual(await askForUnsaved({ name: 'archive', isEnvironment: false }), { windows: 1, silent: 0, files: ['/one'] });
  assert.deepEqual(await askForUnsaved({ name: 'web', isEnvironment: false }, true), { windows: 1, silent: 0, files: [] });
  assert.deepEqual(first.calls, [false]);
  assert.deepEqual(next.calls, [true]);
});

test('an older window with only a name can report changes but cannot confirm ownership for Save and Stop', async (t) => {
  const open = browser(t);
  const name = 'window in container web';
  void navigator.locks.request(name, { mode: 'shared' }, () => new Promise<never>(() => {}));
  const old = new BroadcastChannel('cauldron-unsaved');
  const calls: boolean[] = [];
  old.onmessage = ({ data }) => {
    if (data.place !== name) return;
    calls.push(data.save);
    old.postMessage({ answers: data.asks, files: data.save ? [] : ['/older'] });
  };
  const next = open('next', target('web', 'b'));
  assert.deepEqual(await askForUnsaved(target('web', 'b'), true), { windows: 2, silent: 0, files: ['/older'] });
  old.close();
  assert.deepEqual(calls, [false]);
  assert.deepEqual(next.calls, [true]);
});

test('an older caller using the previous message format reaches only the current name', async (t) => {
  const open = browser(t);
  const first = open('one', target('web', 'a'));
  first.rename('archive');
  const next = open('next', target('web', 'b'));
  const channel = new BroadcastChannel('cauldron-unsaved');
  const replies: unknown[] = [];
  channel.onmessage = ({ data }) => replies.push(data);
  channel.postMessage({ asks: 'legacy', place: 'window in container web', save: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  channel.close();
  assert.deepEqual(replies, [{ answers: 'legacy', files: [] }]);
  assert.deepEqual(first.calls, []);
  assert.deepEqual(next.calls, [true]);
});

test('a failed Save and Stop answer leaves the window unconfirmed', async (t) => {
  browser(t);
  const place = target('web', 'a');
  answerForUnsaved(place, async () => { throw new Error('Save failed'); });
  const left = askForUnsaved(place, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  assert.deepEqual(await left, { windows: 1, silent: 1, files: [] });
});

test('the ID selects only the new owner before the old window receives the rename event', async (t) => {
  const open = browser(t);
  const first = open('first', target('web', 'a'));
  const next = open('next', target('web', 'b'));
  assert.deepEqual(await askForUnsaved(target('web', 'b'), true), { windows: 1, silent: 0, files: [] });
  assert.deepEqual(first.calls, []);
  assert.deepEqual(next.calls, [true]);
});
