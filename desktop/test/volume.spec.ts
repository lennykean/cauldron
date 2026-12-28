import type { CauldronClient } from '@cauldron/api-client';
import { expect, test } from './workbench.ts';

declare const cauldron: CauldronClient;

test('names what is in a volume, and opens it in the editor', async ({ workbench }) => {
  const view = await workbench.open('volume', { volume: 'stack_data' });
  const names = view.locator('section', { hasText: 'Files' }).getByRole('listitem');
  // Folders come first.
  await expect(names.first()).toHaveText('base');
  await view.getByRole('button', { name: 'postgresql.conf' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'files', volume: 'stack_data', path: '/postgresql.conf' });
  await view.getByRole('button', { name: 'Open Files' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'files', volume: 'stack_data' });
});

test('shows what programs write while somebody looks', async ({ workbench }) => {
  const view = await workbench.open('volume', { volume: 'stack_data' });
  await expect(view.getByRole('button', { name: 'PG_VERSION' })).toBeVisible();
  await workbench.page.evaluate(() => cauldron.files.write({ volume: 'stack_data' }, '/new.sql', new TextEncoder().encode('select 1;')));
  await expect(view.getByRole('button', { name: 'new.sql' })).toBeVisible();
  await workbench.page.evaluate(() => cauldron.files.remove({ volume: 'stack_data' }, '/new.sql'));
  await expect(view.getByRole('button', { name: 'new.sql' })).toHaveCount(0);
});

test('says who uses the volume, and does not offer to remove it then', async ({ workbench }) => {
  const view = await workbench.open('volume', { volume: 'stack_data' });
  await expect(view.getByRole('complementary')).toContainText('/var/lib/postgresql/data');
  await view.getByRole('link', { name: 'stack-db-1' }).click();
  expect(await workbench.opened('container')).toBeTruthy();
  await workbench.page.evaluate(() => (document.querySelector('nav button') as HTMLElement).click());
  await view.getByRole('button', { name: 'More' }).click();
  await expect(view.getByRole('menuitem', { name: /Remove/ })).toHaveAttribute('aria-disabled', 'true');
});

test('a volume that is gone says so', async ({ workbench }) => {
  const view = await workbench.open('volume', { volume: 'nothing' });
  await expect(view.getByRole('heading', { name: /^No volume / })).toBeVisible();
});
