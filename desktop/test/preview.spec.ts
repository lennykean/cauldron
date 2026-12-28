import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import type { FrameLocator, Route } from '@playwright/test';
import { expect, test } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;

const page = (view: FrameLocator) => view.frameLocator('iframe');
const nginx = (view: FrameLocator) => page(view).getByRole('heading', { name: 'Welcome to nginx!' });

test('reads a new file through the preview and opens its relative address', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8081/' });
  const app = page(view);
  await expect(nginx(view)).toBeVisible();
  await expect(workbench.page.locator('nav button')).toHaveText('Welcome to nginx!');
  await workbench.page.evaluate(async () => {
    const { Id } = await docker.containers.inspect('stack-web-1');
    await cauldron.files.write({ container: Id }, '/usr/share/nginx/html/status.json', new TextEncoder().encode('{"ready":true}'));
  });
  expect(await app.locator('body').evaluate(async () => (await fetch('/status.json')).json())).toEqual({ ready: true });

  const address = view.getByRole('textbox', { name: 'Address' });
  await expect(address).toHaveValue('localhost:8081');
  await address.fill('/status.json');
  await address.press('Enter');
  await expect(app.getByText('{"ready":true}')).toBeVisible();
  await expect(address).toHaveValue('localhost:8081/status.json');
  // JSON has no title.
  await expect(workbench.page.locator('nav button')).toHaveText('localhost:8081/status.json');

  await view.getByRole('button', { name: 'Open in Browser' }).click();
  // The browser finds the port at another address than the app is told.
  const { address: opened } = (await workbench.done()).find((action) => action.action === 'browse') as { address: string };
  expect(opened).toMatch(/^http:\/\/8081\.cauldron\.localhost:\d+\/status\.json$/);
});

test('an app cannot tell the view what to show', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8080/' }, { run: 'http' });
  await expect(nginx(view)).toBeVisible();
  await page(view).locator('body').evaluate(() => {
    const message = { type: 'show', view: 'pull', params: { image: 'evil.example/image' }, home: 'http://evil.example' };
    window.parent.postMessage(message, '*');
  });
  await workbench.page.waitForTimeout(500);
  await expect(view.getByRole('textbox', { name: 'Address' })).toHaveValue('localhost:8080');
});

test('goes back and forward, and loads again', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8080/' }, { run: 'http' });
  await expect(nginx(view)).toBeVisible();
  const [back, forward, reload] = ['Back', 'Forward', 'Reload'].map((name) => view.getByRole('button', { name }));
  await expect(back!).toBeDisabled();
  const address = view.getByRole('textbox', { name: 'Address' });
  await address.fill('8080/?page=2');
  await address.press('Enter');
  await expect(back!).toBeEnabled();
  await expect(address).toHaveValue('localhost:8080/?page=2');
  await back!.click();
  await expect(address).toHaveValue('localhost:8080');
  await forward!.click();
  await expect(address).toHaveValue('localhost:8080/?page=2');
  await page(view).locator('body').evaluate((body) => void (body.dataset.old = ''));
  await reload!.click();
  await expect(page(view).locator('body:not([data-old])')).toBeVisible();
});

test('a typed address wins over the page that is still loading', async ({ workbench }) => {
  const context = workbench.page.context();
  // The page that prepares the preview loads itself again when it is done. Here, somebody types before that, and the
  // answer to them comes after it.
  const isWorker = (url: URL) => url.host.startsWith('8080.') && url.pathname === '/' && !url.search;
  const later = (ms: number) => async (route: Route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    // The frame can be on its way to somewhere else by now.
    await route.continue().catch(() => {});
  };
  await context.route(isWorker, later(3000));
  await context.route('**/?page=2', later(5000));
  const view = await workbench.open('preview', { address: 'http://localhost:8080/' }, { run: 'http' });
  await expect.poll(() => workbench.page.frames().some((frame) => frame.url().startsWith('http://8080.') && !frame.url().includes('/.cauldron')), { timeout: 20_000 }).toBe(true);
  await workbench.page.waitForTimeout(500);
  const address = view.getByRole('textbox', { name: 'Address' });
  await address.fill('8080/?page=2');
  await address.press('Enter');
  await expect(nginx(view)).toBeVisible();
  await expect(address).toHaveValue('localhost:8080/?page=2');
});

test('says why there is nothing, and offers to start what is missing', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8080/' }, { run: 'http' });
  await expect(nginx(view)).toBeVisible();
  await workbench.page.evaluate(() => docker.containers.stop('http-site-1'));
  await expect(view.getByRole('heading', { name: 'Nothing at localhost:8080' })).toBeVisible();
  await expect(view.getByText('http-site-1 is stopped')).toBeVisible();
  await view.getByRole('button', { name: 'Start http-site-1' }).click();
  await expect(nginx(view)).toBeVisible();
  await expect(view.getByRole('heading')).toHaveCount(0);
});

test('does not take another container for the app of a project', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8080/', project: 'shop' }, { run: 'http' });
  await expect(view.getByRole('heading', { name: 'localhost:8080 belongs to http-site-1' })).toBeVisible();
  await view.getByRole('button', { name: 'Open http-site-1' }).click();
  await expect(nginx(view)).toBeVisible();
  await expect(view.getByRole('heading')).toHaveCount(0);
});

test('shows a server that somebody has started where they work, although nobody has published its port', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:80/' }, { run: 'http' });
  await expect(view.getByRole('heading', { name: 'Nothing at' })).toBeVisible();
  await workbench.page.evaluate(async () => {
    for await (const _ of await docker.images.pull('nginx:alpine'));
    const { Id } = await docker.containers.create({ name: 'bench', Image: 'nginx:alpine', HostConfig: { OpenPorts: true } });
    await docker.containers.start(Id);
  });
  await expect(nginx(view)).toBeVisible();
  await expect(view.getByRole('heading', { name: 'Nothing at' })).toHaveCount(0);
  await workbench.page.evaluate(() => docker.containers.stop('bench'));
  await expect(view.getByRole('heading', { name: 'Nothing at' })).toBeVisible();
});

test('only takes addresses of published ports', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:3000/' }, { run: 'http' });
  await expect(view.getByRole('heading', { name: 'Nothing at' })).toBeVisible();
  const address = view.getByRole('textbox', { name: 'Address' });
  await address.fill('example.com');
  await address.press('Enter');
  await expect(view.getByRole('alert')).toHaveText('Only localhost, for containers');
  await address.press('Escape');
  await expect(address).toHaveValue('localhost:3000');
  await expect(view.getByRole('alert')).toHaveCount(0);

  await view.getByRole('link', { name: 'localhost:8080' }).click();
  await expect(nginx(view)).toBeVisible();
});

test('leads to the logs of the app, and to other ports', async ({ workbench }) => {
  const view = await workbench.open('preview', { address: 'http://localhost:8081/' }, { run: 'stack,http' });
  await expect(nginx(view)).toBeVisible();
  await expect(view.getByRole('button', { name: 'stack-web-1' })).toBeVisible();
  await view.getByRole('button', { name: 'Open Ports' }).click();
  await view.getByRole('menuitemradio', { name: 'localhost:8080 http-site-1' }).click();
  await expect(view.getByRole('textbox', { name: 'Address' })).toHaveValue('localhost:8080');
  await expect.poll(() => workbench.page.frames().some((frame) => /^http:\/\/8080\.cauldron\.localhost:\d+\/$/.test(frame.url()))).toBe(true);
  await expect(nginx(view)).toBeVisible();
  await view.getByRole('button', { name: 'http-site-1' }).click();
  const { Id } = await workbench.page.evaluate(() => docker.containers.inspect('http-site-1'));
  expect(await workbench.opened('container')).toMatchObject({ container: Id, tab: 'logs' });
});
