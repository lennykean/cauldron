import type { DockerClient } from '@cauldron/api-client';
import { expect, test } from './workbench.ts';

declare global {
  interface Window {
    docker: DockerClient;
  }
}

test('shows and searches logs', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'stack-db-1' });
  await expect(view.getByText('database system is ready to accept connections').last()).toBeVisible();
  const found = view.locator('[data-found]');
  await view.getByLabel('Filter').fill('DATABASE SYSTEM is ready');
  await expect(view.getByText(/^\d+ of \d+ lines$/)).toBeVisible();
  await expect(found.first()).toHaveText('database system is ready');
  await view.getByRole('button', { name: 'Match Case' }).click();
  await expect(found).toHaveCount(0);
  await view.getByRole('button', { name: 'Match Case' }).click();
  await view.getByRole('button', { name: 'Use Regular Expression' }).click();
  await view.getByLabel('Filter').fill('listening on .* socket');
  await expect(found.first()).toContainText('listening on Unix socket');
});

test('shows the prompt of a shell, and what somebody types there', async ({ workbench }) => {
  const list = await workbench.open('containers', {}, { run: 'none' });
  await workbench.page.evaluate(async () => {
    const { Id } = await window.docker.containers.create({ name: 'shell', Image: 'redis:alpine', Cmd: ['sh'], Tty: true, OpenStdin: true });
    await window.docker.containers.start(Id);
  });
  // A click on the row would only unfold it.
  await list.getByText('shell', { exact: true }).hover();
  await list.getByRole('row').filter({ hasText: 'shell' }).getByRole('button', { name: 'Logs' }).click();
  const logs = workbench.view.getByRole('log');
  await expect(logs).toContainText('/data #');
  await workbench.page.evaluate(async () => {
    const { input } = await window.docker.containers.attach('shell');
    await input.getWriter().write(new TextEncoder().encode('echo $((6 * 7))\r'));
  });
  await expect(logs.getByText('42', { exact: true })).toBeVisible();
});

test('shows processes as a tree', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'stack-web-1', tab: 'processes' });
  await expect(view.getByText('nginx: master process').first()).toBeVisible();
  await expect(view.getByText('nginx: worker process').first()).toBeVisible();
});

test('measures from the first second', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'stack-client-1', tab: 'statistics' });
  await expect(view.getByRole('heading', { name: 'CPU' })).toBeVisible();
  await expect(view.getByRole('heading', { name: 'Memory' })).toBeVisible();
  await expect(view.getByText('% now').or(view.getByText(/^\d+(\.\d+)?%$/)).first()).toBeVisible({ timeout: 15_000 });
});

test('shows the configuration, and what comes from the image', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'stack-db-1', tab: 'configuration' });
  await expect(view.getByText('/var/lib/postgresql/data').first()).toBeVisible();
  const fromImage = view.getByText('PG_MAJOR').first();
  await expect(fromImage).toBeHidden();
  await view.getByText(/from the image/).first().click();
  await expect(fromImage).toBeVisible();
});

test('follows a container through its life', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'stack-client-1' });
  await view.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(view.getByRole('button', { name: 'Start', exact: true })).toBeVisible({ timeout: 15_000 });
  await view.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(view.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  // Somebody removes it in the terminal.
  await workbench.page.evaluate(() => window.docker.containers.remove('stack-client-1', { force: true }));
  await expect(view.getByText('Removed', { exact: true })).toBeVisible();
});

test('says when there is no such container', async ({ workbench }) => {
  const view = await workbench.open('container', { container: 'nobody' }, { run: 'none' });
  await expect(view.getByRole('heading', { name: 'No container nobody' })).toBeVisible();
});
