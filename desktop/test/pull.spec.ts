import { expect, test } from './workbench.ts';

test('finds an image and pulls it', async ({ workbench }) => {
  const view = await workbench.open('pull', {}, { run: '' });
  const field = view.getByLabel('Image name');
  await expect(view.getByRole('list', { name: 'Popular images' }).getByRole('listitem')).not.toHaveCount(0);
  await field.fill('redis');
  const first = view.getByRole('list', { name: 'Results' }).getByRole('button').first();
  await expect(first).toContainText('redis');
  await expect(view.getByText('can’t search Docker Hub')).toHaveCount(0);
  await field.press('ArrowDown');
  await expect(first).toBeFocused();
  await first.press('Enter');
  // The tag is selected, so that typing replaces it.
  await expect(field).toHaveValue('redis:latest');
  await field.pressSequentially('alpine');
  await expect(field).toHaveValue('redis:alpine');
  await field.press('Enter');

  const layers = view.getByRole('list', { name: 'Layers' }).getByRole('listitem');
  await expect(layers.first()).toBeVisible();
  await expect(view.getByText(/new layers, in/)).toBeVisible({ timeout: 20_000 });
  await view.getByRole('button', { name: 'Show Image' }).click();
  await expect(workbench.view.getByRole('heading', { name: 'redis:alpine' })).toBeVisible();
});

test('shows the registry search error once and clears it on success', async ({ workbench }) => {
  const view = await workbench.open('pull', {}, { run: '' });
  const field = view.getByLabel('Image name');
  await field.fill('registry.test/redis');
  const problem = view.getByText('registry.test has no search');
  await expect(problem).toHaveText('registry.test has no search');
  await field.fill('redis');
  await expect(view.getByRole('list', { name: 'Results' }).getByRole('button').first()).toContainText('redis');
  await expect(problem).toHaveCount(0);
});

test('stops a pull, and goes on later', async ({ workbench }) => {
  const view = await workbench.open('pull', { image: 'postgres:17-alpine' }, { run: '' });
  await expect(view.getByText(/MB\/s/)).toBeVisible();
  await view.getByRole('button', { name: 'Cancel' }).click();
  await expect(view.getByText('Cancelled', { exact: true })).toBeVisible();
  await view.getByRole('button', { name: 'Try Again' }).click();
  await expect(view.getByText(/new layers?, in/)).toBeVisible({ timeout: 30_000 });
});

test('says that an image is up to date', async ({ workbench }) => {
  const view = await workbench.open('pull', { image: 'redis:alpine' }, { run: 'none' });
  await expect(view.getByText('Up to date')).toBeVisible();
});

test('passes on what the registry says', async ({ workbench }) => {
  const view = await workbench.open('pull', { image: 'no/such-image' }, { run: 'none' });
  await expect(view.getByRole('button', { name: 'Try Again' })).toBeVisible();
  await expect(view.getByRole('status')).toContainText('no/such-image');
  await view.getByRole('button', { name: 'Pull Another…' }).click();
  await expect(view.getByLabel('Image name')).toHaveValue('');
});
