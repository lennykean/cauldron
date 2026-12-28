// The worker answers immediately. The close note, Stop marker and folder lock use real Node files.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { platform } from '#platform';
import { Cauldron } from '../../web/cauldron.ts';
import type { FromWorker, ToWorker } from '../../web/worker.ts';

for (const mode of ['ordinary', 'explicit', 'both writes fail']) {
  test(`a failed close note still stops the worker and releases the folder (${mode})`, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'cauldron-stop-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    let terminated = false;
    let receive: (message: FromWorker) => void;
    t.mock.method(platform, 'startWorker', () => ({
      listen: (handler: typeof receive) => { receive = handler; },
      post: ({ id }: ToWorker) => receive({ type: 'answer', id, value: { kind: 'fresh-cold' } }),
      onError() {},
      close() {},
      terminate() { terminated = true; },
    }));
    const engine = await Cauldron.start({ folder });
    const mark = platform.markExplicitStop;
    t.mock.method(platform, 'markExplicitStop', async (...args: Parameters<typeof mark>) => {
      await assert.rejects(platform.reserve(folder), /in use/);
      await mark(...args);
    });
    // Fail the close note independently of the marker and the ownership lock.
    await mkdir(join(folder, 'closed'));
    if (mode === 'ordinary') {
      assert.throws(() => engine.stop(), /closed/);
    } else if (mode === 'explicit') {
      await assert.rejects(engine.stop({ explicit: true }), /closed/);
      assert.equal(await readFile(join(folder, 'stopped'), 'utf8'), '1\n');
    } else {
      await mkdir(join(folder, 'stopped'));
      await assert.rejects(engine.stopExplicit(), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.message, /closed/);
        assert.match(error.message, /stopped/);
        return true;
      });
    }
    assert.equal(terminated, true);
    await assert.rejects(engine.sync(), /has stopped/);
    const release = await platform.reserve(folder);
    await release();
  });
}
