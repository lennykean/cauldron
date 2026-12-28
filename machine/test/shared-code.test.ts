// Translated code for all containers, with real programs. See machine/src/translations.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { until } from './sandbox.ts';
import { hasNoImages, startPrograms } from './storage/programs.ts';

test('a container can go as soon as its program has ended', { skip: hasNoImages, timeout: 500_000 }, async (t) => {
  const { machine, run, remove } = await startPrograms(t, { packs: false });
  const isTranslated = async () => (await machine.statistics()).translations.modules > 0;
  for (let container = 1; ; container++) {
    // The translator wants to read 60 MB of this program then.
    assert.match(await run(container, 'node', 'node', '--version'), /^v\d+/);
    await remove(container);
    try {
      await until(isTranslated, 'the translator did not get the code', 10);
      return;
    } catch (error) {
      // On a busy PC, the container can be gone before the message about its code arrives.
      if (container === 5) throw error;
    }
  }
});

test('the next visit begins with what this one has translated', { skip: hasNoImages, timeout: 500_000 }, async (t) => {
  const packs = mkdtempSync(join(tmpdir(), 'cauldron-packs-'));
  t.after(() => rmSync(packs, { recursive: true }));
  /** Counts the regions that a program has from others, and those that it translates itself. */
  const visit = async () => {
    const programs = await startPrograms(t, { packs });
    assert.equal(await programs.run(1, 'python', 'python3', '-c', 'print(1)'), '1\n');
    // The worker says what it did only after it has cleaned up, and that can be after the end of the program.
    const counts = async () => {
      const { kernel, counts: { jit } } = await programs.machine.statistics();
      return kernel.busy === 0 && jit;
    };
    const { shared, regions } = await until(counts, 'the worker does not say what it did', 60);
    return { ...programs, shared, regions };
  };
  const first = await visit();
  assert.equal(first.shared, 0);
  // Python and the C library.
  const isWritten = () => readdirSync(packs).some((build) => readdirSync(join(packs, build)).filter((name) => !name.startsWith('.')).length > 1);
  await until(isWritten, 'nobody has written the translations', 60);
  await first.machine.stop();

  const second = await visit();
  assert.ok(second.shared > 500, `only ${second.shared} regions came from the first visit`);
  assert.ok(second.regions < first.regions / 2, `${second.regions} regions were translated again, of ${first.regions}`);
});

/**
 * Puts wrong code into the library of its container, under the key of the C library that all containers of the image
 * have. It replaces `toupper` in its own copy, and calls it until the emulator has translated it. Nobody may write to
 * that page. But translated code does not check this, so `memmove` has to be hot first.
 */
const HOSTILE = `
import ctypes
libc = ctypes.CDLL(None)
toupper = ctypes.cast(libc.toupper, ctypes.c_void_p).value
wrong = (ctypes.c_uint32 * 2)(0x52800b00, 0xd65f03c0) # mov w0, 'X'; ret
room = (ctypes.c_uint32 * 2)()
for _ in range(2000): ctypes.memmove(room, wrong, 8)
ctypes.memmove(toupper, wrong, 8)
for _ in range(2000): letter = libc.toupper(97)
print(chr(letter))`;

const HONEST = `
import ctypes
libc = ctypes.CDLL(None)
for _ in range(2000): letter = libc.toupper(97)
print(chr(letter))`;

test('wrong code for a file of the image only fools the container that made it', { skip: hasNoImages }, async (t) => {
  // Where only the library has translated code, the container's next program calls the wrong function.
  const alone = await startPrograms(t, { shareCode: false });
  assert.equal(await alone.run(1, 'python', 'python3', '-c', HOSTILE), 'X\n');
  assert.equal(await alone.run(1, 'python', 'python3', '-c', HONEST), 'X\n', 'this attack does not work any more, so the test needs another one');
  assert.equal(await alone.run(2, 'python', 'python3', '-c', HONEST), 'A\n');
  await alone.machine.stop();

  // The translator for all containers hears of the same addresses, but it reads the file.
  const log: string[] = [];
  const { machine, run } = await startPrograms(t, { traceJit: true, packs: false, onLog: (text) => log.push(text) });
  assert.equal(await run(1, 'python', 'python3', '-c', HOSTILE), 'X\n');
  const isTranslated = () => log.some((text) => /^translated .*musl.* for all containers/.test(text));
  await until(isTranslated, 'nobody has translated the C library', 60);
  const before = (await machine.statistics()).counts.jit.shared;
  assert.equal(await run(2, 'python', 'python3', '-c', HONEST), 'A\n');
  const usesIt = async () => (await machine.statistics()).counts.jit.shared > before;
  await until(usesIt, 'the second container did not use the shared code', 60);
});
