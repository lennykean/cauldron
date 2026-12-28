// Another program on the PC has the port that somebody publishes in a terminal. The container runs, and they hear about it.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/taken.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { inFront } from './story.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'taken') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const other = createServer((_, response) => void response.end('the other program'));
await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
const { port } = other.address() as AddressInfo;
const WARNING = `Port ${port} did not open on this PC, because another program uses it.`;

const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
let code = 0;
try {
  await hears();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
other.close();
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function hears(): Promise<void> {
  await editor.command('workbench.action.terminal.new');
  const { terminal, typeInTerminal } = await inFront(page);
  const flat = async () => (await terminal()).replace(/\s+/g, ' ');
  const types = async (command: string) => {
    await typeInTerminal('clear\r');
    await sleep(500);
    await typeInTerminal(`${command}; echo do''ne\r`);
    await until(`"${command}" to end`, async () => /done/.test(await terminal()), 120_000);
    return flat();
  };
  const hearsIt = async (command: string, wanted: string) => {
    const said = await types(command);
    if (!said.includes(wanted)) throw new Error(`"${command}" says:\n${said}`);
    say(`${command}: ${wanted}`);
  };
  await hearsIt(`docker run -d --name web -p ${port}:80 nginx`, `WARNING: ${WARNING}`);
  await hearsIt('docker ps', `WARNING: web: ${WARNING}`);
  await page.screenshot({ path: join(options.out, 'said.png') });
  await hearsIt('docker restart -t 0 web', `WARNING: ${WARNING}`);

  const engine = await engineOf(page);
  await run(engine, 'cauldron-terminal', `mkdir -p /tmp/shop && printf 'services:\n  web:\n    image: nginx\n    ports: ["${port}:80"]\n' > /tmp/shop/compose.yaml`);
  await types('docker rm -f web');
  await hearsIt('docker compose -f /tmp/shop/compose.yaml up -d', `shop-web-1: ${WARNING}`);

  await new Promise((resolve) => (other.close(resolve), other.closeAllConnections()));
  await until('the port to lead to nginx', () => fetch(`http://127.0.0.1:${port}/`).then((answer) => answer.text(), () => '').then((text) => text.includes('Welcome to nginx!')), 30_000);
  const said = await types('docker ps');
  if (said.includes('WARNING')) throw new Error(`docker ps still warns:\n${said}`);
  say('when the other program has stopped, the port leads to nginx, and docker ps says nothing any more');
}
