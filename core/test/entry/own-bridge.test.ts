// The cauldron-bridge that the page's server has started. Here, the server only says whether there is one.

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { createFolder, filesIn, removeFolders } from '#connect';
import { Cauldron } from '../../web/cauldron.ts';
import { disconnect } from '../client/support.ts';
import { networkOf, watchedParts } from './support.ts';

const folder = await createFolder();

after(async () => {
  await disconnect();
  await removeFolders();
});

test('the bridge that comes with the page is on until somebody turns it off', async (t) => {
  let hasBridge = true;
  const server = http.createServer((_, response) => response.writeHead(hasBridge ? 204 : 404).end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const bridge = `http://127.0.0.1:${(server.address() as AddressInfo).port}/bridge`;
  const own = { url: bridge.replace('http', 'ws'), token: '', startedBy: 'the server of this page' };
  /** What the machine is told when the page opens again, and what clients see. */
  const open = async () => {
    const calls: string[] = [];
    const engine = await Cauldron.start({ folder, bridge, parts: await watchedParts(calls) });
    t.after(() => engine.stop());
    const network = await networkOf(engine);
    const state = await network.inspect();
    return { engine, network, calls, seen: [state.own, state.bridge?.own, state.bridge?.url] };
  };

  let page = await open();
  assert.deepEqual([page.calls, page.seen], [[`useBridge ${JSON.stringify(own)}`], [true, true, null]]);
  await page.network.useBridge(null);
  page.engine.stop();

  page = await open();
  assert.deepEqual([page.calls, page.seen], [[], [true, undefined, undefined]]);
  const other = { token: 'secret', url: 'ws://127.0.0.1:9000/' };
  await page.network.useBridge(other);
  page.engine.stop();

  page = await open();
  assert.deepEqual([page.calls, page.seen], [[`useBridge ${JSON.stringify(other)}`], [true, false, other.url]]);
  await page.network.useBridge({});
  assert.equal(page.calls[1], `useBridge ${JSON.stringify(own)}`);
  page.engine.stop();
  assert.ok(!(await filesIn(folder)).includes('bridge'));

  // The page is from another server now. It has to be told where a bridge is.
  hasBridge = false;
  page = await open();
  assert.deepEqual([page.calls, page.seen], [[], [false, undefined, undefined]]);
  await assert.rejects(page.network.useBridge({}), { status: 400 });
  await page.network.useBridge(other);
  page.engine.stop();

  // What somebody has chosen while there was no other way does not count any more.
  hasBridge = true;
  page = await open();
  assert.deepEqual(page.calls, [`useBridge ${JSON.stringify(own)}`]);
  page.engine.stop();
});
