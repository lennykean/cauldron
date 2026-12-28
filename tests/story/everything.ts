// Everything of Cauldron goes into a file, and comes back in another browser that has never seen it. Files that are
// damaged or cut off change nothing, and a browser that is killed in the middle goes on.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/everything.ts [--out FOLDER]        CAULDRON_CHROME chooses another browser
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start, type Engine } from './containers.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'everything') } } });
mkdirSync(options.out, { recursive: true });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const own = mkdtempSync(join(tmpdir(), 'everything-'));
const downloads = join(own, 'downloads');
mkdirSync(downloads);
const problems: string[] = [];
const expect = (what: string, is: unknown, should: unknown) => {
  if (JSON.stringify(is) !== JSON.stringify(should)) problems.push(`${what}: ${JSON.stringify(is)} instead of ${JSON.stringify(should)}`);
};
let editor: Awaited<ReturnType<typeof openPage>> | undefined;

const engineIn = (page: Page) => until('the engine', () => engineOf(page).catch(() => undefined), 60_000);
const stateOf = (page: Page) => page.$eval('#state', (state: Element) => ({ text: state.textContent!, isBad: state.hasAttribute('data-bad') }));
const query = (engine: Engine, sql: string) => run(engine, 'db', `psql -h localhost -U postgres -qtA -c "${sql}"`).then((text) => text.trim());
const isDatabaseReady = (engine: Engine) => query(engine, 'select 1').then((text) => text === '1', () => false);

/** Leaves Cauldron for the page with the file. */
async function openFilePage(page: Page): Promise<void> {
  page.on('dialog', (dialog) => void dialog.accept().catch(() => {}));
  await page.goto(new URL('/everything.html', page.url()).href);
  await until('the choices', () => page.$eval('#choices', (choices: Element) => !(choices as HTMLElement).hidden), 30_000);
}

/** Lets the page read a file, and returns what it says at the end. */
async function choose(page: Page, file: string): Promise<{ text: string; isBad: boolean }> {
  const input = (await page.$('#file'))!;
  await (input as unknown as { uploadFile(file: string): Promise<void> }).uploadFile(file);
  return until('an answer', async () => {
    const isBusy = await page.$eval('#progress', (progress: Element) => !(progress as HTMLElement).hidden);
    return isBusy ? undefined : stateOf(page);
  }, 180_000);
}

/** Everything from the first browser is there, and nothing else. */
async function isRight(page: Page, engine: Engine, when: string): Promise<void> {
  for (const container of ['worker', 'db']) {
    await until(`${container} to start`, async () => {
      await engine.docker.containers.start(container).catch(() => {});
      return (await engine.docker.containers.inspect(container)).State.Running;
    }, 60_000);
  }
  const files = await run(engine, 'worker', 'cd /work && sha256sum -c /sums 2>&1 | grep -vc OK; cat seven | cmp - 7 && cat "a b/ü/ß"; stat -c %a 1; cat /root/own');
  expect(`files ${when}`, files.trim().split(/\s+/), ['0', 'hi', '751', 'own']);
  await until('the database', () => isDatabaseReady(engine), 120_000);
  expect(`rows ${when}`, await query(engine, 'select count(*), count(*) filter (where md5(id::text) <> md5) from rows'), '20000|0');
  const folders = await page.evaluate(async () => Array.fromAsync(((await navigator.storage.getDirectory()) as unknown as { keys(): AsyncIterable<string> }).keys()));
  // `where` is the small file that shows whether this is a private window: see machine/src/images/files-in-memory.ts.
  expect(`folders ${when}`, folders.filter((name) => name !== 'where'), ['cauldron']);
}

let code = 0;
try {
  editor = await openPage({ address: '', profile: join(own, 'one') });
  // Browsers keep data by the address of a page, and the port belongs to that.
  const server = { port: Number(new URL(editor.page.url()).port) };
  let engine = await engineIn(editor.page);
  await start(engine, 'worker', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['Work:/work'] } });
  await run(engine, 'worker', 'cd /work && for i in $(seq 40); do head -c 3000000 /dev/urandom > $i; done && sha256sum * > /sums && ln -s 7 seven && mkdir -p "a b/ü" && echo hi > "a b/ü/ß" && chmod 751 1 && echo own > /root/own');
  await start(engine, 'db', { Image: 'postgres:17-alpine', Env: ['POSTGRES_HOST_AUTH_METHOD=trust'], HostConfig: { Binds: ['db:/var/lib/postgresql/data'] } });
  await until('the database', () => isDatabaseReady(engine), 120_000);
  await query(engine, 'create table rows as select id, md5(id::text) from generate_series(1, 20000) as id');
  await editor.page.evaluate(() => localStorage.setItem('from the first browser', 'yes'));
  // The database is writing when its page goes away.
  await sleep(1000);
  await openFilePage(editor.page);
  const session = await editor.page.browser().target().createCDPSession();
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  const before = performance.now();
  const asked: string[] = [];
  editor.page.on('dialog', (dialog) => asked.push(dialog.type()));
  await editor.page.click('#save');
  const name = await until('the download', () => readdirSync(downloads).find((file) => /^cauldron-[\d-]+\.tar\.gz$/.test(file)), 180_000);
  await until('the end', async () => /^Sent to browser · cauldron-[\d-]+\.tar\.gz$/.test((await stateOf(editor!.page)).text), 60_000);
  // For the browser, a download begins as if somebody left the page.
  expect('questions while it is saved', asked, []);
  const file = join(downloads, name);
  say(`saved ${name}, ${Math.round(statSync(file).size / 1e6)} MB in ${((performance.now() - before) / 1000).toFixed(1)} s`);
  await editor.page.screenshot({ path: join(options.out, '1-saved.png') });

  // Whoever checks files changes nothing.
  const whole = readFileSync(file);
  const damaged = Buffer.from(whole);
  damaged[Math.floor(damaged.length / 2)]! ^= 1;
  for (const [what, bytes] of Object.entries({ damaged, 'cut off': whole.subarray(0, -100_000), 'without its end': whole.subarray(0, -6), 'not ours': Buffer.from('hello') })) {
    const other = join(own, 'other.tar.gz');
    writeFileSync(other, bytes);
    const { text, isBad } = await choose(editor.page, other);
    say(`${what}: ${text}`);
    if (!isBad) problems.push(`a file that is ${what} seems to be fine`);
  }
  expect('a file that is fine', (await choose(editor.page, file)).isBad, false);
  await editor.page.click('#leave');
  await until('the choices again', () => editor!.page.$eval('#choices', (choices: Element) => !(choices as HTMLElement).hidden));
  await editor.close();

  const other = () => openPage({ address: '', profile: join(own, 'two'), server });
  editor = await other();
  await start(await engineIn(editor.page), 'worker', { Image: 'alpine:3.20', Cmd: ['sleep', '7'] });
  let continued = 0;
  for (const delay of [30, 5, 60, 15, 100]) {
    await openFilePage(editor.page);
    const answer = await choose(editor.page, file);
    if (delay === 30) {
      say(answer.text);
      await editor.page.screenshot({ path: join(options.out, '2-question.png') });
    }
    const process_ = editor.page.browser().process()!;
    await editor.page.click('#replace');
    await sleep(delay);
    const exit = once(process_, 'exit');
    process.kill(-process_.pid!, 'SIGKILL');
    await exit;
    await editor.close().catch(() => {});
    editor = await other();
    engine = await until('the engine', () => engineOf(editor!.page).catch(() => undefined), 90_000);
    // Cauldron has led to the page that goes on, and that one has come back.
    const wasInTheMiddle = await editor.page.evaluate(() => document.referrer.includes('everything'));
    continued += Number(wasInTheMiddle);
    say(`killed ${delay} ms after the click${wasInTheMiddle ? ', in the middle' : ''}`);
    await isRight(editor.page, engine, `after ${delay} ms`);
    // The browser itself writes this a few seconds later. So it can be missing if everything else was done already.
    if (wasInTheMiddle) expect('local storage', await editor.page.evaluate(() => localStorage.getItem('from the first browser')), 'yes');
  }
  if (!continued) problems.push('no kill was in the middle, so this says nothing about it');
  await sleep(3000);
  await editor.page.screenshot({ path: join(options.out, '3-back.png') });
  if (problems.length) throw new Error(problems.join('\n  '));
  say('everything is back in the other browser');
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await editor?.page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor?.close().catch(() => {}), sleep(20_000)]);
rmSync(own, { recursive: true, force: true });
process.exit(code);
