// Disk limits stay outside the timeline. Run with node --test test/timeline-disk.test.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Containers } from '../src/containers.ts';
import { Machine } from '../src/machine.ts';
import { Moments } from '../src/moments.ts';
import type { Pool } from '../src/pool.ts';
import { createRoom, isLeft } from '../src/shared-room.ts';
import { archive } from './storage/containers.ts';
import { startRig } from './storage/image.ts';

const MB = 1e6;

test('Timeline holds worker dispatch until the disk budget is installed', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-timeline-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const { kernel, files } = await startRig(t, { folder });
  // No programs. Observe dispatch directly so even a fast disk cannot hide an early release.
  const pool = {
    allAwake() {}, saveShared: () => [], takeSaved: () => [], leave() {}, load() {}, loadShared() {}, setThreads() {},
  } as unknown as Pool;
  let held = false;
  const moments = new Moments(kernel, pool, new Containers(kernel, files, []), [], {
    stores: files, check: false, onPanic: assert.fail,
    holdWorkers(hold) {
      const before = held;
      held = hold;
      return before;
    },
  });
  const { id } = await moments.save();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reopen = files.goOnAndReopen.bind(files);
  t.mock.method(files, 'goOnAndReopen', async () => {
    entered.resolve();
    await resume.promise;
    await reopen();
  });
  const restoring = moments.restore(id);
  await Promise.race([entered.promise, restoring]);
  assert.equal(held, true);
  resume.resolve();
  await restoring;
  assert.equal(held, false);
  held = true;
  await moments.restore(id);
  assert.equal(held, true, 'an earlier hold must survive rewind');
});

async function timeline(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-timeline-disk-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const room = createRoom();
  const log: string[] = [];
  const machine = await Machine.start({ storage: { folder, room }, onLog: (line) => log.push(line) });
  t.after(() => machine.stop());
  const write = (size: number) => machine.writeFiles({ volume: 'data' }, '/',
    archive([{ path: 'test', content: new Uint8Array(size).fill(1) }]), { keepKind: false });
  await write(1024);
  await machine.sync();
  const { used } = await machine.setDiskSize(1);
  return { machine, folder, room, log, write, size: used + MB };
}

test('Timeline applies a smaller disk limit to the first write', async (t) => {
  const { machine, write, size } = await timeline(t);
  const { id } = await machine.save();
  assert.equal((await machine.setDiskSize(size)).size, size);
  await machine.restore(id);
  // A space query would measure again and hide a stale kernel budget.
  await assert.rejects(write(4 * MB), /[Nn]o space left/);
});

test('Timeline applies a cleared disk limit to the first write', async (t) => {
  const { machine, write, size } = await timeline(t);
  assert.equal((await machine.setDiskSize(size)).size, size);
  const { id } = await machine.save();
  assert.equal((await machine.setDiskSize(null)).configured, false);
  await machine.restore(id);
  await write(4 * MB);
});

test('Timeline blocks growth on failed measurement and recovers without another request', async (t) => {
  const { machine, folder, room, log, write, size } = await timeline(t);
  const { id } = await machine.save();
  assert.equal((await machine.setDiskSize(size)).size, size);
  // The disk can still open the stores, but cannot stat every entry to measure them.
  const loop = join(folder, 'loop');
  symlinkSync('loop', loop);
  await machine.restore(id);
  assert.ok(!isLeft(room, 1));
  assert.match(log.join('\n'), /Cannot measure disk space after rewind.*ELOOP/);
  await assert.rejects(write(100_000), /[Nn]o space left/);
  // Drain any other measurement started when the live counts were invalidated.
  await assert.rejects(machine.setDiskSize(1), /ELOOP/);
  rmSync(loop);
  const end = performance.now() + 15_000;
  while (!isLeft(room, 100_000) && performance.now() < end) await sleep(50);
  assert.ok(isLeft(room, 100_000), 'the disk should measure again while nobody asks');
  await write(100_000);
  await assert.rejects(write(4 * MB), /[Nn]o space left/);
});
