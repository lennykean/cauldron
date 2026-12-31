// All logins, variables and files of the person, on one page. What somebody types or confirms is in the window of
// Cauldron, and editor/tests/secrets.test.mjs has it. All logins are invented, and nothing leaves this PC.

import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import type { FrameLocator } from '@playwright/test';
import { expect, test, type Workbench } from './workbench.ts';

declare const cauldron: CauldronClient;
declare const docker: DockerClient;
/** Only the window of Cauldron may add and allow, and not a view. */
declare const person: CauldronClient;

/** Two projects, and something of each kind. */
async function fill(workbench: Workbench): Promise<void> {
  await workbench.page.evaluate(async () => {
    const { logins, files } = person;
    const project = async (name: string) => {
      await docker.volumes.create({ Name: name });
      for await (const _ of await person.environments.create({ from: { volume: name }, filesOnly: true }));
      return (await person.access.get(name)).project;
    };
    const [shop, blog] = [await project('shop'), await project('blog')];
    const git = await logins.add({ kind: 'git', site: 'git.test', name: 'ada', secret: 'invented-8812' });
    await logins.allow(git.id, shop, { at: 'git.test/acme/shop', mayWrite: true });
    await logins.add({ kind: 'registry', site: 'registry.test', name: 'ada', secret: 'invented-8812' });
    const [key] = await logins.addVariables('STRIPE_KEY=invented-8812');
    await logins.allow(key!.id, shop, { gives: true });
    await logins.allow(key!.id, blog, { gives: true });
    await logins.add({ kind: 'variable', name: 'EDITOR', secret: 'vim-8812', isPublic: true });
    const text = new TextEncoder().encode('//registry.test/:_authToken=invented-8812\n');
    await files.createFolder({ host: true }, '/root/.aws');
    await files.write({ host: true }, '/root/.aws/config', text);
    await files.write({ host: true }, '/root/.npmrc', text);
  });
}

async function openPage(workbench: Workbench, size?: { width: number; height: number }): Promise<FrameLocator> {
  const outside: string[] = [];
  workbench.page.on('request', (request) => {
    const { hostname, protocol } = new URL(request.url());
    if (protocol.startsWith('http') && !/^(localhost|127\.0\.0\.1|.*\.localhost)$/.test(hostname)) outside.push(request.url());
  });
  const view = await workbench.open('logins', {}, { run: 'none', size });
  await expect(view.getByRole('heading', { name: 'Logins and Secrets' })).toBeVisible();
  await expect(view.getByText('None', { exact: true }).first()).toBeVisible();
  await fill(workbench);
  expect(outside).toEqual([]);
  return view;
}

const lineOf = (view: FrameLocator, name: string) => view.locator('[aria-expanded]').filter({ has: view.getByTitle(name, { exact: true }) });

test('each secret says who may use it, and one click takes it back', async ({ workbench }) => {
  const view = await openPage(workbench);
  await expect(lineOf(view, 'git.test')).toContainText('Git, as ada');
  await expect(lineOf(view, 'git.test')).toContainText('shop');
  await expect(lineOf(view, 'EDITOR')).toContainText('All environments');
  await expect(lineOf(view, '~/.npmrc')).toContainText('None');

  await lineOf(view, 'STRIPE_KEY').click();
  await view.getByRole('button', { name: 'Revoke STRIPE_KEY for shop' }).click();
  await expect(view.getByRole('status')).toContainText('may have kept a copy');
  await expect(lineOf(view, 'STRIPE_KEY')).not.toContainText('shop');
  await expect(lineOf(view, 'STRIPE_KEY')).toContainText('blog');
  const left = await workbench.page.evaluate(async () => (await cauldron.logins.list()).logins.find(({ name }) => name === 'STRIPE_KEY')!.permissions.map(({ project }) => project.name));
  expect(left).toEqual(['blog']);

  // Nothing on the page has a value, not even that of a setting.
  for (const name of ['EDITOR', 'git.test', '~/.npmrc']) await lineOf(view, name).click();
  expect(await view.locator('html').evaluate((html) => html.outerHTML)).not.toContain('8812');
});

test('it leads to Access, to the files, and to the questions of the window', async ({ workbench }) => {
  const view = await openPage(workbench);
  await lineOf(view, 'git.test').click();
  await view.getByRole('button', { name: 'Replace…' }).click();
  await view.getByRole('button', { name: 'Remove…' }).click();
  await view.getByRole('button', { name: 'Protect…' }).click();
  await view.getByRole('button', { name: 'Add', exact: true }).click();
  await view.getByRole('menuitem', { name: 'Variables…' }).click();
  await lineOf(view, '~/.npmrc').click();
  await view.getByRole('button', { name: 'Open', exact: true }).click();
  await view.getByRole('button', { name: 'Copy -v Option' }).click();
  await view.getByRole('button', { name: 'shop', exact: true }).click();
  const id = await workbench.page.evaluate(async () => (await cauldron.logins.list()).logins.find(({ site }) => site === 'git.test')!.id);
  expect(await workbench.done()).toEqual([
    { action: 'logins', task: 'replace', id },
    { action: 'logins', task: 'remove', id },
    { action: 'logins', task: 'protect' },
    { action: 'logins', task: 'add', kind: 'variable' },
    { action: 'files', home: true, path: '/root/.npmrc' },
    { action: 'copy', text: '-v ~/.npmrc:/root/.npmrc' },
    { action: 'open', view: 'access', params: { project: 'shop' } },
  ]);
});

test('nothing is cut off in a narrow place', async ({ workbench }) => {
  const view = await openPage(workbench, { width: 480, height: 800 });
  await lineOf(view, 'STRIPE_KEY').click();
  const isTooWide = await view.locator('html').evaluate((html) => [...html.querySelectorAll('*')].some((element) => element.getBoundingClientRect().right > innerWidth + 1));
  expect(isTooWide).toBe(false);
  await expect(view.getByRole('button', { name: 'Revoke STRIPE_KEY for blog' })).toBeInViewport();
});
