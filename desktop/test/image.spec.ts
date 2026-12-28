import { expect, test } from './workbench.ts';

test('shows how an image was made', async ({ workbench }) => {
  const view = await workbench.open('image', { image: 'nginx:alpine' });
  const layers = view.getByRole('list', { name: 'Layers' }).getByRole('listitem');
  await expect(layers).toHaveCount(8);
  await expect(layers.last()).toContainText('alpine-minirootfs');
  await expect(layers.last()).toContainText('ENV NGINX_VERSION');
  await expect(view.getByRole('link', { name: 'stack-web-1' })).toBeVisible();

  const step = layers.first().getByRole('button');
  await expect(step).toHaveAttribute('aria-expanded', 'false');
  const { height } = (await step.boundingBox())!;
  await step.click();
  await expect(step).toHaveAttribute('aria-expanded', 'true');
  expect((await step.boundingBox())!.height).toBeGreaterThan(height * 2);
});

test('offers to pull what is not here', async ({ workbench }) => {
  const view = await workbench.open('image', { image: 'redis:alpine' }, { run: '' });
  await view.getByRole('button', { name: 'Pull' }).click();
  expect(await workbench.opened('pull')).toEqual({ image: 'redis:alpine' });
});
