// Does anything make people wait who create, start or remove a container? A page with large images, a database that
// writes, and many more files. Then again and again: a pause, and the times of a few commands.
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=8000 --time=3000 node tests/story/waiting.ts [--rounds 3] [--pause 20] [--files 25000] [--page FOLDER]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { begin, engineOf, run, start } from './containers.ts';

const { values: options } = parseArgs({
  options: {
    rounds: { type: 'string', default: '3' },
    pause: { type: 'string', default: '20' },
    page: { type: 'string' },
    /** So many empty files are there as well. Whatever goes through all files takes long then, as on a busy PC. */
    files: { type: 'string', default: '25000' },
    images: { type: 'string', default: 'node:24' },
    out: { type: 'string', default: join(cacheFolder, 'story', 'waiting') },
  },
});
mkdirSync(options.out, { recursive: true });
/** In milliseconds. These only need the disk, for a moment. */
const MOST = 3000;
/** This step starts another program. Under load, startup can skew the disk timings. */
const MOST_FOR_START = 10_000;
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '', ...(options.page && { folder: options.page }), server: { bridge: builtBridge() } });
let slowest = 0;
let isTooSlow = false;
// A build with a trace in the disk worker says there who had to wait, and for whom.
setInterval(() => editor.log.splice(0).filter((line: string) => line.includes('TRACE')).forEach((line: string) => say(line.replace(/.*TRACE/, '  TRACE'))), 1000).unref();
try {
  const engine = await engineOf(editor.page);
  const { docker } = engine;
  const pull = async (name: string) => {
    for await (const { error } of await docker.images.pull(name)) if (error) throw new Error(error);
  };
  await start(engine, 'db', { Image: 'postgres:17', Env: ['POSTGRES_PASSWORD=x'], HostConfig: { Binds: ['db:/var/lib/postgresql/data'] } });
  await until('the database', () => run(engine, 'db', 'pg_isready -h 127.0.0.1').then(() => true, () => false), 120_000);
  // Like an application that somebody has open: a few rows each second, each of them safe.
  await begin(engine, 'db', `while :; do echo "insert into t select g, md5(g::text) from generate_series(1, 20) g;"; sleep 0.2; done | (psql -U postgres -c 'create table t (a int, b text)'; psql -qU postgres)`);
  say('a database writes');
  for (const name of options.images.split(' ')) {
    await pull(name).catch((error) => say(`${name}: ${error.message}`));
    say(`has ${name}`);
  }
  await start(engine, 'web', { Image: 'nginx:alpine-slim' });
  await pull('alpine:3.20.5');

  say(`the page has ${await editor.page.evaluate(makeFiles, Number(options.files))} files`);
  const time = async (act: () => Promise<unknown>, most = MOST) => {
    const since = performance.now();
    await act();
    const taken = performance.now() - since;
    slowest = Math.max(slowest, taken);
    isTooSlow ||= taken > most;
    return `${Math.round(taken)}`;
  };
  for (let round = 1; round <= Number(options.rounds); round++) {
    await docker.containers.create({ name: 'old', Image: 'alpine:3.20.5', Cmd: ['true'] });
    await docker.containers.start('old');
    await sleep(Number(options.pause) * 1000);
    const times = [
      `list ${await time(() => docker.containers.list({ all: true }))}`,
      `rm ${await time(() => docker.containers.remove('old', { force: true }))}`,
      `create ${await time(() => docker.containers.create({ name: 'new', Image: 'alpine:3.20.5', Cmd: ['true'] }))}`,
      `start ${await time(() => docker.containers.start('new'), MOST_FOR_START)}`,
      `rm ${await time(() => docker.containers.remove('new', { force: true }))}`,
    ];
    say(`round ${round}, ms: ${times.join(', ')}`);
    // It only gets worse from there, up to many minutes.
    if (isTooSlow) break;
  }
} finally {
  writeFileSync(join(options.out, 'page.log'), editor.log.join('\n'));
  await editor.close();
}
say(`the slowest took ${Math.round(slowest)} ms`);
process.exit(isTooSlow ? 1 : 0);

/** Runs in the page. Makes so many more files, and returns how many there are then. */
async function makeFiles(count: number): Promise<number> {
  const top = await navigator.storage.getDirectory();
  const folder = await top.getDirectoryHandle('more-files', { create: true });
  for (let at = 0; at < count; at += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, index) => folder.getFileHandle(`${at + index}`, { create: true })));
  }
  const countIn = async (folder: FileSystemDirectoryHandle): Promise<number> => {
    let sum = 0;
    for await (const entry of (folder as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
      sum += entry.kind === 'file' ? 1 : await countIn(entry as FileSystemDirectoryHandle);
    }
    return sum;
  };
  return countIn(top);
}
