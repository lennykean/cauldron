import type { ContainerDetails, DockerClient } from '@cauldron/api-client';
import type { FrameLocator } from '@playwright/test';
import { expect, test, type Workbench } from './workbench.ts';

declare const docker: DockerClient;

/** A container that only runs as long as MODE has a value. */
const run = (workbench: Workbench) =>
  workbench.page.evaluate(async () => {
    for await (const _ of await docker.images.pull('nginx'));
    const { Id } = await docker.containers.create({
      name: 'web', Image: 'nginx', Entrypoint: ['sh', '-c', 'test -n "$MODE" || exit 3; sleep 1000'],
      StopTimeout: 1, Env: ['MODE=fast', 'API_TOKEN=very-secret'], HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8088' }] } },
    });
    await docker.containers.start(Id);
    return Id;
  });

const inspect = (workbench: Workbench): Promise<ContainerDetails> => workbench.page.evaluate(() => docker.containers.inspect('web'));

async function change(workbench: Workbench): Promise<FrameLocator> {
  await workbench.row('web').click({ button: 'right' });
  await workbench.view.getByRole('menuitem', { name: 'Variables and Ports…' }).click();
  await expect(workbench.view.getByRole('heading', { name: 'Change web' })).toBeVisible();
  return workbench.view;
}

/** The value of a variable that is in the form. */
const valueOf = (view: FrameLocator, i: number) => view.getByRole('textbox', { name: 'Value' }).nth(i);

test('a container gets another variable and another port, and stays the same one', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  const id = await run(workbench);
  const view = await change(workbench);
  const apply = view.getByRole('button', { name: 'Apply and Restart' });
  await expect(apply).toBeDisabled();
  // Only what somebody has set, and not what the image says.
  expect(await view.getByRole('textbox', { name: 'Variable' }).evaluateAll((all) => all.map((field) => (field as HTMLInputElement).value))).toEqual(['MODE', 'API_TOKEN']);
  await expect(view.locator('input[type=password]')).toHaveValue('very-secret');
  await view.getByRole('button', { name: 'Show' }).click();
  await expect(view.locator('input[type=password]')).toHaveCount(0);

  await valueOf(view, 0).fill('slow');
  await view.getByRole('textbox', { name: 'Port outside' }).fill('9090');
  await apply.click();
  await workbench.turnTo('Containers');
  await expect(workbench.row('web').getByRole('link', { name: '9090' })).toBeVisible();
  const { Id, Config, State } = await inspect(workbench);
  expect([Id, State.Running]).toEqual([id, true]);
  expect(Config.Env).toEqual(expect.arrayContaining(['MODE=slow', 'API_TOKEN=very-secret']));
});

test('what does not run with its new values goes back to the old ones', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  await run(workbench);
  const view = await change(workbench);
  await valueOf(view, 0).fill('');
  await view.getByRole('button', { name: 'Apply and Restart' }).click();
  const list = await workbench.turnTo('Containers');
  await expect(list.getByText('Not running since you changed MODE.')).toBeVisible();
  // Whoever tries something else wants it to run.
  await list.getByRole('button', { name: 'Edit…' }).click();
  await expect(workbench.view.getByRole('button', { name: 'Apply and Start' })).toBeEnabled();
  await workbench.turnTo('Containers');
  await list.getByRole('button', { name: 'Restore Old Values' }).click();
  await expect(workbench.row('web')).toContainText('running');
  await expect(list.getByRole('button', { name: 'Restore Old Values' })).toBeHidden();
  expect((await inspect(workbench)).Config.Env).toContain('MODE=fast');
});

test('a port that another container has is not taken', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'http' });
  await run(workbench);
  const view = await change(workbench);
  await view.getByRole('textbox', { name: 'Port outside' }).fill('8080');
  await expect(view.getByText('http-site-1 uses port 8080')).toBeVisible();
  await expect(view.getByRole('button', { name: 'Apply and Restart' })).toBeDisabled();
  await view.getByRole('button', { name: 'Use 8081' }).click();
  await expect(view.getByRole('button', { name: 'Apply and Restart' })).toBeEnabled();
});

test('only a container that nothing else describes can change, and its own page offers it, too', async ({ workbench }) => {
  for (const [container, times] of [['web', 1], ['stack-web-1', 0]] as const) {
    const view = await workbench.open('container', { container });
    if (container === 'web') await run(workbench);
    await view.getByRole('button', { name: 'More' }).click();
    await expect(view.getByRole('menuitem', { name: 'Duplicate…' })).toBeVisible();
    await expect(view.getByRole('menuitem', { name: 'Variables and Ports…' })).toHaveCount(times);
  }
});
