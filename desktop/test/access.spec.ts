// What a project may use, on one page. The question before anything more is allowed is in the window of Cauldron, and
// tests/story/socket.ts has it.

import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import type { FrameLocator } from '@playwright/test';
import { expect, test, type Workbench } from './workbench.ts';

declare const cauldron: CauldronClient;
declare const docker: DockerClient;
/** Only the window of Cauldron may add and allow, and not a view. */
declare const person: CauldronClient;

async function openShop(workbench: Workbench, size?: { width: number; height: number }): Promise<FrameLocator> {
  const view = await workbench.open('access', { project: 'shop' }, { run: 'none', size });
  await workbench.page.evaluate(async () => {
    for await (const _ of await cauldron.environments.create({ from: { git: 'https://github.com/acme/shop' } }));
  });
  await expect(view.getByRole('heading', { name: 'shop access' })).toBeVisible({ timeout: 20_000 });
  return view;
}

const stateOf = (view: FrameLocator, line: string) => view.getByRole('radiogroup', { name: line, exact: true }).locator('input:checked');

test('one click takes something back, and what still runs can be stopped', async ({ workbench }) => {
  const view = await openShop(workbench);
  await expect(stateOf(view, 'Use Docker')).toHaveAccessibleName('Always');
  await expect(view.getByText('Includes agents and your own terminals')).toBeVisible();
  await expect(view.getByText('agents can do this without asking')).toBeVisible();

  await view.getByRole('radiogroup', { name: 'Use Docker' }).getByRole('radio', { name: 'Never' }).click();
  await expect(stateOf(view, 'Use Docker')).toHaveAccessibleName('Never');
  await expect(view.getByText('agents can do this without asking')).toHaveCount(0);
  const still = view.locator('[data-still]');
  await expect(still).toContainText('Still running');
  await still.getByRole('button', { name: 'Stop shop-db-1' }).click();
  await expect(still).not.toContainText('shop-db-1');
  expect(await workbench.page.evaluate(async () => (await docker.containers.inspect('shop-db-1')).State.Running)).toBe(false);
});

test('the name of a login leads to the page with all of them', async ({ workbench }) => {
  const view = await workbench.open('access', { project: 'shop' }, { run: 'none' });
  const id = await workbench.page.evaluate(async () => {
    await docker.volumes.create({ Name: 'shop' });
    for await (const _ of await person.environments.create({ from: { volume: 'shop' }, filesOnly: true }));
    const [key] = await person.logins.addVariables('STRIPE_KEY=invented-8813');
    await person.logins.allow(key!.id, (await person.access.get('shop')).project, { gives: true });
    return key!.id;
  });
  // It is the name of its line, too.
  await expect(stateOf(view, 'STRIPE_KEY')).toHaveAccessibleName('Always');
  await view.getByRole('button', { name: 'STRIPE_KEY', exact: true }).click();
  expect(await workbench.done()).toEqual([{ action: 'open', view: 'logins', params: { find: id } }]);
});

test('nothing is cut off in a narrow place', async ({ workbench }) => {
  const view = await openShop(workbench, { width: 520, height: 800 });
  const isTooWide = await view.locator('html').evaluate((html) => [...html.querySelectorAll('*')].some((element) => element.getBoundingClientRect().right > innerWidth + 1));
  expect(isTooWide).toBe(false);
  await expect(view.getByRole('radiogroup', { name: 'Use Docker' }).getByRole('radio', { name: 'Always' })).toBeInViewport();
});

test('a project that is gone says so', async ({ workbench }) => {
  const view = await workbench.open('access', { project: 'nobody' }, { run: 'none' });
  await expect(view.getByRole('heading', { name: 'Cannot show the access of nobody' })).toBeVisible();
});
