import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import type { FrameLocator } from '@playwright/test';
import type { Pc } from '../src/simulation/pc.ts';
import { expect, test, type Workbench } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;
declare const pc: Pc;

const state = (view: FrameLocator) => view.getByRole('status');
const start = (workbench: Workbench, options: { url?: string; token?: string; allow?: string[] } = {}) => workbench.page.evaluate((options) => pc.startBridge(options), options);

/** A container that wants to reach something, once. */
const reach = (workbench: Workbench, name: string, address: string) =>
  workbench.page.evaluate(
    async ([name, address]) => {
      for await (const _ of await docker.images.pull('alpine'));
      const { Id } = await docker.containers.create({ name, Image: 'alpine', Cmd: ['wget', '-T', '2', '-q', '-O', '-', address!] });
      await docker.containers.start(Id);
    },
    [name, address],
  );

test('shows the command that starts it, and connects as soon as it runs', async ({ workbench }) => {
  const view = await workbench.open('bridge');
  await expect(state(view)).toHaveText('Off');
  const access = view.getByText('The bridge allows internet access, localhost ports and approved private addresses.');
  const install = view.getByRole('button', { name: 'Install Bridge…' });
  await expect(access).toBeVisible();
  await expect(install).toBeVisible();
  await view.getByRole('button', { name: 'Turn On' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'bridge', on: true });
  await expect(state(view)).toHaveText('Waiting');

  await view.getByRole('button', { name: 'Copy' }).click();
  await expect(view.getByRole('button', { name: 'Copied' })).toBeVisible();
  const { text } = (await workbench.done()).find((action) => action.action === 'copy') as { text: string };
  const windows = await workbench.page.evaluate(() => navigator.userAgent.includes('Windows'));
  const pattern = windows ? /^\$env:CAULDRON_BRIDGE_TOKEN='(\S+)'; cauldron-bridge --origin (\S+)$/ :
    /^CAULDRON_BRIDGE_TOKEN=(\S+) cauldron-bridge --origin (\S+)$/;
  const [, token, origin] = pattern.exec(text)!;
  expect(origin).toBe(new URL(workbench.page.url()).origin);

  await start(workbench, { token });
  await expect(state(view)).toHaveText('On');
  await expect(access).toBeHidden();
  await expect(install).toBeHidden();
  const port = view.getByRole('row', { name: /localhost:8081/ });
  await expect(port).toContainText('stack-web-1');
  await port.getByRole('link').click();
  expect(await workbench.done()).toContainEqual({ action: 'browse', address: 'http://localhost:8081/', onPc: true });

  await workbench.page.evaluate(() => pc.stopBridge());
  await expect(state(view)).toHaveText('Waiting');
  await view.getByRole('button', { name: 'Turn Off' }).click();
  await expect(state(view)).toHaveText('Off');
});

test('takes the token of a bridge that somebody has started in another way', async ({ workbench }) => {
  const view = await workbench.open('bridge');
  const [url, token] = ['ws://127.0.0.1:51011/', 'bd66f0c1a2b3c4d5e6f708192a3b4c5d'];
  await start(workbench, { token });
  await view.getByRole('button', { name: 'Turn On' }).click();
  await expect(view.getByRole('heading', { name: 'Wrong token' })).toBeVisible();
  const field = view.getByRole('textbox', { name: 'Token' });
  await field.fill('too short');
  await field.press('Enter');
  await expect(view.getByText('At least 16 characters')).toBeVisible();
  await field.fill(token);
  await view.getByRole('button', { name: 'Connect' }).click();
  await expect(state(view)).toHaveText('On');

  // Everything that it has printed says also where it is, and then the view shows that.
  await workbench.page.evaluate(() => pc.stopBridge());
  await start(workbench, { url, token });
  await view.getByText('Already running').click();
  await field.fill(`cauldron-bridge 0.1.0\nListening on ${url}\nToken: ${token}\n`);
  await field.press('Enter');
  await expect(state(view)).toHaveText(`On at ${url}`);
  await expect(field).toBeHidden();
});

test('says which ports did not open, and shows a preview instead', async ({ workbench }) => {
  const view = await workbench.open('bridge');
  await workbench.page.evaluate(() => void pc.taken.add(8081));
  await start(workbench);
  await view.getByRole('button', { name: 'Turn On' }).click();
  const port = view.getByRole('row', { name: /localhost:8081/ });
  await expect(port).toContainText('Port in use');
  await port.getByRole('link').click();
  expect(await workbench.opened('preview')).toEqual({ address: 'http://localhost:8081/' });
});

test('names what containers could not reach, and how to allow it', async ({ workbench }) => {
  const view = await workbench.open('bridge', {}, { run: 'none' });
  await reach(workbench, 'mailer', 'http://smtp.example.com:587/');
  const refused = view.getByRole('table', { name: 'Not reached' });
  await expect(refused.getByRole('row', { name: /smtp\.example\.com:587/ })).toContainText('mailer');

  await start(workbench);
  await view.getByRole('button', { name: 'Turn On' }).click();
  await expect(state(view)).toHaveText('On');
  // It would work now.
  await expect(refused).toBeHidden();
  await reach(workbench, 'backup', 'http://192.168.1.10:9000/');
  const nas = refused.getByRole('row', { name: /192\.168\.1\.10:9000/ });
  await expect(nas).toContainText('A private address');
  await nas.getByRole('button', { name: 'Allow…' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'bridge', on: true, option: '--allow 192.168.1.10' });
  await expect(view.getByRole('heading', { name: 'Restart Bridge' })).toBeVisible();
  await expect(view.getByText(/cauldron-bridge --origin \S+ --allow 192\.168\.1\.10$/)).toBeVisible();
  await expect(nas.getByRole('button')).toBeHidden();

  await workbench.page.evaluate(() => pc.stopBridge());
  await expect(state(view)).toHaveText('Waiting');
  // It still shows the option, for whoever has not copied it yet.
  await expect(view.getByText(/--allow 192\.168\.1\.10$/)).toBeVisible();
  await start(workbench, { allow: ['192.168.1.10'] });
  await expect(state(view)).toHaveText('On');
  await expect(view.getByText(/--allow 192\.168\.1\.10$/)).toBeHidden();
  await expect(refused).toBeHidden();

  // Whoever allows something else next still wants the first one.
  await reach(workbench, 'printer', 'http://192.168.1.20/');
  await refused.getByRole('button', { name: 'Allow…' }).click();
  await expect(view.getByText(/ --allow 192\.168\.1\.10 --allow 192\.168\.1\.20$/)).toBeVisible();
});

test('others can turn it on and off too, such as the command in a terminal', async ({ workbench }) => {
  const view = await workbench.open('bridge', {}, { run: 'none' });
  await start(workbench);
  await workbench.page.evaluate(() => cauldron.network.useBridge({ token: 'a-token-from-the-terminal' }));
  await expect(state(view)).toHaveText('On');
  await expect(view.getByText('None')).toBeVisible();
  await workbench.page.evaluate(() => cauldron.network.useBridge(null));
  await expect(state(view)).toHaveText('Off');
});

test('a container leads to the bridge, and its ports open on this PC', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'stack-web-1' });
  const port = view.getByRole('link', { name: '8081:80' });
  await port.click();
  expect(await workbench.opened('preview')).toEqual({ address: 'http://localhost:8081/' });
  await workbench.turnTo('stack-web-1');

  await view.getByRole('button', { name: /^Allow (Mac|PC) apps…$/ }).click();
  expect(await workbench.done()).toContainEqual({ action: 'bridge', on: true });
  const web = await workbench.turnTo('stack-web-1');
  await expect(web.getByRole('button', { name: 'Waiting for cauldron-bridge' })).toBeVisible();
  await start(workbench);
  await expect(web.getByRole('button', { name: /cauldron-bridge|apps…/ })).toBeHidden();
  // A click still does the same. The browser of the PC is the second way.
  await port.click();
  expect((await workbench.done()).at(-1)).toEqual({ action: 'open', view: 'preview', params: { address: 'http://localhost:8081/' }, beside: true });
});

test('a port of the list opens next to it, and the browser is the second way', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await workbench.page.evaluate(async () => {
    for await (const _ of await docker.images.pull('nginx'));
    const { Id } = await docker.containers.create({ name: 'web', Image: 'nginx', HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8088' }] } } });
    await docker.containers.start(Id);
  });
  const entry = view.getByRole('menuitem', { name: 'Open localhost:8088 in Browser' });
  await workbench.row('web').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Open localhost:8088', exact: true }).click();
  const beside = { action: 'open', view: 'preview', params: { address: 'http://localhost:8088/' }, beside: true };
  expect((await workbench.done()).at(-1)).toEqual(beside);
  await workbench.turnTo('Containers');

  await workbench.page.evaluate(() => cauldron.network.useBridge({ token: 'a-token' }));
  await start(workbench, { token: 'a-token' });
  // The menu is as things were when it opened.
  await expect(async () => {
    await workbench.page.keyboard.press('Escape');
    await workbench.row('web').click({ button: 'right' });
    await expect(entry).toBeVisible({ timeout: 500 });
  }).toPass();
  await entry.click();
  expect((await workbench.done()).at(-1)).toEqual({ action: 'browse', address: 'http://localhost:8088/', onPc: true });
  // A click still does the same.
  await workbench.row('web').getByRole('link', { name: '8088' }).click();
  expect((await workbench.done()).at(-1)).toEqual(beside);
});

test('a container says what its app could not reach', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'worker' }, { run: 'none' });
  await expect(view.getByText(/^No container /)).toBeVisible();
  await reach(workbench, 'worker', 'https://api.example.com/v1/charges');
  await expect(view.getByText('This app tried to reach api.example.com.')).toBeVisible();
  await view.getByRole('button', { name: 'Turn On cauldron-bridge…' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'bridge', on: true });
});

test('a preview offers the port on this PC', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8081/index.html' });
  await expect(view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' })).toBeVisible();
  await view.getByRole('button', { name: /^Allow (Mac|PC) apps…$/ }).click();
  await start(workbench);
  await workbench.turnTo('Welcome to nginx!');
  await view.getByRole('button', { name: 'Open localhost:8081' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'browse', address: 'http://localhost:8081/index.html', onPc: true });
});
