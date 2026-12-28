// The profile that a browser gets in a test. Brave fetches the lists of its Shields after its first start, and our tests
// do not let any browser fetch something by itself. Without the lists, Brave blocks nothing, so a test in it says nothing
// about the Brave that people have. This puts what Brave has made of the lists into the profile, and it blocks from the
// first page on: editor/tests/shields.test.mjs. All worktrees share one copy for each version of Brave.
//
//   node tools/profile.ts           fetches the lists again, with an empty profile
//   node tools/profile.ts FOLDER    prepares this profile, for programs that cannot load this file
//
// What Brave puts in the place of some blocked scripts is not in it. Everything else is as after a normal start: the
// protection against fingerprinting needs no list.

import { execFileSync, spawn } from 'node:child_process';
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cacheDir } from './cache.ts';
import { chromePath } from './chrome.ts';

const LISTS = path.join('Default', 'adblock_cache');
/** Brave writes them again whenever another list has come. */
const [PATIENCE, QUIET] = [180_000, 25_000];

/** For the start of a browser: `userDataDir: await prepareProfile(folder)`. What is in the folder already stays. */
export async function prepareProfile(folder: string, program?: string): Promise<string> {
  const browser = program ?? (await chromePath());
  if (!isBrave(browser)) return folder;
  const lists = listsFor(browser);
  if (!existsSync(lists)) await fetchLists(browser);
  // On a Mac, such a copy takes no room.
  cpSync(lists, path.join(folder, LISTS), { recursive: true, force: false, mode: constants.COPYFILE_FICLONE });
  return folder;
}

const isBrave = (program: string): boolean => /brave/i.test(path.basename(program));

function listsFor(program: string): string {
  const [version] = /\d[\d.]+/.exec(execFileSync(program, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) ?? ['unknown'];
  return path.join(cacheDir, 'brave', `lists-${version}`);
}

async function fetchLists(program: string): Promise<void> {
  console.error('Brave fetches the lists of its Shields. This happens once, and takes a minute.');
  const lists = listsFor(program);
  const profile = mkdtempSync(path.join(tmpdir(), 'cauldron-brave-'));
  const brave = spawn(program, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  const ended = new Promise((resolve) => brave.once('exit', resolve));
  try {
    await whenComplete(path.join(profile, LISTS));
    mkdirSync(path.dirname(lists), { recursive: true });
    const work = mkdtempSync(path.join(path.dirname(lists), 'new-'));
    cpSync(path.join(profile, LISTS), work, { recursive: true });
    // Another test can have been faster, and somebody can be reading the old ones.
    if (existsSync(lists)) renameSync(lists, `${work}-before`);
    renameSync(work, lists);
    console.error(`They are in ${lists}.`);
  } finally {
    brave.kill();
    await ended;
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

/** Resolves when nothing in the folder has changed for a while. */
async function whenComplete(folder: string): Promise<void> {
  const end = Date.now() + PATIENCE;
  let [known, since] = ['', Date.now()];
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const now = existsSync(folder) ? readdirSync(folder).map((name) => `${name} ${statSync(path.join(folder, name)).mtimeMs}`).join() : '';
    if (now !== known) [known, since] = [now, Date.now()];
    if (known && Date.now() - since > QUIET) return;
  }
  throw new Error(`Brave has not fetched its lists within ${PATIENCE / 1000} seconds. It needs a connection to the internet`);
}

if (import.meta.main) {
  const [folder] = process.argv.slice(2);
  const program = await chromePath();
  if (folder) await prepareProfile(folder, program);
  else if (!isBrave(program)) throw new Error('Only Brave has such lists. Set CAULDRON_CHROME to its program');
  else await fetchLists(program);
}
