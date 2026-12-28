// Inject failures in the disk worker without changing the storage used by the next worker.
import { platform } from '#platform';
import { getEnvironmentData } from 'node:worker_threads';
import { Kernel } from '../../src/kernel.ts';
import { StoreHistory } from '../../src/store-history.ts';
import { EIO, ENOSPC, StoreError } from '../../src/stores.ts';

const { fault, budget } = getEnvironmentData('diskFault') as { fault: string; budget?: Uint32Array };

if (fault === 'partial write' || fault === 'failed flush' || fault === 'mount write') {
  const { open } = StoreHistory.prototype;
  StoreHistory.prototype.open = async function (name, access) {
    const store = await open.call(this, name, access);
    if (access !== 'change') return store;
    if (fault === 'mount write') {
      if (!/^(copy-)?container-[0-9a-f]{64}\.json$/.test(name) || !budget || !Atomics.exchange(budget, 0, 0)) return store;
    } else if (!name.endsWith('disk.json')) return store;
    const { write } = store;
    if (fault !== 'failed flush') store.write = (bytes, at) => {
      write(bytes.subarray(0, 11), at);
      throw new StoreError(ENOSPC, fault);
    };
    else store.flush = () => { throw new StoreError(EIO, fault); };
    return store;
  };
}

if (fault === 'overlap') {
  const { listen } = platform.parent;
  const both = Promise.withResolvers<void>();
  let received = 0;
  platform.parent.listen = (handler) => listen((message) => {
    handler(message);
    if (message.method === 'setSize' && ++received === 2) both.resolve();
  });
  const { space } = StoreHistory.prototype;
  let started = false;
  StoreHistory.prototype.space = async function () {
    if (started) await both.promise;
    started = true;
    return space.call(this);
  };
}

if (['measurement', 'probe', 'writer'].includes(fault) && budget) {
  const { space } = StoreHistory.prototype;
  let reads = 0;
  StoreHistory.prototype.space = async function () {
    // First the worker starts, then it measures before and after the resize.
    if (++reads === 3 || (fault === 'probe' && reads === 4)) throw new Error('Cannot measure storage');
    return { ...await space.call(this), free: 10e9 };
  };
  // Pause at the old aggregate count or just before applying the new limit. The
  // caller can then write a file while the worker handles the failed measurement.
  const word = new Int32Array(budget.buffer);
  const pause = () => {
    if (fault !== 'writer' || reads < 3 || Atomics.compareExchange(word, 0, 0, 1) !== 0) return;
    Atomics.notify(word, 0);
    if (Atomics.wait(word, 0, 1, 5000) === 'timed-out') throw new Error('Missing write');
  };
  // Record the arguments of the real kernel before the next measurement can repair them.
  const { imports } = Kernel.prototype;
  Kernel.prototype.imports = function (name) {
    const exports = imports.call(this, name);
    if (name === 'disk') {
      const count = exports.used_space as Kernel['disk']['used_space'];
      exports.used_space = () => {
        const total = count();
        pause();
        return total;
      };
      const apply = exports.set_space as Kernel['disk']['set_space'];
      exports.set_space = (limit: number, others: number, room: number) => {
        pause();
        apply(limit, others, room);
        if (fault !== 'writer') budget.set([limit, room]);
      };
    }
    return exports;
  };
}

await import('../../src/disk-worker.ts');
