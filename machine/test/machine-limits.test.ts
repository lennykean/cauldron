// The engine replays its settings after the kernel has loaded but before it releases the workers.
import { platform } from '#platform';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Containers } from '../src/containers.ts';
import { MemoryFiles } from '../src/files.ts';
import { EBUSY, Kernel } from '../src/kernel.ts';
import { listAll } from '../src/list.ts';
import { Machine } from '../src/machine.ts';
import { wrapPort } from '../src/platform.ts';
import { Caller } from '../src/rpc.ts';
import { exitWith, wasmProgram } from './modules.ts';
import { spec } from './storage/rig.ts';

const MiB = 2 ** 20;

// Give two pending programs synthetic resident counts. Workers stay frozen throughout.
async function reportMemory(kernel: Kernel) {
  const containers = new Containers(kernel, new MemoryFiles(kernel), []);
  for (let i = 0; i < 2; i++) {
    const container = spec(String(i), 'empty');
    await containers.create(container);
    containers.addFiles(container.id, [['/bin/sh', { content: wasmProgram({ main: exitWith(0) }), mode: 0o755 }]]);
    await containers.start(container);
  }
  for (const process of listAll(kernel, () => undefined).processes) {
    kernel.with(32, (address) => {
      new Uint32Array(kernel.memory.buffer, address, 8).set([600 * MiB, 600 * MiB, 0, 0, 0, 0, 0, 0]);
      kernel.host.counted(process.number, address);
    });
  }
}

test('cold resume keeps the saved CPU and memory limits when memory use exceeds the budget', { timeout: 20_000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-limits-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const storage = { folder };
  const limits = { cpus: 2, memory: 1100 * MiB };
  const before = await Machine.start({ storage });
  try {
    assert.equal(await before.setMachineLimits(limits), true);
    assert.ok(await before.saveCheckpoint({ freeze: true }));
  } finally {
    await before.stop();
  }

  // Run the new kernel thread here so we can report memory without allocating over a GiB.
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  const parent = wrapPort(port2);
  t.mock.method(platform.parent, 'post', parent.post);
  t.mock.method(platform.parent, 'listen', parent.listen);
  const calls = t.mock.method(Kernel.prototype, 'check');
  const ready = Promise.withResolvers<void>();
  const caller = new Caller(wrapPort(port1), (news, value) => {
    if (news === 'ready') ready.resolve();
    if (news === 'panic') {
      ready.reject(new Error(value));
      caller.fail(new Error(value));
    }
  });
  await import('../src/kernel-thread.ts');
  port1.postMessage({ storage });
  await ready.promise;
  try {
    await caller.call('restoreCheckpoint', { keepFrozen: true });
    const kernel = calls.mock.calls[0].this as Kernel;
    calls.mock.restore();
    const { host } = kernel;
    await reportMemory(kernel);
    assert.equal(host.set_machine_limits(2, 1100), -EBUSY);
    assert.equal(await caller.call('setMachineLimits', limits), true);
    assert.deepEqual(await caller.call('machineLimits'), limits);
    assert.equal(host.set_machine_limits(1, 1024), -EBUSY);
    assert.equal(host.set_machine_limits(1, 1100), 0);
    await caller.call('abortRestore');
  } finally {
    await caller.call('stop');
  }
});
