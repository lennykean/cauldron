import type { DockerClient } from '@cauldron/api-client';
import { expect, test } from './workbench.ts';

declare const docker: DockerClient;

test('says how the containers of a network reach each other', async ({ workbench }) => {
  const view = await workbench.open('network', { network: 'stack_back' });
  const containers = view.getByRole('table', { name: 'Containers' });
  await expect(containers.getByRole('row')).toHaveCount(3);
  // The name of the service comes first, with the port that Postgres listens on.
  const db = containers.getByRole('row', { name: 'stack-db-1' });
  await expect(db.getByRole('button', { name: 'db:5432' })).toBeVisible();
  await expect(db).toContainText('also stack-db-1');
  await db.getByRole('button', { name: 'db:5432' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'copy', text: 'db:5432' });
  // The web server is only in the other network of the project.
  await expect(containers).not.toContainText('stack-web-1');
});

test('opens a container of the network', async ({ workbench }) => {
  const view = await workbench.open('network', { network: 'stack_front' });
  await view.getByRole('table', { name: 'Containers' }).getByText('stack-client-1', { exact: true }).click();
  expect(await workbench.opened('container')).toBeTruthy();
});

test('connects a container, and disconnects it again', async ({ workbench }) => {
  const view = await workbench.open('network', { network: 'stack_back' });
  const containers = view.getByRole('table', { name: 'Containers' });
  await view.getByRole('button', { name: 'Connect…' }).click();
  await view.getByRole('menuitem', { name: 'stack-web-1' }).click();
  const web = containers.getByRole('row', { name: 'stack-web-1' });
  await expect(web.getByRole('button', { name: 'stack-web-1:80' })).toBeVisible();
  // Now all containers are in it.
  await expect(view.getByRole('button', { name: 'Connect…' })).toBeDisabled();
  await web.hover();
  await web.getByRole('button', { name: 'Disconnect' }).click();
  await expect(web).toHaveCount(0);
  await expect(containers.getByRole('row')).toHaveCount(3);
});

test("Docker's own network has no names, and cannot be removed", async ({ workbench }) => {
  const view = await workbench.open('network', { network: 'bridge' }, { run: 'none' });
  await expect(view.getByText('None', { exact: true })).toBeVisible();
  await workbench.page.evaluate(async () => {
    const { Id } = await docker.containers.create({ name: 'cache', Image: 'redis:alpine' });
    await docker.containers.start(Id);
  });
  const row = view.getByRole('row', { name: 'cache' });
  await expect(row.getByRole('button', { name: /^172\.17\.0\.\d+:6379$/ })).toBeVisible();
  await expect(view.getByText('By address, not by name')).toBeVisible();
  await view.getByRole('button', { name: 'More' }).click();
  await expect(view.getByRole('menuitem', { name: /Remove/ })).toHaveAttribute('aria-disabled', 'true');
});

test('a network that is gone says so', async ({ workbench }) => {
  const view = await workbench.open('network', { network: 'nothing' });
  await expect(view.getByRole('heading', { name: /^No network / })).toBeVisible();
});

test('the container table is one Tab stop with arrows inside', async ({ workbench }) => {
  const view = await workbench.open('network', { network: 'stack_back' });
  const { keyboard } = workbench.page;
  const table = view.getByRole('table', { name: 'Containers' });
  const bodyRow = '[role="row"]:has([role="cell"])';
  const rows = table.locator(bodyRow);
  await expect(rows).toHaveCount(2);
  await rows.first().focus();
  await keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await keyboard.press('Home');
  await expect(rows.first()).toBeFocused();
  await keyboard.press('End');
  await expect(rows.last()).toBeFocused();
  await keyboard.press('ArrowRight');
  await expect(rows.last().locator('button:focus')).toHaveCount(1);
  await keyboard.press('ArrowLeft');
  await expect(rows.last()).toBeFocused();
  expect(await table.locator(`${bodyRow}[tabindex="0"], ${bodyRow} [tabindex="0"]`).count()).toBe(1);
  expect(await table.locator(`${bodyRow} :is(button, a[href], input):not([tabindex="-1"])`).count()).toBe(0);
});
