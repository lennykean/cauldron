import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import type { CauldronClient, Kept } from '@cauldron/api-client';
import type { DockerStore } from '@cauldron/shared';

// The extension host supplies the focus flag and the event emitter.
const vscode = 'export const window = { state: { focused: true } }; export class EventEmitter { fire() {} dispose() {} }';
const hooks = registerHooks({
  resolve: (name, context, next) => (name === 'vscode' ? { url: 'data:text/javascript,' + encodeURIComponent(vscode), shortCircuit: true } : next(name, context)),
});
const { Sizes } = await import('../src/sizes.ts');
hooks.deregister();

function watch(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads: PromiseWithResolvers<Kept>[] = [];
  let notify: (() => void) | undefined;
  const client = {
    kept() {
      const read = Promise.withResolvers<Kept>();
      reads.push(read);
      return read.promise;
    },
  } as CauldronClient;
  const store = {
    subscribe(listener: () => void) {
      notify = listener;
      return () => { notify = undefined; };
    },
  } as DockerStore;
  const sizes = new Sizes(client, store);
  t.after(() => sizes.dispose());
  const tick = (ms = 1000) => t.mock.timers.tick(ms);
  async function answer(index: number, size: number) {
    reads[index]!.resolve({
      total: null,
      things: [{ kind: 'volume', id: 'data', names: [], project: null, size, layers: [], neededBy: [], isBusy: false, lastUsed: null, lastUser: null, returns: 'never', isOurs: false }],
      layers: [],
    });
    await settle();
  }
  return { sizes, changed: () => notify?.(), reads, tick, answer };
}

test('changes during a count keep the useful result and the next scheduled refresh', async (t) => {
  const { sizes, changed, reads, tick, answer } = watch(t);
  tick();
  for (let i = 0; i < 20; i++) {
    tick(100);
    changed();
  }
  await answer(0, 7);
  assert.equal(sizes.ofVolume('data'), '7 B');
  tick(999);
  assert.equal(reads.length, 1);
  tick(1);
  assert.equal(reads.length, 2);
  await answer(1, 9);
  assert.equal(sizes.sumOfVolumes(), '9 B');
});

test('a late answer cannot replace a newer count', async (t) => {
  const { sizes, changed, tick, answer } = watch(t);
  tick();
  changed();
  tick();
  await answer(1, 9);
  await answer(0, 7);
  assert.equal(sizes.ofVolume('data'), '9 B');
  assert.equal(sizes.sumOfVolumes(), '9 B');
});
