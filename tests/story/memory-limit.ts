// Chromium on Linux has a limit for all memories of a page together, whether they are used or not. When it is reached,
// the browser finds no memory for itself, and the whole tab ends with all containers. So programs have to hear before
// that there is no more. This sets a small limit for a browser of its own, and fills it.
//
// Only on Linux:
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=8000 --time=300 node tests/story/memory-limit.ts [--limit GB] [--late] [--page FOLDER] [--out FOLDER]
//
// With `--limit 0`, it fills the page up to the limit that the browser has here. With `--late`, the limit is only there
// once the machine runs, so it has not found it. That is as if another tab of the same address had taken the rest.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, start } from './containers.ts';

const { values: options } = parseArgs({
  options: {
    limit: { type: 'string', default: '8' },
    late: { type: 'boolean', default: false },
    page: { type: 'string' },
    out: { type: 'string', default: join(cacheFolder, 'story', 'memory-limit') },
  },
});
if (process.platform !== 'linux') throw new Error('Only Linux has such a limit');
mkdirSync(options.out, { recursive: true });
const Image = 'alpine:3.20.5';
const GB = 2 ** 30;
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const problems: string[] = [];
const check = (isRight: boolean, text: string) => {
  say(`${isRight ? 'right' : 'WRONG'}: ${text}`);
  if (!isRight) problems.push(text);
};

let browser: number;
const limited = new Set<number>();
/** Limits the processes of pages that are new. */
function setLimit() {
  for (const pid of renderers().filter((pid) => !limited.has(pid))) {
    execFileSync('prlimit', ['--pid', `${pid}`, `--data=${+options.limit * GB}`]);
    limited.add(pid);
  }
}

let timer: NodeJS.Timeout | undefined;
const editor = await openPage({
  address: '',
  ...(options.page && { folder: options.page }),
  prepare(tab) {
    browser = tab.browser().process()!.pid!;
    // The page can get another process with its address, long before the machine is there.
    if (+options.limit && !options.late) timer = setInterval(setLimit, 5);
  },
});
const { page } = editor;
let end = '';
page.on('error', (error: Error) => (end ||= error.message));

/** The processes of pages, of this browser only. */
function renderers(): number[] {
  const parents = new Map<number, number>();
  for (const name of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      // The name in brackets may have spaces.
      parents.set(+name, +readFileSync(`/proc/${name}/stat`, 'utf8').replace(/^.*\) \S /s, '').split(' ')[0]);
    } catch {} // It has just ended.
  }
  const isOurs = (pid: number): boolean => pid === browser || (parents.has(pid) && isOurs(parents.get(pid)!));
  const isPage = (pid: number) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--type=renderer');
    } catch {
      return false;
    }
  };
  return [...parents.keys()].filter((pid) => isOurs(pid) && isPage(pid));
}

/** How much memory a process may write to, in GB. That is what the limit is about. */
function writableOf(pid: number): number {
  try {
    return Number(/VmData:\s*(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) / 2 ** 20;
  } catch {
    return 0;
  }
}

/** The process with the machine, because no other one has as much. */
const largest = (): number => renderers().sort((a, b) => writableOf(b) - writableOf(a))[0];

/** What that memory consists of: one line for all parts of the same size. */
function partsOf(pid: number): string {
  const parts = new Map<string, { count: number; size: number; used: number }>();
  for (const text of readFileSync(`/proc/${pid}/smaps`, 'utf8').split(/^(?=[0-9a-f]+-[0-9a-f]+ )/m)) {
    const rights = text.split(' ', 2)[1];
    const flags = /^VmFlags:.*$/m.exec(text)?.[0] ?? '';
    if (!/ wr\b/.test(flags) || / sh\b/.test(flags)) continue;
    const number = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(text)?.[1] ?? 0) / 1024;
    const size = number('Size');
    const kind = `${rights} ${size < 1 ? 'below 1' : size < 16 ? '1 to 16' : Math.round(size)} MB`;
    const part = parts.get(kind) ?? { count: 0, size: 0, used: 0 };
    parts.set(kind, { count: part.count + 1, size: part.size + size, used: part.used + number('Rss') });
  }
  // V8 reserves gigabytes behind a wasm memory. So the part behind says what a large one is.
  const all = readFileSync(`/proc/${pid}/maps`, 'utf8').trim().split('\n').map((line) => {
    const [range, rights, , , , ...name] = line.split(/\s+/);
    const [from, to] = range.split('-').map((address) => parseInt(address, 16) / 2 ** 20);
    return { from, to, rights, name: name.join(' ') };
  });
  const large = all.flatMap(({ from, to, rights, name }, index) => {
    if (!rights.startsWith('rw') || to - from < 256) return [];
    const next = all[index + 1];
    return [`${rights} ${Math.round(to - from)} MB ${name} at ${Math.round(from)} MB, then ${next?.from === to ? `${next.rights} ${Math.round(next.to - next.from)} MB` : 'nothing'}`];
  });
  const lines = [...parts].sort(([, a], [, b]) => b.size - a.size);
  return lines.map(([kind, { count, size, used }]) => `${count} x ${kind}: ${Math.round(size)} MB, used ${Math.round(used)} MB`).concat(large).join('\n');
}

const orLate = <T>(promise: Promise<T>, ms: number): Promise<T | 'late'> =>
  Promise.race([promise.catch(() => 'late' as const), sleep(ms).then(() => 'late' as const)]);

try {
  const engine = await engineOf(page);
  await start(engine, 'old', { Image, Cmd: ['sleep', '1000'] });
  clearInterval(timer);
  if (+options.limit) setLimit();
  const pid = largest();
  say(`the limit of the process: ${/^Max data size.*$/m.exec(readFileSync(`/proc/${pid}/limits`, 'utf8'))?.[0]}`);
  say(`navigator.deviceMemory: ${await page.evaluate(() => (navigator as { deviceMemory?: number }).deviceMemory)}`);
  /** What the browser counts, and what we do. */
  const sizes = async () => {
    const picture = await orLate(engine.cauldron.machine(), 5000);
    const { running = 0, reserved = 0, limit = 0 } = picture === 'late' ? {} : { ...picture.programs };
    const inGB = (size: number) => (size / GB).toFixed(2);
    return `${writableOf(pid).toFixed(2)} GB writable, ${inGB(reserved)} of ${inGB(limit)} GB reserved, ${running} programs`;
  };
  say(await sizes());

  // `dd` has a buffer of 400 MB while it waits.
  let refused = 0;
  for (let index = 0; index < 60 && !end; index++) {
    const name = `large-${index}`;
    const begun = await orLate(start(engine, name, { Image, Cmd: ['sh', '-c', 'sleep 1000 | dd bs=400M of=/dev/null'] }), 20_000);
    await sleep(700);
    const state = begun === 'late' ? 'did not start' : await orLate(engine.docker.containers.inspect(name).then(({ State }) => `${State.Status} ${State.ExitCode}`), 5000);
    say(`${name}: ${state}, ${await sizes()}${end && `, the page: ${end}`}`);
    if (!/^running/.test(state) && ++refused >= 5) break;
  }
  if (!end) writeFileSync(join(options.out, 'parts.txt'), partsOf(pid));
  if (!end) say(`the writable memory:\n${partsOf(pid)}`);
  check(!end, 'the tab is still there');
  const old = await orLate(engine.docker.containers.inspect('old'), 10_000);
  check(old !== 'late' && old.State.Status === 'running', 'the first container goes on');
  await page.screenshot({ path: join(options.out, 'full.png') }).catch(() => {});
} catch (error) {
  problems.push(`${error instanceof Error ? error.stack : error}`);
}
if (end) say(`The page has ended: ${end}`);
await Promise.race([editor.close(), sleep(20_000)]);
say(problems.length ? `FAILED:\n${problems.join('\n')}` : 'everything is right');
process.exit(problems.length ? 1 : 0);
