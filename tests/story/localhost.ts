// In Cauldron's own terminal, `localhost` has what containers publish, as in a terminal on a PC with Docker. What
// somebody starts in that terminal stays there: their home folder is in it.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/localhost.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { inFront } from './story.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'localhost') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
let code = 0;
try {
  await reaches();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function reaches(): Promise<void> {
  const { command, terminal, typeInTerminal } = await inFront(page);
  await command('workbench.action.terminal.new');
  const says = (what: RegExp) => until(`the terminal to say ${what}`, async () => what.test(await terminal()), 60_000);
  // Any number that is free on this PC. The engine chooses it.
  await typeInTerminal('docker run -d --name web -P nginx && docker port web 80\r');
  await says(/127\.0\.0\.1:\d+/);
  const port = /127\.0\.0\.1:(\d+)/.exec(await terminal())![1]!;
  await typeInTerminal(`wget -qO- localhost:${port} | grep '<title>'\r`);
  await says(/<title>Welcome to nginx!<\/title>/);
  await page.screenshot({ path: join(options.out, 'reaches.png') });
  say(`wget localhost:${port} in Cauldron's own terminal gets the page of nginx`);
  if (!(await fetch(`http://127.0.0.1:${port}/`).then((answer) => answer.text())).includes('Welcome to nginx!')) throw new Error('This PC does not get it');

  // The number is far from everything else, so that nothing on this PC has it.
  await typeInTerminal('(while true; do echo secret | nc -l -p 28473; done) &\r');
  await typeInTerminal('sleep 2; nc localhost 28473 </dev/null; echo asked\r');
  await says(/secret\s+asked/);
  await sleep(3000);
  const outside = await fetch('http://127.0.0.1:28473/').then(() => 'answers', () => 'refuses');
  if (outside !== 'refuses') throw new Error('A server in the terminal is open on this PC');
  say('a server that somebody starts there answers in the terminal, and this PC does not have its port');
}
