import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import { expect, test } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;

test('shows what all containers of a project write, and only some of it', async ({ workbench }) => {
  await workbench.open('containers');
  const stack = workbench.row('stack');
  await stack.hover();
  await stack.getByRole('button', { name: 'Logs of stack' }).click();
  expect(await workbench.opened('logs')).toEqual({ project: 'stack' });
  const view = await workbench.turnTo('stack: Logs');
  const log = view.getByRole('log');
  await expect(log).toContainText('client  PING db');
  const only = view.getByRole('group', { name: 'Containers' });
  await expect(only.getByRole('button')).toHaveText(['client', 'db', 'web']);

  await only.getByRole('button', { name: 'client' }).click();
  await expect(view.getByText('1 of ')).toBeVisible();
  await expect(log).not.toContainText('nginx');
  // With a key held, one more.
  await only.getByRole('button', { name: 'db' }).click({ modifiers: ['Shift'] });
  await expect(log).toContainText('database system is ready to accept connections');
  await expect(log).not.toContainText('nginx');
  await only.getByRole('button', { name: 'db' }).click();
  await only.getByRole('button', { name: 'db' }).click();
  await expect(log).toContainText('nginx');

  // What the containers write from now on, and which one has started again.
  await workbench.page.evaluate(() => docker.containers.restart('stack-client-1', { timeout: 0 }));
  await expect(log.getByText('client: Started')).toBeVisible();
  await expect(log.getByText('PING db')).toHaveCount(2);
});

test('a place in a file opens the file there', async ({ workbench }) => {
  const view = await workbench.open('logs', { project: 'tools' }, { run: '' });
  await expect(view.getByRole('heading', { name: 'tools has no containers' })).toBeVisible();
  const id = await workbench.page.evaluate(async () => {
    for await (const _ of await docker.images.pull('alpine')) void _;
    const Cmd = ['sh', '-c', 'echo "Error: no such table"; echo "    at query (/app/db.js:12:5)"; echo "src/app.ts:3:1 - see https://example.com/help"; sleep 1000'];
    const { Id } = await docker.containers.create({ name: 'tools-web-1', Image: 'alpine', Cmd, WorkingDir: '/work', Labels: { 'com.docker.compose.project': 'tools', 'com.docker.compose.service': 'web' } });
    await docker.containers.start(Id);
    return Id;
  });
  await view.getByRole('link', { name: '/app/db.js:12:5' }).click();
  await view.getByRole('link', { name: 'src/app.ts:3:1' }).click();
  await expect.poll(async () => (await workbench.done()).filter(({ action }) => action === 'files')).toEqual([
    { action: 'files', container: id, path: '/app/db.js', line: 12, column: 5 },
    { action: 'files', container: id, path: '/work/src/app.ts', line: 3, column: 1 },
  ]);
  await expect(view.getByRole('link', { name: 'https://example.com/help' })).toBeVisible();
});
