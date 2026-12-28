// The real disk worker with failures at the store boundary.
import { platform } from '#platform';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setEnvironmentData } from 'node:worker_threads';
import { FileService } from '../src/file-service.ts';
import { Machine } from '../src/machine.ts';
import { isLeft } from '../src/shared-room.ts';
import { setUp } from './storage/image.ts';
import { Rig, volume } from './storage/rig.ts';

async function withFailure(t: TestContext, folder: string, fault: string, budget?: Uint32Array) {
  const { startWorker } = platform;
  const mock = t.mock.method(platform, 'startWorker', (script: string, options: Parameters<typeof startWorker>[1]) => {
    if (script !== 'disk-worker') return startWorker(script, options);
    setEnvironmentData('diskFault', { fault, budget });
    try {
      return startWorker('storage/faulty-disk', { base: import.meta.url });
    } finally {
      setEnvironmentData('diskFault', undefined);
    }
  });
  try {
    return await Rig.start({ folder });
  } finally {
    mock.mock.restore();
  }
}

for (const limit of [2e9, null]) {
  test(`a failed measurement after ${limit ? 'setting' : 'clearing'} a limit reports and applies the committed limit`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'cauldron-measure-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const path = join(folder, 'disk.json');
    if (limit === null) writeFileSync(path, JSON.stringify({ size: 3e9, configured: true }));
    const budget = new Uint32Array(new SharedArrayBuffer(8));
    const rig = await withFailure(t, folder, 'measurement', budget);
    try {
      const { size, configured, used, free, isDiskFull } = await rig.disk.setSize(limit);
      if (limit === null) assert.equal(existsSync(path), false);
      else assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { size: limit, configured: true });
      const expected = limit ?? used + 10e9;
      t.diagnostic(`size ${size} configured ${configured} full ${isDiskFull}, kernel limit and room in blocks ${budget}`);
      assert.deepEqual({ size, configured, free, isDiskFull }, { size: expected, configured: limit !== null, free: 0, isDiskFull: true });
      assert.deepEqual([...budget], [Math.ceil(expected / 4096), 0]);
      assert.equal(isLeft(rig.disk.room, 1), false);
      const next = await rig.disk.space();
      assert.equal(next.configured, configured);
      assert.equal(next.size, expected);
      assert.ok(next.free > 0 && isLeft(rig.disk.room, 1));
    } finally {
      await rig.stop();
    }
  });
}

test('a failed measurement keeps the kernel count of open and closed stores', async (t) => {
  const { folder, image } = await setUp(t);
  const budget = new Uint32Array(new SharedArrayBuffer(8));
  const rig = await withFailure(t, folder, 'measurement', budget);
  try {
    const root = await rig.create('a'.repeat(64), image);
    root.write('/large', new Uint8Array(1 << 20).fill(7));
    await rig.disk.sync();
    const before = await rig.disk.space();
    assert.ok(before.used >= 1 << 20);
    assert.equal((await rig.disk.space()).isDiskFull, true);
    assert.equal(rig.kernel.disk.used_space() * 4096, before.used);
    assert.equal(budget[1], 0);
    assert.equal((await rig.disk.space()).isDiskFull, false);
  } finally {
    await rig.stop();
  }
});

test('a write during a failed measurement still counts in the disk budget', async (t) => {
  const { folder, image } = await setUp(t);
  const gate = new Uint32Array(new SharedArrayBuffer(4));
  const word = new Int32Array(gate.buffer);
  const rig = await withFailure(t, folder, 'writer', gate);
  try {
    const root = await rig.create('c'.repeat(64), image);
    root.write('/warm', new Uint8Array(65536).fill(3));
    await rig.disk.sync();
    const before = await rig.disk.space();
    const measuring = rig.disk.space();
    Atomics.wait(word, 0, 0, 5000);
    assert.equal(Atomics.load(word, 0), 1);
    root.write('/during', new Uint8Array(32768).fill(7));
    const written = rig.kernel.disk.used_space();
    Atomics.store(word, 0, 2);
    Atomics.notify(word, 0);
    assert.equal((await measuring).isDiskFull, true);
    const after = rig.kernel.disk.used_space();
    t.diagnostic(`blocks before ${before.used / 4096}, after write ${written}, after failed measurement ${after}`);
    assert.ok(written * 4096 > before.used);
    assert.equal(after, written);
  } finally {
    await rig.stop();
  }
});

test('if both measurements fail, the disk refuses growth until a fresh reading', async (t) => {
  const { folder, image } = await setUp(t);
  const budget = new Uint32Array(new SharedArrayBuffer(8));
  const rig = await withFailure(t, folder, 'probe', budget);
  try {
    const root = await rig.create('d'.repeat(64), image);
    // An open store can still allocate from blocks it already has on disk.
    root.write('/warm', new Uint8Array(65536).fill(3));
    await rig.disk.sync();
    const limit = 2e9;
    const failed = await rig.disk.setSize(limit);
    assert.equal(failed.size, limit);
    assert.equal(failed.free, 0);
    assert.deepEqual([...budget], [Math.ceil(limit / 4096), 0]);
    assert.equal(isLeft(rig.disk.room, 1), false);
    const reserved = rig.kernel.disk.used_space();
    t.diagnostic(`last reading ${failed.used} bytes, kernel counts ${reserved} blocks with no room`);
    const bytes = new Uint8Array(32768).fill(7);
    assert.throws(() => root.write('/growth', bytes), /[Nn]o space/);
    const after = await rig.disk.space();
    t.diagnostic(`fresh reading ${after.used} bytes, kernel counts ${rig.kernel.disk.used_space()} blocks`);
    assert.equal(after.size, limit);
    assert.equal(after.isDiskFull, false);
    assert.equal(after.used, rig.kernel.disk.used_space() * 4096);
    assert.ok(after.free >= bytes.length && isLeft(rig.disk.room, bytes.length));
    root.write('/growth', bytes);
  } finally {
    await rig.stop();
  }
});

test('a failed preflight cannot shrink the disk below new writes in an open container', async (t) => {
  const { folder, image } = await setUp(t);
  const path = join(folder, 'disk.json');
  const previous = JSON.stringify({ size: 2e9, configured: true });
  writeFileSync(path, previous);
  const budget = new Uint32Array(new SharedArrayBuffer(8));
  const rig = await withFailure(t, folder, 'measurement', budget);
  try {
    const root = await rig.create('b'.repeat(64), image);
    const before = await rig.disk.space();
    const target = before.used + (1 << 20);
    root.write('/more', new Uint8Array(3 << 20).fill(7));
    await rig.disk.sync();
    const used = rig.kernel.disk.used_space() * 4096;
    assert.ok(used > target);
    try {
      await assert.rejects(rig.disk.setSize(target), /Cannot measure storage/);
    } finally {
      t.diagnostic(`previous use ${before.used}, now ${used}, requested ${target}, saved ${readFileSync(path, 'utf8')}`);
    }
    assert.equal(readFileSync(path, 'utf8'), previous);
    assert.equal(budget[0], Math.ceil(2e9 / 4096));
    assert.equal((await rig.disk.setSize(target)).size, 2e9);
    assert.equal((await rig.disk.setSize(1e9)).size, 1e9);
  } finally {
    await rig.stop();
  }
});

test('overlapping size changes each report their own result and the last one persists', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-overlap-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const rig = await withFailure(t, folder, 'overlap');
  try {
    // Both calls arrive while a previous measurement is still reading the folder.
    const { disk } = rig;
    const [, first, last] = await Promise.all([disk.space(), disk.setSize(2e9), disk.setSize(3e9)]);
    assert.deepEqual([first.size, last.size], [2e9, 3e9]);
    assert.deepEqual(JSON.parse(readFileSync(join(folder, 'disk.json'), 'utf8')), { size: 3e9, configured: true });
  } finally {
    await rig.stop();
  }
});

for (const failure of ['partial write', 'failed flush']) {
  test(`a ${failure} leaves the previous disk limit in force after restart`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'cauldron-resize-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const path = join(folder, 'disk.json');
    const previous = JSON.stringify({ size: 2e9, configured: true });
    writeFileSync(path, previous);
    const rig = await withFailure(t, folder, failure);
    const files = readdirSync(folder).sort();
    try {
      await assert.rejects(rig.disk.setSize(60e9), { message: failure });
      assert.equal((await rig.disk.space()).size, 2e9);
      assert.deepEqual(readdirSync(folder).sort(), files);
    } finally {
      await rig.stop();
    }
    const contents = readFileSync(path, 'utf8');
    const after = await Machine.start({ storage: { folder } });
    try {
      const { size, configured } = await after.setDiskSize(1);
      t.diagnostic(`disk.json ${JSON.stringify(contents)}, reopened size ${size}, configured ${configured}`);
      assert.deepEqual({ size, configured }, { size: 2e9, configured: true });
      assert.equal(contents, previous);
      assert.equal((await after.setDiskSize(60e9)).size, 60e9);
    } finally {
      await after.stop();
    }
  });
}

for (const failure of ['mount write', 'renew']) {
  for (const adding of [true, false]) {
    test(`a failed ${failure} preserves live and stored mounts on ${adding ? 'add' : 'remove'}`, async (t) => {
      const { folder, image } = await setUp(t);
      const fault = new Uint32Array(new SharedArrayBuffer(4));
      const rig = await withFailure(t, folder, failure, fault);
      try {
        const id = 'a'.repeat(64);
        const other = await rig.create('b'.repeat(64), image, [volume('shared', '/data')]);
        await other.start();
        const mount = volume('shared', '/other', { copy: false });
        const root = await rig.create(id, image, adding ? [] : [mount]);
        await root.start();
        const change = () => adding ? rig.files.addMount(id, mount, root.number) : rig.files.removeMount(id, mount.target, root.number);
        const state = () => ({
          contents: root.read('/other/one'),
          mounts: rig.files.save().origins.get(id)!.mounts,
          saved: readFileSync(join(folder, `container-${id}.json`), 'utf8'),
        });
        const before = state();
        if (failure === 'renew') {
          t.mock.method(FileService.prototype, 'renew', async () => { throw new Error('renew'); }, { times: 1 });
        } else Atomics.store(fault, 0, 1);
        await assert.rejects(change(), new RegExp(failure));
        assert.deepEqual(state(), before);
        assert.equal(readdirSync(folder).some((file) => file.startsWith('copy-')), false);
        await change();
        const after = state();
        assert.equal(after.contents, adding ? '1' : null);
        assert.deepEqual(after.mounts, adding ? [mount] : []);
        assert.deepEqual(JSON.parse(after.saved).mounts, after.mounts);
      } finally {
        await rig.stop();
      }
    });
  }
}

test('a moment restores the previous container mount list on disk', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await Rig.start({ folder });
  try {
    const id = 'a'.repeat(64);
    const root = await rig.create(id, image);
    await root.start();
    const before = await rig.disk.recall(id);
    const moment = await rig.save();
    await rig.files.addMount(id, volume('shared', '/other'), root.number);
    assert.notEqual(await rig.disk.recall(id), before);
    await rig.goBack(moment);
    assert.equal(await rig.disk.recall(id), before);
  } finally {
    await rig.stop();
  }
});

test('kernel rejection preserves the original mounts across a reopen', async (t) => {
  const { folder, image } = await setUp(t);
  const id = 'a'.repeat(64);
  const mounts = [volume('outer', '/data'), volume('inner', '/data/deep')];
  const rig = await Rig.start({ folder });
  try {
    const root = await rig.create(id, image, mounts);
    await root.start();
    const before = await rig.disk.recall(id);
    const missing = volume('outer', '/other', { subpath: 'missing', copy: false });
    await assert.rejects(rig.files.addMount(id, missing, root.number), /no such file or directory/);
    assert.equal(await rig.disk.recall(id), before);
    await assert.rejects(rig.files.removeMount(id, '/data', root.number), /Something else is mounted/);
    assert.equal(await rig.disk.recall(id), before);
    assert.deepEqual(rig.files.save().origins.get(id)!.mounts, mounts);
    assert.equal(root.read('/data/deep/two'), '2');
  } finally {
    await rig.stop();
  }
  const again = await Rig.start({ folder });
  try {
    const root = await again.open(id, image, mounts);
    assert.deepEqual(again.files.save().origins.get(id)!.mounts, mounts);
    await root.start();
    assert.equal(root.read('/data/deep/two'), '2');
    await again.files.removeMount(id, '/data/deep', root.number);
    await again.files.removeMount(id, '/data', root.number);
  } finally {
    await again.stop();
  }
});
