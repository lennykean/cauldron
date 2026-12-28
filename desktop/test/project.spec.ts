// From an address to a project that runs, with a stand-in that tells the story of real ones.

import { expect, test } from './workbench.ts';

test('an address becomes a project, and no row moves until everything runs', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  await workbench.enter('acme/shop');
  await expect(workbench.row('shop-dev')).toBeVisible();
  expect(await workbench.done()).toEqual([{ action: 'work', environment: 'shop' }]);
  const layouts = await workbench.view.getByRole('treegrid').evaluate(async (grid) => {
    const seen: string[] = [];
    for (const end = Date.now() + 25_000; Date.now() < end; await new Promise(requestAnimationFrame)) {
      const rows = [...grid.querySelectorAll('[data-row]')];
      const layout = rows.map((row) => Math.round(row.getBoundingClientRect().top)).join(' ');
      if (layout !== seen.at(-1)) seen.push(layout);
      if (seen.length > 1 && rows.every((row) => /(running|healthy) for/.test(row.textContent!))) break;
    }
    return seen;
  });
  // At the end, all second lines go at once.
  expect(layouts).toHaveLength(2);
  await expect(workbench.view.getByRole('button', { name: /^Start log, \d+ s$/ })).toBeVisible();
  await expect(workbench.row('web').getByRole('link', { name: '3000' })).toBeVisible();
});

test('asks for a file that is missing, and goes on by itself', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  await workbench.enter('acme/needs-env');
  await expect(workbench.view.getByRole('group', { name: 'compose.yaml needs .env, which is not there.' })).toBeVisible();
  await workbench.view.getByRole('button', { name: 'Create from .env.example' }).click();
  await expect(workbench.view.getByText('Created .env from .env.example.')).toBeVisible();
  await expect(workbench.view.getByRole('button', { name: /^Start log/ })).toBeVisible({ timeout: 20_000 });
});

test('says why a build has failed, and tries again', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  await workbench.enter('acme/broken');
  const { view } = workbench;
  await expect(workbench.row('api')).toContainText('step 4 of 5 failed', { timeout: 20_000 });
  await expect(view.getByText('No matching distribution found')).toBeVisible();
  const again = view.getByRole('button', { name: 'Try Again' });
  await expect(again).toBeEnabled({ timeout: 20_000 });
  await expect(workbench.row('web')).toContainText('waits for api');
  // Something runs, so this is what the button at the top is for.
  await expect(view.getByRole('button', { name: 'Stop', exact: true }).first()).toBeVisible();
  await view.getByRole('button', { name: 'Open Dockerfile, Line 4' }).click();
  expect((await workbench.done()).at(-1)).toMatchObject({ action: 'files', volume: 'broken', path: '/api/Dockerfile', line: 4 });
  await again.click();
  await expect(view.getByRole('button', { name: /^Start log/ })).toBeVisible({ timeout: 20_000 });
});

test('says that a feature has brought nothing, and builds it again without the cache', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  await workbench.enter('acme/hollow');
  const { view } = workbench;
  const problem = view.getByText('Feature node:1 was not installed.');
  await expect(problem).toBeVisible({ timeout: 20_000 });
  await problem.hover();
  await expect(view.getByText('/usr/local/share/nvm/current/bin is missing')).toBeVisible();
  const again = view.getByRole('button', { name: 'Build Again' });
  await expect(again).toBeEnabled({ timeout: 20_000 });
  await again.click();
  await expect(problem).toBeHidden();
  await expect(workbench.row('hollow-dev')).toContainText('running');
});

test('asks for a login below the field, and leaves nothing behind', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await workbench.enter('acme/secret');
  const token = view.getByLabel('Token', { exact: true });
  await expect(token).toBeFocused();
  await token.fill('wrong');
  await view.getByRole('button', { name: 'Clone', exact: true }).click();
  await expect(view.getByText('does not show acme/secret to ada')).toBeVisible();
  expect(await workbench.done()).toEqual([]);
  await token.fill('letmein');
  await workbench.page.keyboard.press('Enter');
  await expect(workbench.row('secret-dev')).toBeVisible();
  expect(JSON.stringify(await workbench.page.evaluate(() => ({ ...sessionStorage })))).not.toContain('letmein');
});

test('a branch that is missing does not take the repository away', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await workbench.enter('https://github.com/acme/shop/tree/checkout');
  await expect(view.getByText('There is no branch checkout in github.com/acme/shop.')).toBeVisible();
  await view.getByRole('button', { name: 'Clone the Default Branch' }).click();
  await expect(workbench.row('shop-dev')).toBeVisible();
});

test('a template gets a name that fits', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await view.getByRole('button', { name: 'Python and Node.js' }).click();
  await view.getByRole('combobox').fill('Tea/API');
  await expect(view.getByRole('option')).toContainText('Create Environment tea-api');
  await expect(view.getByRole('option')).toContainText('with Python and Node.js');
  await workbench.page.keyboard.press('Enter');
  await expect(workbench.row('tea-api-dev')).toBeVisible();
});

test('a project container list is one Tab stop with arrows inside', async ({ workbench }) => {
  const view = await workbench.open('project', { project: 'stack' });
  const { keyboard } = workbench.page;
  const rows = view.locator('[role="treegrid"] [data-row]');
  await expect(rows).toHaveCount(3);
  await rows.first().focus();
  await keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await keyboard.press('End');
  await expect(rows.last()).toBeFocused();
  await keyboard.press('Home');
  await expect(rows.first()).toBeFocused();
  await keyboard.press('ArrowRight');
  await expect(rows.first().locator(':focus')).toHaveCount(1);
  await keyboard.press('ArrowLeft');
  await expect(rows.first()).toBeFocused();
  // Only the active element in the entire list is a Tab stop.
  expect(await view.locator('[role="treegrid"] [tabindex="0"]').count()).toBe(1);
  expect(await view.locator('[role="treegrid"] [data-row] :is(button, a[href], input):not([tabindex="-1"])').count()).toBe(0);
});

test('keeps the dev environment mark clear of the port and actions in a split project', async ({ workbench }) => {
  const view = await workbench.open('project', { project: 'pocketbook' }, { run: 'none' });
  const { page } = workbench;
  await page.evaluate(async () => {
    const { containers } = window.docker;
    const { Id } = await containers.create({
      name: 'pocketbook-dev',
      Image: 'nginx:alpine',
      Labels: { 'cauldron.environment': 'pocketbook' },
      HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '3000' }] } },
    });
    await containers.start(Id);
  });
  const row = workbench.row('pocketbook-dev');
  const mark = row.getByRole('gridcell').filter({ hasText: 'dev environment' }).locator('> span').first();
  const port = row.getByRole('link', { name: '3000' });
  const stop = row.getByRole('button', { name: 'Stop', exact: true });
  const more = row.getByRole('button', { name: 'More' });
  await expect(port).toBeVisible();
  for (const width of [566, 561, 780, 781, 1100, 560, 421, 420, 360, 220]) {
    await page.setViewportSize({ width, height: 800 });
    await row.hover();
    await expect(mark).toBeVisible();
    const badge = (await mark.boundingBox())!;
    expect(badge.x + badge.width, `mark before port at ${width}`).toBeLessThan((await port.boundingBox())!.x);
    if (width === 566) {
      const name = row.getByRole('gridcell', { name: 'pocketbook-dev', exact: true });
      expect(await name.evaluate((cell) => cell.scrollWidth - cell.clientWidth)).toBe(0);
    }
    await port.click({ trial: true });
    await stop.click({ trial: true });
    await more.focus();
    await expect(more).toBeFocused();
    await port.click({ trial: true });
  }
  await expect(row.getByRole('img', { name: 'dev environment' })).toBeVisible();
  await port.focus();
  await page.keyboard.press('ArrowRight');
  await expect(stop).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  for (const name of ['Terminal', 'Logs', 'Restart']) await expect(view.getByRole('menuitem', { name, exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await port.click();
  expect(await workbench.opened('preview')).toMatchObject({ address: 'http://localhost:3000/' });
});
