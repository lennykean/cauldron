import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadCheckpoint } from '../src/checkpoint-store.ts';
import type { Containers } from '../src/containers.ts';
import { DiskGenerationGuard } from '../src/disk-generation.ts';
import { Gate } from '../src/gate.ts';
import { host } from '../src/images/host-node.ts';
import type { Stores } from '../src/images/host.ts';
import type { Kernel } from '../src/kernel.ts';
import { Moments } from '../src/moments.ts';
import type { Pool } from '../src/pool.ts';
import type { StoreMoments } from '../src/stored-files.ts';
import { openFolder } from '../src/stores-node.ts';

// Real files and checkpoint transactions, without a kernel build or any guest processes.
for (const failure of ['write', 'settle', 'read', 'capture']) {
  const name = failure === 'capture'
    ? 'A failed checkpoint capture releases queued reads'
    : `Suspend with a failed commit ${failure} and failed rollback`;
  test(name, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'checkpoint-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const files = host.openStores(folder);
    const volume = 'volume-work.data';
    const original = Uint8Array.of(1, 2, 3);
    await files.write(volume, original);
    const disk = await DiskGenerationGuard.open(await openFolder(folder));
    t.after(() => disk.close());
    let paused = false;
    let held = false;
    let written = false;
    let readFailed = false;
    const commit = 'suspend-g2.commit';
    const stores: Stores = {
      ...files,
      async write(name, data) {
        await files.write(name, data);
        if (name === commit) {
          written = true;
          // The bytes are visible, but the storage layer cannot confirm its flush.
          if (failure === 'write') throw new Error('Commit flush failed');
        }
      },
      async settle() {
        if (written && failure === 'settle') throw new Error('Commit name not settled');
      },
      async read(name) {
        if (name === commit && failure === 'read' && !readFailed) {
          readFailed = true;
          throw new Error('Commit read failed');
        }
        return files.read(name);
      },
      async delete(name) {
        if (name === commit) throw new Error('Rollback failed');
        await files.delete(name);
      },
    };
    const kernel = {
      memory: new WebAssembly.Memory({ initial: 1 }),
      with: (_size: number, act: (address: number) => unknown) => act(0),
      host: {
        pause() { paused = true; },
        is_paused: () => paused,
        go_on() { paused = false; },
        list: () => 0,
        memory_parts: () => 0,
        drop_clean_pages() {},
        save_memories: () => 0,
        wait_for_memories() {},
      },
    } as unknown as Kernel;
    const pool = { allAwake() {}, saveShared: () => [], takeSaved: () => [] } as unknown as Pool;
    const containers = {
      runsOf: () => [],
      save: () => ({ containers: [], runs: [], results: [], nextRun: 1, buffer: 0, files: null }),
    } as unknown as Containers;
    const gate = new Gate();
    const heldDuringRead: boolean[] = [];
    const moments = new Moments(kernel, pool, containers, [], {
      gate, folder, check: false, onPanic: assert.fail, openStores: () => stores,
      buildIdentity: async () => ({ kernel: '1'.repeat(64), emulators: {} }),
      stores: {
        beginCheckpoint(generation: number) {
          held = true;
          // A translator may be queued before the disk has finished preparing the snapshot.
          void gate.share(() => heldDuringRead.push(held));
          return disk.captureSnapshot(files, generation);
        },
        goOn() { held = false; },
      } as StoreMoments,
    });
    assert.equal((await moments.saveCheckpoint({ engine: Uint8Array.of(1) }))?.generation, 1);
    if (failure === 'capture') {
      t.mock.method(kernel.host, 'drop_clean_pages', () => { throw new Error('Capture failed'); });
    }
    const suspend = moments.saveCheckpoint({ freeze: true, engine: Uint8Array.of(2) });
    if (failure === 'read') {
      // The write and settle both completed. Readback can confirm the commit.
      const saved = await suspend;
      assert.equal(saved?.generation, 2);
      assert.match(saved?.cleanupError ?? '', /Commit read failed/);
      assert.equal(paused, true);
    } else {
      await assert.rejects(suspend, failure === 'capture' ? /Capture failed/ : /Commit (flush failed|name not settled)/);
      assert.equal(paused, false);
    }
    assert.equal(held, false);
    assert.deepEqual(heldDuringRead, [false, false]);
    const before = await loadCheckpoint(files, { expectedGeneration: 1 });
    assert.deepEqual(before.engine, Uint8Array.of(1));
    assert.deepEqual(new Uint8Array((await files.read(volume))!), original);
  });
}
