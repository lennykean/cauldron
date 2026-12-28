// A program can take ten seconds to end. As long as that takes, the list and the side bar say the same word, also if
// somebody has typed `docker stop` in a terminal.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/doing.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, start } from './containers.ts';
import { inFront } from './story.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'doing') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
let code = 0;
try {
  await saysIt();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function saysIt(): Promise<void> {
  const list = await viewOf(page, 'containers');
  const engine = await engineOf(page);
  // Process 1 does not hear a signal that it has no handler for.
  await start(engine, 'slow', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], StopTimeout: 6 });
  const { command, typeInTerminal } = await inFront(page);
  await command('workbench.action.terminal.new');
  const row = () => list.$eval('[data-row="/slow"]', (row) => row.textContent ?? '');
  const side = async () => (await editor.trees()).replace(/\s+/g, ' ');
  const bothSay = async (word: string) => {
    const wanted = new RegExp(`slow ?${word}\\b`);
    await until(`both to say "${word}"`, async () => (await row()).includes(word) && wanted.test(await side()), 15_000);
    await page.screenshot({ path: join(options.out, `${word}.png`) });
  };
  for (const [typed, word] of [['stop', 'stopping'], ['start', 'running'], ['restart', 'restarting']] as const) {
    await typeInTerminal(`docker ${typed} slow\r`);
    await bothSay(word);
    say(`docker ${typed}: the list and the side bar say "${word}"`);
    if (word === 'stopping') await bothSay('stopped');
    if (word === 'restarting') await until('it to run again', async () => (await row()).includes('running') && /slow ?running\b/.test(await side()), 20_000);
  }
  say('when it is over, both say that, too');
}
