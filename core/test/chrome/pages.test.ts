// What only happens in a browser: a client in another page, and that page disappears.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFolder } from '#connect';
import { Cauldron } from '../../web/cauldron.ts';
import { collect, connectTo, text } from '../client/support.ts';
import { loginsOf } from '../entry/support.ts';

const Image = 'alpine:3.20.5';

test('the engine forgets a page that is gone', async () => {
  const engine = await Cauldron.start({ folder: await createFolder() });
  const docker = await connectTo(engine);
  await docker.containers.create({ name: 'echo', Image, Cmd: ['sh', '-c', 'cat; echo end'], OpenStdin: true, StdinOnce: true });

  // Another page attaches to the container, and disappears without a word.
  const frame = document.body.appendChild(document.createElement('iframe'));
  frame.src = 'visitor.html';
  await new Promise((resolve) => (frame.onload = resolve));
  const answers = new Map<string, () => void>();
  window.onmessage = ({ data }) => answers.get(data)?.();
  const says = (answer: string) => new Promise<void>((resolve) => answers.set(answer, resolve));

  const name = `wci-${crypto.randomUUID()}`;
  const { port1, port2 } = new MessageChannel();
  await assert.rejects(engine.accept(name, new MessageChannel().port1), /has to hold its lock/);
  const [isReady, isAttached] = [says('ready'), says('attached')];
  frame.contentWindow!.postMessage({ name, container: 'echo' }, '*', [port2]);
  await isReady;
  await engine.accept(name, port1);
  await isAttached;
  await docker.containers.start('echo');
  assert.equal((await docker.containers.inspect('echo')).State.Running, true);

  // Its input ends, as if it had said goodbye.
  frame.remove();
  assert.equal((await docker.containers.wait('echo')).StatusCode, 0);
  assert.equal(text(await collect(await docker.containers.logs('echo'))), 'end\n');
  engine.stop();
});

test('no script can read the key for the logins', async () => {
  const folder = await createFolder();
  const engine = await Cauldron.start({ folder });
  await (await loginsOf(engine)).add({ kind: 'variable', name: 'KEY', secret: 'x' });
  const resultOf = <T>(request: IDBRequest<T>) => new Promise<T>((resolve) => (request.onsuccess = () => resolve(request.result)));
  const database = await resultOf(indexedDB.open('cauldron-keys'));
  const key: CryptoKey = await resultOf(database.transaction('keys').objectStore('keys').get(folder));
  await assert.rejects(crypto.subtle.exportKey('raw', key), { name: 'InvalidAccessError' });
  database.close();
  engine.stop();
});
