// The process is killed while a container writes files: node --test test/crash.test.ts
//   SEEDS=100 for more rounds
//
// images/crates/wci-images/tests/crash.rs goes through every moment in a simulated disk,
// also with power failures. Here, everything is real: the kernel, its threads, and the disk.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setUp, startRig } from './storage/image.ts';
import { volume } from './storage/rig.ts';
import { describe, ID, isPossible, look } from './storage/steps.ts';

const SEEDS = Number(process.env.SEEDS ?? 8);

/** Runs killed.ts, and kills it at some moment. Returns which steps are safe, and which one was the last. */
async function runAndKill(folder: string, image: string, seed: number): Promise<{ synced: number; begun: number }> {
  const script = fileURLToPath(new URL('storage/killed.ts', import.meta.url));
  const child = spawn(process.execPath, ['--max-old-space-size=500', script, folder, image, `${seed}`], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const state = { synced: -1, begun: 0 };
  try {
    const closed = new Promise((resolve) => child.on('close', resolve));
    for await (const line of createInterface(child.stdout)) {
      const [word, number] = line.split(' ');
      if (word === 'synced' && state.synced < 0) setTimeout(() => child.kill('SIGKILL'), 5 + ((seed * 7919) % 400));
      state[word === 'synced' ? 'synced' : 'begun'] = Number(number);
    }
    await closed;
  } finally {
    child.kill('SIGKILL');
  }
  assert.equal(child.signalCode, 'SIGKILL', 'It ended on its own');
  return state;
}

test('whatever was synced is still there after the process was killed', async (t) => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { folder, image } = await setUp(t);
    const { synced, begun } = await runAndKill(folder, image, seed);
    const rig = await startRig(t, { folder });
    const container = await rig.open(ID, image, [volume('data', '/data')]);
    await container.start();
    const files = look(container);
    const moments = Array.from({ length: begun - synced + 1 }, (_, i) => synced + i);
    // Each of the two file systems is written on its own, so each has a moment of its own.
    for (const isVolume of [true, false]) {
      const part = new Map([...files].filter(([path]) => path.startsWith('/data/') === isVolume));
      const found = moments.find((moment) => isPossible(seed, moment, part));
      const what = `seed ${seed}, ${isVolume ? 'the volume' : 'the container'}, steps ${synced} to ${begun}`;
      assert.ok(found !== undefined, `${what}: it was never like this\n${describe(part)}`);
      t.diagnostic(`${what}: it is as at ${found}`);
    }
    // It goes on as usual after that.
    container.write('/data/file 0', 'again');
    container.write('/etc/name', 'again');
    await rig.stop();
  }
});
