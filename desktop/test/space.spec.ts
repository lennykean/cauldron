import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import { expect, test, type Workbench } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;

/** A volume that somebody has left behind, an image that nobody uses, and an empty volume. */
async function leaveThings(workbench: Workbench): Promise<void> {
  // Remove unused images preloaded by the workbench.
  await workbench.page.evaluate(async () => {
    for (const { Id, RepoTags } of await docker.images.list()) for (const name of RepoTags ?? [Id]) await docker.images.remove(name).catch(() => {});
  });
  await workbench.page.evaluate(async () => {
    for await (const _ of await docker.images.pull('redis:alpine'));
    const { Id } = await docker.containers.create({ name: 'old-db', Image: 'redis:alpine', HostConfig: { Binds: ['left:/data', 'nothing:/nothing'] } });
    await cauldron.files.write({ volume: 'left' }, '/dump.rdb', new Uint8Array(3_000_000));
    await docker.containers.remove(Id);
  });
}

const imageNames = (workbench: Workbench) => workbench.page.evaluate(async () => (await docker.images.list()).flatMap(({ RepoTags }) => RepoTags ?? []));
const volumeNames = (workbench: Workbench) => workbench.page.evaluate(async () => (await docker.volumes.list()).map(({ Name }) => Name));

test('says what is lost, and frees at once what comes back', async ({ workbench }) => {
  const view = await workbench.open('space');
  await leaveThings(workbench);
  const kept = view.getByRole('grid', { name: 'What Cauldron keeps' });
  const left = kept.getByRole('row').filter({ hasText: 'old-db' }).filter({ hasText: '3 MB' });
  await expect(left).toContainText('dump.rdb');
  await left.getByText('dump.rdb').hover();
  await expect(view.getByRole('tooltip')).toContainText('Can’t be restored');
  await expect(left.getByRole('checkbox')).not.toBeChecked();
  await expect(kept.getByRole('row').filter({ hasText: 'nothing' })).toContainText('empty');

  // It was used today, so nobody has chosen it yet.
  const image = kept.getByRole('row').filter({ hasText: 'redis:alpine' }).filter({ hasText: 'pulled' });
  await expect(image.getByRole('checkbox')).not.toBeChecked();
  await expect(view.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
  await image.getByRole('checkbox').check();
  await view.getByRole('button', { name: /^Remove \d.*B$/ }).click();
  await expect(view.getByRole('status')).toContainText('freed');
  await expect(image).toHaveCount(0);
  expect(await imageNames(workbench)).not.toContain('redis:alpine');
  await expect(left).toBeVisible();
});

test('shows the whole disk, and what is on it', async ({ workbench }) => {
  const view = await workbench.open('space');
  await leaveThings(workbench);
  const disk = view.getByRole('region', { name: 'The disk' });
  await expect(disk.getByRole('button', { name: 'Set limit…' })).toBeVisible();
  await expect(view.getByRole('banner')).not.toContainText(' of ');
  await expect(disk).toContainText(/Images .*Volumes /);
  await expect(disk).not.toContainText('Free');
  await expect(disk.locator('[data-share="free"]')).toHaveCount(0);
  await disk.getByRole('button', { name: 'Set limit…' }).click();
  await expect(view.getByRole('textbox', { name: 'Disk size in GB' })).toHaveValue('60');
  await disk.getByRole('button', { name: 'Set limit', exact: true }).click();
  await expect(view.getByRole('banner')).toContainText('of 60 GB');
  await expect(disk).toContainText(/Images .*Volumes .*Free 59.7 GB/);
  await disk.getByRole('button', { name: /^Volumes/ }).click();
  await expect(view.getByRole('searchbox', { name: 'Filter' })).toHaveValue('volume');
  await expect(view.getByRole('row').filter({ hasText: 'old-db' }).first()).toBeVisible();
});

test('changes the size of the disk, and says what is wrong with it', async ({ workbench }) => {
  const view = await workbench.open('space');
  await view.getByRole('button', { name: 'Set limit…' }).click();
  const field = view.getByRole('textbox', { name: 'Disk size in GB' });
  await expect(field).toBeFocused();
  // The text is selected, and the keys of the list do not get in the way.
  await workbench.page.keyboard.type('0.5');
  await expect(view.getByText('At least 1 GB')).toBeVisible();
  await expect(view.getByRole('button', { name: 'Set limit', exact: true })).toBeDisabled();
  await field.fill('80');
  await workbench.page.keyboard.press('Enter');
  await expect(field).toHaveCount(0);
  await expect(view.getByRole('banner')).toContainText('of 80 GB');
  await view.getByRole('button', { name: 'Resize…' }).click();
  await expect(field).toHaveValue('80');
  await field.fill('0.5');
  await expect(view.getByRole('button', { name: 'Resize', exact: true })).toBeDisabled();
  await workbench.page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
});

test('opens backup and restore', async ({ workbench }) => {
  const view = await workbench.open('space');
  await view.getByRole('button', { name: 'Backup and restore…' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'save-everything' });
});

test('asks before something goes for ever, and Enter changes nothing', async ({ workbench }) => {
  const view = await workbench.open('space');
  await leaveThings(workbench);
  await view.getByRole('checkbox', { name: 'left', exact: true }).check();
  await view.getByRole('button', { name: 'Remove 3 MB…' }).click();
  const question = view.getByRole('alertdialog', { name: 'Remove “left”?' });
  await expect(question).toContainText('Permanently deleted:');
  await expect(question).toContainText('dump.rdb');
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await workbench.page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);
  expect(await volumeNames(workbench)).toContain('left');
  await view.getByRole('button', { name: 'Remove 3 MB…' }).click();
  await question.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(view.getByRole('status')).toContainText('3 MB freed');
  expect(await volumeNames(workbench)).not.toContain('left');
});

test('an image that a container begins to use moves to what is in use', async ({ workbench }) => {
  const view = await workbench.open('space');
  await leaveThings(workbench);
  await view.getByRole('checkbox', { name: 'redis:alpine' }).check();
  await workbench.page.evaluate(async () => docker.containers.create({ name: 'test-run', Image: 'redis:alpine' }));
  await expect(view.getByRole('row', { expanded: false }).filter({ hasText: 'test-run' })).toContainText('redis:alpine');
  await expect(view.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
});

test('a project unfolds, and its question names its data', async ({ workbench }) => {
  const view = await workbench.open('space', { find: 'stack' });
  const project = view.getByRole('row', { expanded: true }).filter({ has: workbench.page.getByRole('button', { name: 'Remove stack…' }) });
  await expect(project).toContainText('3 containers');
  await expect(view.getByRole('row').filter({ hasText: /stack_data.*stack-db-1/ })).toBeVisible();
  await project.getByRole('button', { name: 'Remove stack…' }).click();
  const question = view.getByRole('alertdialog', { name: 'Remove “stack”?' });
  await expect(question.getByRole('checkbox', { name: /^Permanently delete the volume/ })).not.toBeChecked();
  await expect(question.getByRole('checkbox', { name: /^Also remove \d images/ })).toBeChecked();
  await question.getByRole('checkbox', { name: /^Permanently delete the volume/ }).check();
  await question.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(view.getByRole('status')).toContainText('freed');
  await expect(project).toHaveCount(0);
  expect(await workbench.page.evaluate(async () => (await docker.containers.list({ all: true })).length)).toBe(0);
});

test('works with the keyboard alone', async ({ workbench }) => {
  const view = await workbench.open('space');
  await leaveThings(workbench);
  await expect(view.getByRole('checkbox', { name: 'redis:alpine' })).toBeVisible();
  const { keyboard } = workbench.page;
  await view.getByRole('grid').focus();
  await keyboard.type('redis');
  await expect(view.getByRole('searchbox', { name: 'Filter' })).toHaveValue('redis');
  await keyboard.press('ArrowDown');
  await keyboard.press('Space');
  await expect(view.getByRole('checkbox', { name: 'redis:alpine' })).toBeChecked();
  await keyboard.press('Escape');
  await expect(view.getByRole('searchbox', { name: 'Filter' })).toHaveValue('');
  await keyboard.press('ControlOrMeta+Enter');
  await expect(view.getByRole('status')).toContainText('freed');
});

test('only the status bar says that the browser can delete everything', async ({ workbench }) => {
  for (const name of ['containers', 'space'] as const) {
    const view = await workbench.open(name, {}, { unkept: true });
    await expect(view.getByRole('button', { name: name === 'space' ? 'Backup and restore…' : /^300 MB space$/ })).toBeVisible();
    await expect(view.getByText(/bookmark/i)).toHaveCount(0);
  }
});
