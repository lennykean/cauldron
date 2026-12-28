// In a private window, the browser keeps files in memory, and ends when one of them gets too large. So the page has to know
// where it is, and to refuse such files.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/private.ts [--out FOLDER]         CAULDRON_CHROME chooses another browser
//   node tests/story/private.ts --starts 20            only asks 20 new windows of each kind where their files are
//   node tests/story/private.ts --page FOLDER          another build of the page
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';

const { values: options } = parseArgs({
  options: { out: { type: 'string', default: join(cacheFolder, 'story', 'private') }, starts: { type: 'string' }, page: { type: 'string' } },
});
mkdirSync(options.out, { recursive: true });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const KINDS = ['normal', 'private', 'context'] as const;
type Kind = (typeof KINDS)[number];

/** `context` is how tests and other tools open a window that keeps nothing. */
async function openKind(kind: Kind) {
  const editor = await openPage({ address: '', folder: options.page, args: kind === 'private' ? ['--incognito'] : [] });
  if (kind === 'normal') return { page: editor.page, close: editor.close };
  const address = editor.page.url();
  const browser = editor.page.browser();
  // In a private browser, only the window from its start is private, and the tabs that a tool opens are not.
  const page = kind === 'context' ? await (await browser.createBrowserContext()).newPage() : (await browser.pages())[0]!;
  await editor.page.close();
  await page.setViewport({ width: 1385, height: 900 });
  await page.goto(address);
  return { page, close: editor.close };
}

const engineIn = (page: Parameters<typeof engineOf>[0]) => until('the engine', () => engineOf(page).catch(() => undefined), 60_000);

async function countStarts(starts: number): Promise<number> {
  let wrong = 0;
  for (const kind of KINDS) {
    const answers: Record<string, number> = {};
    for (let i = 0; i < starts; i++) {
      const { page, close } = await openKind(kind);
      const answer = await until('the space', async () => (await (await engineIn(page)).cauldron.machine()).space?.place, 60_000).catch((error: Error) => error.message);
      answers[answer] = (answers[answer] ?? 0) + 1;
      if (answer !== (kind === 'normal' ? 'disk' : 'memory')) wrong++;
      await close().catch(() => {});
    }
    say(`${kind}: ${Object.entries(answers).map(([answer, times]) => `${answer} ${times}`).join(', ')}`);
  }
  return wrong;
}

async function fillPrivateWindow(): Promise<number> {
  const { page, close } = await openKind('private');
  let isGone = false;
  // Otherwise, whoever waits for a program would wait for ever.
  const gone = new Promise<never>((_, fail) => page.browser().once('disconnected', () => {
    isGone = true;
    fail(new Error('The whole browser is gone'));
  }));
  gone.catch(() => {});
  try {
    const engine = await engineIn(page);
    await start(engine, 'large', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'] });
    await start(engine, 'other', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'] });
    if (!options.page) {
      await until('the page to say what this window is', () => page.$$eval('.statusbar-item', (all: Element[]) => all.some((item) => item.textContent!.includes('Private window'))), 60_000);
      await page.screenshot({ path: join(options.out, '1-says.png') });
      say('the page says that this window keeps nothing');
    }
    const said = await Promise.race([gone, run(engine, 'large', 'head -c 1300000000 /dev/zero | tr "\\0" x > /large; echo "ended with $?"; sync; ls -l /large')]);
    say(`a program writes 1.3 GB: ${said.trim().replace(/\s+/g, ' ')}`);
    if (!said.includes('No space left')) throw new Error('Nobody has refused the file');
    const other = await run(engine, 'other', 'head -c 100000000 /dev/zero | tr "\\0" x > /work && sync && wc -c < /work');
    if (Number(other) !== 100_000_000) throw new Error(`Another container cannot write: ${other}`);
    say('another container still writes 100 MB');
    await run(engine, 'large', 'rm -f /large && sync && head -c 200000000 /dev/zero | tr "\\0" x > /again && sync');
    say('after the file is deleted, the first container writes again');
    await page.screenshot({ path: join(options.out, '2-full.png') });
    return 0;
  } catch (error) {
    say(`FAILED: ${error instanceof Error ? error.stack : error}`);
    if (!isGone) await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
    return 1;
  } finally {
    await close().catch(() => {});
  }
}

const problems = options.starts ? await countStarts(Number(options.starts)) : await fillPrivateWindow();
process.exit(problems ? 1 : 0);
