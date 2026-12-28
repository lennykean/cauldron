// If the emulator of a process breaks, the process ends, and nobody waits for it for ever.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { imagesFolder } from '../cli/images.ts';
import { Sandbox } from './sandbox.ts';

const folder = imagesFolder() ?? '';
const skip = !existsSync(join(folder, 'python.tar')) && 'needs the image of Python';
/** On a busy PC, Python needs a while. */
const SECONDS = 60;
const MB = 2 ** 20;

/**
 * One thread needs so much memory that its emulator breaks, while it has the lock of the memory. Others want that lock
 * all the time, compute, or wait in the kernel.
 */
const PROGRAM = `
import mmap, threading, time
def change():
    while True: mmap.mmap(-1, 1 << 16).close()
def compute():
    while True: pass
for what in (change, change, compute, threading.Event().wait): threading.Thread(target=what, daemon=True).start()
time.sleep(0.2)
print('ready', flush=True)
memory = mmap.mmap(-1, 700 << 20, mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
print('goes on', flush=True)
`;

async function start(context: TestContext): Promise<Sandbox> {
  const read = async (path: string) => new Uint8Array(await readFile(join(folder, path.replace('rootfs/', ''))));
  const sandbox = await Sandbox.start(read, { breaksAt: 600 * MB });
  context.after(() => sandbox.stop());
  return sandbox;
}

test('a process whose emulator breaks ends, and its log says that it is not its fault', { skip, timeout: 200_000 }, async (context) => {
  const sandbox = await start(context);
  const container = await sandbox.container('python');
  const program = await container.start(['python3', '-c', PROGRAM]);
  await program.shows('Cauldron itself broke, not the program: This is a test', SECONDS);
  const { code, stdout } = await program.result();
  assert.deepEqual([code, stdout], [137, 'ready\n']);
  assert.ok(sandbox.log.some((line) => line.includes('Cauldron broke while it ran this process: This is a test')));
  // Nobody gets its memory.
  const next = await container.start(['python3', '-c', 'print("here")']);
  await next.shows('here', SECONDS);
  assert.equal((await next.result()).code, 0);
});

test('a parent hears that the emulator of its child broke', { skip, timeout: 200_000 }, async (context) => {
  const container = await (await start(context)).container('python');
  const { code, stdout } = await container.run(['sh', '-c', 'python3 -c "$0"; echo "child $?"', PROGRAM]);
  assert.deepEqual([code, stdout], [0, 'ready\nchild 137\n']);
});
