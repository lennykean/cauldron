// Tries to lose work: programs write, commit, build and install, Cauldron ends at a random moment, and opens again
// with the same data. Then everything that was confirmed has to be there.
//
//   . tools/env.sh
//   node tests/losses/run.ts                              10 rounds in Node
//   node tests/losses/run.ts files commits --rounds 50    only these kinds of work
//   node tests/losses/run.ts --seed 7                     other moments
//   node tests/losses/run.ts --browser chrome             in a page: it is closed, killed, reloaded and more
//   node tests/losses/run.ts --browser PATH --way closed  in another browser, and it always ends in this way
//   node tests/losses/run.ts --browser chrome --power     the PC loses its power, on a Mac only
//   node tests/losses/run.ts files editor --browser chrome --full   the browser has no room for a while in each round
//   node tests/losses/run.ts commits --browser chrome --power --git "$(sh cli/tools/git/programs.sh)"   with our own Git, which makes commits safe
//   node tests/losses/run.ts sqlite --browser chrome --power --sqlite full   counts how often SQLite's own gap shows
//   node tests/losses/run.ts --browser chrome --full-disk            the disk itself has none, on a Mac only. Also with --power
//
// The data grows older from round to round, as it does for people. What it was like before a start that went wrong
// is kept in .work/losses, and the last line says where.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { finish } from '../../tools/finish.ts';
import { limitThisScript } from '../../tools/limit.ts';
import { addBookmark } from '../src/bookmark.ts';
import { mainTree } from '../src/paths.ts';
import { docker, type Cauldron } from './cauldron.ts';
import { inNode } from './node.ts';
import { inPage, type CauldronPage } from './page.ts';
import { PowerDisk } from './power.ts';
import { randomFrom, type Finding, type Work } from './work.ts';
import { commits } from './works/commits.ts';
import { editor } from './works/editor.ts';
import { files } from './works/files.ts';
import { install } from './works/install.ts';
import { postgres, sqlite } from './works/rows.ts';
import { things } from './works/things.ts';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: 'string', default: '10' },
    seed: { type: 'string', default: '1' },
    /** The longest time of work before an end, in seconds. */
    seconds: { type: 'string', default: '10' },
    /** Keeps the data for the next run. In a browser, this is its profile. */
    folder: { type: 'string' },
    browser: { type: 'string' },
    way: { type: 'string' },
    /** Another build of the page, to compare with. */
    page: { type: 'string' },
    full: { type: 'boolean', default: false },
    'full-disk': { type: 'boolean', default: false },
    /** With --full-disk: for more than a minute in every round, not only in half of them. */
    long: { type: 'boolean', default: false },
    power: { type: 'boolean', default: false },
    git: { type: 'string' },
    sqlite: { type: 'string', default: 'extra' },
  },
});
const [rounds, seed, seconds] = [options.rounds, options.seed, options.seconds].map(Number) as [number, number, number];
limitThisScript({ megabytes: 6000, seconds: 300 + rounds * (options.long ? 240 : 120) });

/** How long the machine may keep what no program has made safe, in milliseconds. See "Files and disk" in docs/machine.md. */
const WINDOW = 1000;
/** The same if the PC loses its power. The machine makes everything safe every 5 seconds, which takes a moment. */
const POWER_WINDOW = 7000;
/**
 * After the very first visit of a site, the browser needs up to 30 seconds until its list of all sites is safe, and nothing makes it
 * faster. Until then, a power cut takes everything. This test is about what comes after that.
 */
const FIRST_VISIT = 40_000;

const all: Work[] = [files(), sqlite(options.sqlite === 'full' ? 'full' : 'extra'), postgres(), commits(options.git), editor(), things(), install()];
const works = positionals.length ? all.filter(({ name }) => positionals.includes(name)) : all;
const random = randomFrom(seed);
const own = mkdtempSync(join(tmpdir(), 'losses-'));
const isDiskFull = options['full-disk'];
const getsFull = options.full || isDiskFull;
if ((options.power || getsFull) && !options.browser) throw new Error('This needs --browser');
const disk = options.power || isDiskFull ? new PowerDisk(own, isDiskFull ? 3 * 2 ** 30 : undefined) : undefined;
const folder = options.folder ?? join(disk?.folder ?? own, 'data');
mkdirSync(folder, { recursive: true });
// Otherwise the browser deletes everything on a full disk, whatever Cauldron does.
if (isDiskFull && !options.folder) addBookmark(folder);
const socket = join(own, 'socket');
const page: CauldronPage | undefined = options.browser ? await inPage({ profile: folder, socket, folder: options.page, browser: options.browser === 'chrome' ? undefined : options.browser, powerOf: options.power ? disk : undefined }) : undefined;
const cauldron: Cauldron = page ?? inNode({ folder, socket });
/** Everything else is how people leave a page every day, so what was confirmed has to be there then. */
const SUDDEN = ['killed', 'crashed', 'power'];
const STOPS_WHEN_FULL = ['sqlite', 'postgres'];

interface Result extends Finding {
  round: number;
  work: string;
  way: string;
}
const results: Result[] = [];
const starts: number[] = [];
/** How much each kind of work has confirmed, in all rounds and in this one. */
const done = new Map(works.map(({ name }) => [name, { all: 0, now: 0 }]));

function report(result: Result): void {
  results.push(result);
  const age = result.age === undefined ? '' : `, confirmed ${(result.age / 1000).toFixed(1)} s before the end`;
  console.log(`  ${isBad(result) ? 'BAD' : 'old'}  ${result.work}: ${result.kind}: ${result.text}${age}`);
}

/** What was not safe yet may get lost at a sudden end. */
const isBad = ({ kind, wasSafe, way, age = Infinity }: Result): boolean => kind !== 'stuck' && (wasSafe || !SUDDEN.includes(way) || age > (way === 'power' ? POWER_WINDOW : WINDOW));

/** A copy costs nothing on APFS until somebody changes something. */
function keepCopy(name: string): void {
  const target = join(own, 'before');
  rmSync(target, { recursive: true, force: true });
  execFileSync('cp', ['-c', '-R', name, target]);
}

async function start(): Promise<void> {
  const begin = performance.now();
  await cauldron.start();
  starts.push(performance.now() - begin);
}

/** There is as much room as usual again. */
async function leaveRoom(): Promise<void> {
  if (isDiskFull) disk!.empty();
  else await page!.leaveRoom();
}

/** Something large takes all the room that the browser gives, or with --full-disk, that the disk has. In most rounds, there is room again after a while. */
async function fillUp(): Promise<void> {
  await sleep(random(1500));
  if (isDiskFull) disk!.fill(random(300) * 1e6);
  else await page!.leaveRoom(random(40) * 1e6);
  const fill = 'rm -f /data/large; dd if=/dev/zero of=/data/large bs=1M count=3000 || true';
  const said = await docker(cauldron, ['exec', 'files', 'sh', '-c', `(${fill}) 2>&1`]);
  if (!said.includes('No space left')) throw new Error(`The storage is not full: ${said}`);
  // The browser writes its own list of sites every 30 seconds, and forgets the files for a while if that fails.
  const isLong = isDiskFull && (options.long || random(2) === 0);
  if (isLong) console.log('  the disk stays full for more than a minute');
  await sleep(isLong ? 65_000 + random(10_000) : random(2000));
  if (isLong) await answers('while the disk is full', 'dd if=/dev/zero of=/data/more bs=1M count=3 && sync /data/more; rm -f /data/more');
  if (random(4) === 0) return;
  await leaveRoom();
  if (await answers('with room again', 'rm -f /data/large') && isLong) {
    // The room comes back within a few seconds. Then programs can write again.
    await sleep(15_000);
    await answers('15 s after there is room again', 'dd if=/dev/zero of=/data/more bs=1M count=3 && sync /data/more; rm -f /data/more');
  }
}

/** On a full disk, `fsync` itself waits for room for about 20 seconds, see "Space" in docs/machine.md. */
const PATIENCE = 60_000;

/** Whether a program that writes comes to an end, with an error or without. */
async function answers(when: string, command: string): Promise<boolean> {
  const began = performance.now();
  const said = await Promise.race([
    docker(cauldron, ['exec', 'files', 'sh', '-c', `(${command}) 2>&1; echo it ended`]).catch((error) => (error as Error).message),
    sleep(PATIENCE).then(() => undefined),
  ]);
  if (said === undefined) {
    report({ round, way: '', work: 'files', kind: 'stuck', wasSafe: false, text: `The machine does not answer ${when}` });
    const seen = await page?.page.evaluate(() => [...document.querySelectorAll('.notification-list-item, .statusbar-item')].map((item) => (item as HTMLElement).innerText).join(' | ')).catch(() => 'nothing');
    console.log(`  The page shows: ${seen?.replace(/\s+/g, ' ').slice(0, 1000)}\n  Its log:\n${page?.log.slice(-80).join('\n').slice(-12_000)}`);
  } else console.log(`  ${when}, a program ended after ${Math.round(performance.now() - began)} ms: ${said.replace(/\s+/g, ' ').slice(-160)}`);
  const broke = await page?.page.evaluate(() => /Cauldron broke[^]*?The reason: .*/.exec(document.body.innerText)?.[0]).catch(() => undefined);
  if (broke) report({ round, way: '', work: 'files', kind: 'stuck', wasSafe: false, text: `The machine broke ${when}: ${broke}` });
  return said !== undefined;
}

/** Works for a while, and ends in the middle of it. */
async function workAndEnd(way: string): Promise<number> {
  let isOver = false;
  const working = works.map(async (work) => {
    let problem = 'It ended on its own';
    const count = done.get(work.name)!;
    count.now = 0;
    try {
      const last = await work.work(cauldron, random, () => (count.now++, count.all++));
      if (last) problem += `: ${last}`;
    } catch (error) {
      problem = (error as Error).message;
    }
    // As on Linux, a database can stop when it has no room. What it has confirmed counts all the same.
    // Every other program may only hear that there is no room.
    const isExpected = getsFull && (STOPS_WHEN_FULL.includes(work.name) || /No space left on device|Out of diskspace/.test(problem));
    if (!isOver && !isExpected) report({ round, way, work: work.name, kind: 'damaged', wasSafe: true, text: `While it worked: ${problem}` });
  });
  if (getsFull) await fillUp();
  await sleep(500 + random(seconds * 1000));
  isOver = true;
  const at = await cauldron.end(way);
  await Promise.all(working);
  return at;
}

let round = 0;
let failure: unknown;
try {
  await start();
  const first = performance.now();
  for (const work of works) await work.prepare(cauldron);
  if (options.power) await sleep(Math.max(0, first + FIRST_VISIT - performance.now()));
  for (round = 1; round <= rounds; round++) {
    const way = options.way ?? (page ? cauldron.ways[random(cauldron.ways.length)]! : random(6) ? 'killed' : 'stopped');
    const end = await workAndEnd(way);
    keepCopy(folder);
    // Nobody waits until a page has opened before they close it.
    const early = random(3) ? [] : Array.from({ length: 1 + random(3) }, () => 50 + random(4000));
    for (const after of early) {
      const starting = start().catch(() => {});
      await sleep(after);
      await cauldron.end('killed');
      await starting;
    }
    console.log(`round ${round}: ${way}${early.length ? `, and ended ${early.length} times while it started` : ''}, after ${works.map(({ name }) => `${done.get(name)!.now} ${name}`).join(', ')}`);
    const before = results.length;
    await start().catch(async (error: Error) => {
      // Without any room, a browser may not even start, and puppeteer then says that it runs already. People would make
      // room and try again. What was confirmed has to be there all the same.
      if (!getsFull || !error.message.includes('already running')) throw error;
      console.log('  the browser did not start on the full disk, and has got room now');
      await leaveRoom();
      await start();
    });
    if (getsFull) await leaveRoom();
    await Promise.all(works.map(async (work) => {
      for (const finding of await work.check(cauldron, end)) report({ ...finding, round, way, work: work.name });
    }));
    if (results.slice(before).some(isBad)) {
      const kept = join(mainTree, '.work/losses', `seed-${seed}-round-${round}`);
      rmSync(kept, { recursive: true, force: true });
      mkdirSync(join(mainTree, '.work/losses'), { recursive: true });
      execFileSync('cp', ['-c', '-R', join(own, 'before'), kept]);
      console.log(`  The data from before the start is in ${kept}`);
    }
  }
} catch (error) {
  failure = error;
  console.log(`round ${round}: ${(error as Error).stack}`);
} finally {
  await cauldron.end('killed');
  await page?.close();
  disk?.close();
  if (!failure) rmSync(own, { recursive: true, force: true });
  else console.log(`The data is in ${own}`);
}

console.log(`\n${Math.max(0, round - 1)} rounds, a start took ${Math.round(Math.max(...starts))} ms at most`);
for (const { name } of works) {
  const mine = results.filter(({ work }) => work === name);
  const bad = mine.filter(isBad);
  const ages = mine.filter(({ kind }) => kind === 'lost').map(({ age = 0 }) => age);
  console.log(`${name.padEnd(10)}${round < 2 || !done.get(name)!.all ? 'not tried' : bad.length ? `${bad.length} BAD` : 'fine'}, ${done.get(name)!.all} confirmed${ages.length ? `, ${ages.length} losses of what was up to ${(Math.max(...ages) / 1000).toFixed(1)} s old` : ''}${mine.some(({ kind }) => kind === 'stuck') ? ', and something was stuck' : ''}`);
}
const isEmpty = works.some(({ name }) => !done.get(name)!.all);
await finish(failure || isEmpty || results.some(isBad) ? 1 : 0);
