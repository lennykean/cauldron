// Opens the page in Chrome, and lets the `docker` command of this PC use the containers in it.
//
//   node tests/story/docker.ts /tmp/page.sock               the page in editor/dist/web
//   node tests/story/docker.ts /tmp/page.sock --page FOLDER another build of the page
//   DOCKER_HOST=unix:///tmp/page.sock docker run --rm alpine echo hi
//
// With `--memory SECONDS`, it says again and again how much memory the page needs.
import { parseArgs } from 'node:util';
import { serve } from '../../core/web/daemon.ts';
import type { Cauldron } from '../../core/web/cauldron.ts';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import { MessageConnection, messagePortChannel } from '../../extension/api-client/src/index.ts';
import { portOf } from './engine.ts';
import { memoryOf } from './memory.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { page: { type: 'string' }, memory: { type: 'string' } } });
const [socket] = positionals;
if (!socket) {
  console.error('usage: node tests/story/docker.ts SOCKET [--page FOLDER] [--memory SECONDS]');
  process.exit(2);
}
const editor = await openPage({ address: '', ...(values.page && { folder: values.page }) });
const daemon = await serve({ connect: async () => ({ port: await portOf(editor.page), disconnect() {} }) } as unknown as Cauldron, { socket });
console.log(`DOCKER_HOST=${daemon.url}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await editor.close();
    process.exit(0);
  });
}

if (values.memory) {
  const engine = new MessageConnection(messagePortChannel(await portOf(editor.page)));
  for (;;) {
    const { page, containers, each } = await memoryOf(editor.browser, engine);
    console.log(`${new Date().toTimeString().slice(0, 8)}  page ${page} MB, containers ${containers} MB: ${each.join(', ') || 'none run'}`);
    await sleep(Number(values.memory) * 1000);
  }
}
