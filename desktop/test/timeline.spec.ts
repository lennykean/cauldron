import type { CauldronClient, DockerClient, Moment } from '@cauldron/api-client';
import { expect, test, type Workbench } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;

const containers = ({ page }: Workbench) => page.evaluate(async () => (await docker.containers.list()).map(({ Names }) => Names![0]!.slice(1)).sort());
const moments = ({ page }: Workbench): Promise<Moment[]> =>
  page.evaluate(async () => {
    for await (const news of await cauldron.state.follow()) return news.moments;
    return [];
  });

test('saves the machine, and names, renames and removes the moment', async ({ workbench }) => {
  const view = await workbench.open('timeline');
  await expect(view.getByText('stack started')).toBeVisible();
  await view.getByRole('button', { name: 'Save Moment' }).click();
  // The name is only a proposal, so typing replaces it.
  const field = view.getByRole('textbox', { name: 'Name' });
  await expect(field).toHaveValue('After stack started');
  await expect(field).toBeFocused();
  await workbench.page.keyboard.type('Everything works');
  await workbench.page.keyboard.press('Enter');
  await expect(view.getByRole('listitem').filter({ hasText: 'Everything works' }).first()).toBeVisible();

  await view.getByRole('region', { name: 'Now' }).getByRole('button', { name: /Everything works/ }).click();
  const look = view.getByRole('region', { name: 'What there was' });
  await look.getByRole('button', { name: 'Rename' }).click();
  await workbench.page.keyboard.type('Ready');
  await workbench.page.keyboard.press('Enter');
  await expect(look.getByRole('heading', { name: 'Ready' })).toBeFocused();
  expect((await moments(workbench)).flatMap(({ name }) => name ?? [])).toEqual(['Ready']);

  // A name says that somebody wants to keep it.
  await expect(look.getByRole('button', { name: 'Remove' })).toBeEnabled();
  await look.getByRole('button', { name: 'Remove' }).click();
  await expect(look.getByText('Remove “Ready”? This cannot be undone.')).toBeVisible();
  await workbench.page.keyboard.press('Escape');
  await expect(look.getByText('Remove “Ready”?')).toHaveCount(0);
  await look.getByRole('button', { name: 'Remove' }).click();
  await look.getByRole('group', { name: 'Remove' }).getByRole('button', { name: 'Remove' }).click();
  await expect(view.getByText('Ready')).toHaveCount(0);
  await expect(view.getByRole('region', { name: 'Now' })).toBeVisible();
});

test('looks back without changing anything, goes back, and undoes that', async ({ workbench }) => {
  const { page } = workbench;
  const view = await workbench.open('timeline');
  await page.evaluate(() => cauldron.state.save({ name: 'With the web server' }));
  await page.evaluate(() => docker.containers.remove('stack-web-1', { force: true }));
  await expect(view.getByText('web removed')).toBeVisible();
  const without = ['stack-client-1', 'stack-db-1'];

  const slider = view.getByRole('slider', { name: 'Time' });
  const look = view.getByRole('region', { name: 'What there was' });
  const row = view.getByRole('listitem').filter({ hasText: 'With the web server' }).first();
  await row.hover();
  await expect(look.getByRole('heading', { name: 'With the web server' })).toBeVisible();
  await expect(look.getByRole('button', { name: 'Go Back' })).toBeDisabled();
  await view.getByRole('heading', { name: 'Rewind' }).hover();
  await expect(look).toHaveCount(0);

  await row.click();
  await expect(slider).toHaveAttribute('aria-valuetext', /^With the web server, /);
  await expect(look.getByText('1 container would come back')).toBeVisible();
  await expect(look.getByRole('row', { name: 'web' })).toContainText('RunningRemoved');
  expect(await containers(workbench)).toEqual(without);

  await look.getByRole('button', { name: 'Go Back' }).click();
  await expect(view.getByRole('status').filter({ hasText: 'Back at “With the web server”' })).toBeVisible();
  await expect(slider).toHaveAttribute('aria-valuetext', 'Now');
  expect(await containers(workbench)).toEqual([...without, 'stack-web-1']);
  // What was there before stays as a branch.
  await expect(view.getByText('Went back to With the web server')).toBeVisible();
  await expect(view.getByText('web removed')).toBeVisible();

  await view.getByRole('button', { name: 'Undo' }).click();
  await expect(view.getByText('Went back to With the web server')).toHaveCount(0);
  await expect.poll(() => containers(workbench)).toEqual(without);
});

test('the keyboard goes along the thread, and never back by accident', async ({ workbench }) => {
  const { page } = workbench;
  const view = await workbench.open('timeline', {}, { story: true });
  const slider = view.getByRole('slider', { name: 'Time' });
  await view.getByRole('button', { name: 'Save Moment' }).focus();
  await page.keyboard.press('Tab');
  await expect(slider).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(slider).not.toHaveAttribute('aria-valuetext', 'Now');
  await page.keyboard.press('Home');
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
  await page.keyboard.press('End');
  await expect(slider).toHaveAttribute('aria-valuetext', 'Now');
  // From row to row, up to the name.
  await expect(async () => {
    await page.keyboard.press('PageDown');
    await expect(slider).toHaveAttribute('aria-valuetext', /^Checkpoint, /, { timeout: 50 });
  }).toPass();

  const before = await containers(workbench);
  await page.keyboard.press('Enter');
  await expect(view.getByRole('heading', { name: 'Checkpoint' })).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
  expect((await moments(workbench)).filter(({ id, cause }) => cause === 'restore' && !id.startsWith('story'))).toEqual([]);
  expect(await containers(workbench)).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(slider).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(slider).toHaveAttribute('aria-valuetext', 'Now');
});

test('a moment as a file, and back from it', async ({ workbench }, info) => {
  const { page } = workbench;
  const view = await workbench.open('timeline');
  await page.evaluate(() => cauldron.state.save({ name: 'v1/2' }));
  await page.evaluate(() => docker.containers.remove('stack-web-1', { force: true }));
  await view.getByRole('listitem').filter({ hasText: 'v1/2' }).first().click();
  const look = view.getByRole('region', { name: 'What there was' });
  await look.getByRole('button', { name: 'Download' }).click();
  await expect(look.getByText('also passwords and keys')).toBeVisible();
  const download = page.waitForEvent('download');
  await look.getByRole('group', { name: 'Download' }).getByRole('button', { name: 'Download' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('v1-2.cauldron');
  const path = info.outputPath('saved.cauldron');
  await file.saveAs(path);
  await expect(look.getByRole('button', { name: 'Go Back' })).toBeVisible();

  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  const chooser = view.locator('input[type=file]');
  const now = view.getByRole('region', { name: 'Now' });
  await chooser.setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not a machine') });
  await now.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(view.getByRole('alert')).toContainText('This is not a saved machine');
  await chooser.setInputFiles(path);
  await now.getByRole('button', { name: 'Open', exact: true }).click();
  // It is only there to look at, until somebody goes there.
  await look.getByRole('button', { name: 'Go There' }).click();
  await expect(view.getByRole('status').filter({ hasText: 'Now at “v1/2”' })).toBeVisible();
  expect(await containers(workbench)).toEqual(['stack-client-1', 'stack-db-1', 'stack-web-1']);
});

test('a large file can be stopped on its way, and other moments can be looked at', async ({ workbench }) => {
  const { page } = workbench;
  const view = await workbench.open('timeline');
  await page.evaluate(() => cauldron.state.save({ name: 'Here' }));
  await view.locator('body').evaluate(() => {
    // It has no end, so the test does not depend on how fast it goes.
    File.prototype.stream = () =>
      new Blob([new Uint8Array(1000)]).stream().pipeThrough(new TransformStream({ flush: () => new Promise(() => {}) }));
  });
  await view.locator('input[type=file]').setInputFiles({ name: 'large.cauldron', mimeType: '', buffer: Buffer.alloc(5_000_000) });
  const now = view.getByRole('region', { name: 'Now' });
  await now.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(now.getByText(/ kB of 5 MB/)).toBeVisible();
  await view.getByRole('listitem').filter({ hasText: 'Here' }).first().hover();
  await expect(view.getByRole('region', { name: 'What there was' })).toBeVisible();
  await view.getByRole('heading', { name: 'Rewind' }).hover();
  await expect(now.getByText(/ kB of 5 MB/)).toBeVisible();
  await now.getByRole('button', { name: 'Cancel' }).click();
  await expect(now.getByText(/ kB of 5 MB/)).toHaveCount(0);
  await expect(view.getByRole('alert')).toHaveCount(0);
  expect((await moments(workbench)).filter(({ cause }) => cause === 'file')).toEqual([]);
});

test('without room for the present, going back is possible but cannot be undone', async ({ workbench }) => {
  const { page } = workbench;
  const view = await workbench.open('timeline');
  await page.evaluate(() => cauldron.state.save({ name: 'Full' }));
  await page.evaluate(() => docker.containers.remove('stack-web-1', { force: true }));
  await expect(view.getByText('web removed')).toBeVisible();
  await page.evaluate(() => cauldron.state.configure({ automatic: false, limit: 1 }));
  await view.getByRole('listitem').filter({ hasText: 'Full' }).first().click();
  await view.getByRole('button', { name: 'Go Back' }).click();
  await expect(view.getByText('There is no space left')).toBeVisible();
  // It was a question about that moment, and not about another one.
  await view.getByText('stack started', { exact: true }).click();
  await expect(view.getByText('There is no space left')).toHaveCount(0);
  await view.getByRole('listitem').filter({ hasText: 'Full' }).first().click();
  await view.getByRole('button', { name: 'Go Back' }).click();
  await expect(view.getByText('There is no space left')).toBeVisible();
  expect(await containers(workbench)).toEqual(['stack-client-1', 'stack-db-1']);
  await view.getByRole('button', { name: 'Go Back Anyway' }).click();
  await expect(view.getByRole('status').filter({ hasText: 'Back at “Full”' })).toBeVisible();
  await expect(view.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  expect(await containers(workbench)).toEqual(['stack-client-1', 'stack-db-1', 'stack-web-1']);
});

test('in the side bar, what there was comes from below', async ({ workbench }) => {
  const view = await workbench.open('timeline', {}, { story: true, size: { width: 280, height: 700 } });
  const look = view.getByRole('region', { name: 'What there was' });
  await view.getByText('Checkpoint').hover();
  await expect(look).toHaveCount(0);
  await view.getByText('Checkpoint').click();
  await expect(look.getByRole('button', { name: 'Go Back' })).toBeVisible();
  // It is still in sight above.
  await expect(view.getByText('Checkpoint').first()).toBeInViewport();
  await look.getByRole('button', { name: 'Close' }).click();
  await expect(look).toHaveCount(0);

  await view.getByRole('button', { name: 'Saving' }).click();
  await view.getByRole('checkbox', { name: 'Save automatically' }).click();
  await expect(view.getByText('Every second')).toHaveCount(0);
});

test('next to the terminal, everything fits into a few lines', async ({ workbench }) => {
  const view = await workbench.open('timeline', {}, { story: true, size: { width: 1080, height: 236 } });
  await expect(view.getByRole('region', { name: 'Now' }).getByRole('button', { name: 'Save Moment' })).toBeInViewport();
  await view.getByText('client exited with 3').click();
  const look = view.getByRole('region', { name: 'What there was' });
  await expect(look.getByRole('button', { name: 'Go Back' })).toBeInViewport();
  await expect(look.getByRole('table')).toBeInViewport();
  await expect(view.getByText('client exited with 3').first()).toBeInViewport();
});
