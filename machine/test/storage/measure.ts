// How fast the files of containers are, in Node and in Chrome. See measure-node.ts and
// measure-chrome.ts. This runs on the thread that is the kernel thread.
import type { Folder } from '../../src/images/host.ts';
import { type Files, Rig } from './rig.ts';

export interface Images {
  python: string;
  node: string;
}

/** A file of 6 MB in Python's image. */
const LIBRARY = '/usr/local/lib/libpython3.13.so.1.0';
const id = (letter: string) => letter.repeat(64);

export async function measure(folder: Folder, { python }: Images, say: (text: string) => void): Promise<void> {
  const time = async <T>(what: string, act: () => T | Promise<T>, count = 1): Promise<T> => {
    const before = rig.disk.counts();
    const start = performance.now();
    const result = await act();
    const ms = performance.now() - start;
    const { reads, read, writes, written, flushes } = rig.disk.counts();
    const disk = [
      reads > before.reads && `${reads - before.reads} reads with ${megabytes(read - before.read)}`,
      writes > before.writes && `${writes - before.writes} writes with ${megabytes(written - before.written)}`,
      flushes > before.flushes && `${flushes - before.flushes} flushes`,
    ].filter(Boolean);
    const each = count > 1 ? `, ${((ms / count) * 1000).toFixed(0)} µs each` : '';
    say(`${what}: ${ms.toFixed(1)} ms${each}${disk.length ? ` (${disk.join(', ')})` : ''}`);
    return result;
  };

  let rig = await Rig.start({ folder });
  const first = await time("create a container from Python's image", () => rig.create(id('a'), python));
  await time('create another one', () => rig.create(id('b'), python));
  await time('read a file of 6 MB for the first time', () => first.bytes(LIBRARY));
  await time('read it again', () => first.bytes(LIBRARY));

  const small = tree(10_000, () => 200);
  await time('create 100 folders and 10,000 files of 200 bytes', () => write(first, small), small.size);
  await time('sync', () => rig.disk.sync());
  await time('read them', () => read(first, small), small.size);

  // Roughly like the packages of a web app: most files are small, and a few are large.
  const packages = tree(5000, (number) => [300, 900, 1500, 3000, 12_000][number % 5] + (number % 97 === 0 ? 400_000 : 0));
  await time(`write 5000 files with ${megabytes(sizeOf(packages))}`, () => write(first, packages), packages.size);
  await time('sync', () => rig.disk.sync());
  await time('read them', () => read(first, packages), packages.size);
  rig.disk.dropCleanPages();
  await time('read them from the disk', () => read(first, packages), packages.size);
  await rig.stop();

  rig = await Rig.start({ folder });
  const again = await time('open the container after a restart', () => rig.open(id('a'), python));
  await time('read the 5000 files', () => read(again, packages), packages.size);

  // Without programs. Copying the memory is not the disk's work, so it has a line of its own.
  const moment = await time("make a moment, with a copy of the kernel's memory", () => rig.save());
  const others = new Map([...packages].map(([path, content]) => [path, content.map((byte) => byte ^ 1)]));
  await time('replace the 5000 files', () => write(again, others), others.size);
  await time('sync', () => rig.disk.sync());
  const next = await time('make one more, without a copy', () => makeMoment(rig));
  await time('remove the container', () => rig.remove(id('a')));
  await time('read all files as they were at the first', () => readAll(rig.files.readStores(moment.number)));
  await time('go back to the first', () => rig.goBack(moment));
  const back = rig.find(id('a'), python);
  await time('read the 5000 files', () => read(back, packages), packages.size);
  for (const [path, content] of packages) {
    if (back.bytes(path)!.some((byte, index) => byte !== content[index])) throw new Error(`${path} did not go back`);
  }
  await time('forget both moments', async () => {
    await rig.files.forgetMoment(moment.number);
    await rig.files.forgetMoment(next);
  });
  await time('remove the container', () => rig.remove(id('a')));
  await rig.remove(id('b'));
  await rig.stop();
}

/** For how long everything has to stand still. */
async function makeMoment(rig: Rig): Promise<number> {
  const number = await rig.files.beginMoment();
  rig.files.goOn();
  return number;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<void> {
  for (const reader = stream.getReader(); !(await reader.read()).done; );
}

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

const CONTENT = new Uint8Array(1 << 20).map((_, index) => index * 7);

/** The names and contents of files, 100 in each folder. */
function tree(count: number, size: (number: number) => number): Map<string, Uint8Array> {
  const name = `/work/${count}`;
  return new Map(Array.from({ length: count }, (_, number) => [
    `${name}/${Math.floor(number / 100)}/${number}.js`,
    CONTENT.subarray(0, size(number)),
  ]));
}

const sizeOf = (files: Map<string, Uint8Array>): number => files.values().reduce((sum, { length }) => sum + length, 0);

function write(container: Files, files: Map<string, Uint8Array>): void {
  for (const [path, content] of files) container.write(path, content);
}

function read(container: Files, files: Map<string, Uint8Array>): void {
  for (const [path, { length }] of files) {
    if (container.bytes(path)?.length !== length) throw new Error(`${path} is not complete`);
  }
}
