// Takes the two pictures in screenshots/, of the real side panel with real containers.

import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { DockerClient, WebSocketConnection } from '@cauldron/api-client';
import { DockerConnection, startProxy } from '@cauldron/dev-proxy';
import { docker, eventually, preparePull, pullTestImage, TEST_IMAGE } from '@cauldron/test-support';
import { openExtension } from '@cauldron/test-support/browser';

const WEB_IMAGE = 'nginx:1.27.5-alpine-slim';
const FOLDER = join(import.meta.dirname, '../screenshots');

/** 8080 looks familiar in a picture, but something else on the PC may use it. */
const port = await new Promise<string>((resolve) => {
  const server = createServer().on('error', () => resolve('')).listen(8080, '127.0.0.1', () => server.close(() => resolve('8080')));
});

const proxy = await startProxy({ docker: new DockerConnection() });
const throughProxy = new DockerClient(new WebSocketConnection(proxy.address, proxy.token));
const created: string[] = [];
const run = async (name: string, options: Parameters<typeof docker.containers.create>[0]) => {
  const { Id } = await throughProxy.containers.create({ name, ...options });
  created.push(Id);
  await throughProxy.containers.start(Id);
  return Id;
};

await pullTestImage();
const { finished } = await preparePull(WEB_IMAGE);
const session = await openExtension({ proxy: `${proxy.address}/#${proxy.token}` });
try {
  const { panel } = session;
  await mkdir(FOLDER, { recursive: true });
  for await (const _ of await throughProxy.images.pull(WEB_IMAGE));
  await run('shop-migrate', { Image: TEST_IMAGE, Cmd: ['true'] });
  await run('shop-worker', { Image: TEST_IMAGE, Cmd: ['sleep', '300'] });
  const web = await run('shop-web', { Image: WEB_IMAGE, HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: port }] } } });
  const { Ports } = (await docker.containers.inspect(web)).NetworkSettings;
  const address = `http://127.0.0.1:${Ports['80/tcp']![0]!.HostPort}`;
  await eventually('nginx', () => fetch(address).then(({ ok }) => ok, () => false));
  for (const path of ['/', '/index.html', '/products']) await fetch(address + path);

  await (await panel.waitForSelector('::-p-aria([name="Logs of shop-web"][role="button"])'))!.click();
  await eventually('the logs', () => panel.$eval('[role=log]', (log) => log.textContent.includes('/products')));
  await panel.mouse.move(0, 0);
  for (const theme of ['light', 'dark'] as const) {
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
    await panel.screenshot({ path: join(FOLDER, `panel-${theme}.png`) });
    console.log(join(FOLDER, `panel-${theme}.png`));
  }
} finally {
  await session.close();
  for (const id of created) await throughProxy.containers.remove(id, { force: true, volumes: true });
  await throughProxy.images.remove(WEB_IMAGE);
  await finished();
  await proxy.close();
}
