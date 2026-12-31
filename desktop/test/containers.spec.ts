// The list of projects and containers, with the stand-in for the machine.

import type { CauldronClient, DockerClient, EnvironmentEvent } from '@cauldron/api-client';
import type { Locator } from '@playwright/test';
import { expect, test, type Workbench } from './workbench.ts';

test('a project is one line, with its containers below it', async ({ workbench }) => {
  const view = await workbench.open('containers');
  const stack = workbench.row('stack');
  await expect(stack).toContainText('running for');
  await expect(stack).toHaveAttribute('aria-expanded', 'false');
  await expect(workbench.row('db')).toHaveCount(0);
  await view.getByRole('button', { name: 'Show the containers of stack' }).click();
  await expect(workbench.row('db')).toContainText('healthy for');
  await view.getByRole('button', { name: 'Hide the containers of stack' }).click();
  await expect(workbench.row('db')).toHaveCount(0);
});

test('stops and starts a container', async ({ workbench }) => {
  const view = await workbench.open('containers');
  await view.getByRole('button', { name: 'Show the containers of stack' }).click();
  const client = workbench.row('client');
  await client.hover();
  await client.getByRole('button', { name: 'Stop' }).click();
  await expect(client).toContainText('stopped', { timeout: 15_000 });
  await expect(workbench.row('stack')).toContainText('2 of 3 running');
  // What starts it can be seen without pointing to it.
  await workbench.page.mouse.move(0, 0);
  await expect(client.getByRole('button', { name: 'Start' })).toHaveCSS('opacity', '1');
  await expect(client.getByRole('button', { name: 'Logs' })).toHaveCSS('opacity', '0');
  await client.getByRole('button', { name: 'Start' }).click();
  await expect(client).toContainText('running for');
});

test('says that a container is stopping, whoever stops it', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  // Its program does not hear the signal, so Docker waits, and ends it after three seconds.
  await workbench.page.evaluate(async () => {
    const { containers } = (window as unknown as { docker: DockerClient }).docker;
    await containers.start((await containers.create({ Image: 'nginx:alpine', name: 'slow', Entrypoint: ['sleep', '1000'], Cmd: [], StopTimeout: 3 })).Id);
    void containers.stop('slow');
  });
  const slow = workbench.row('slow');
  await expect(slow).toContainText('stopping');
  await expect(slow.getByRole('button', { name: 'Stopping' })).toBeDisabled();
  await slow.click({ button: 'right' });
  await expect(view.getByRole('menuitem', { name: 'Kill' })).toBeVisible();
  await view.getByRole('menuitem', { name: 'Kill' }).click();
  await expect(slow).toContainText('stopped');
  await expect(slow.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
});

test('stops a whole project', async ({ workbench }) => {
  await workbench.open('containers');
  const stack = workbench.row('stack');
  await stack.hover();
  await stack.getByRole('button', { name: 'Stop stack' }).click();
  await expect(stack.getByRole('button', { name: 'Start stack' })).toBeEnabled({ timeout: 20_000 });
  await expect(stack.getByRole('button', { name: 'Stop stack' })).toHaveCount(0);
});

test('leaves the last word to the editor when something is removed', async ({ workbench }) => {
  const view = await workbench.open('containers');
  await view.getByRole('button', { name: 'Show the containers of stack' }).click();
  await workbench.row('client').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  expect((await workbench.done()).at(-1)).toMatchObject({ action: 'remove', kind: 'container' });
  await expect(workbench.row('client')).toBeVisible();
});

test('goes from a port to the preview', async ({ workbench }) => {
  await workbench.open('containers');
  await workbench.row('stack').getByRole('link', { name: '8081' }).click();
  expect(await workbench.opened('preview')).toMatchObject({ address: expect.stringContaining('8081') });
});

test('keeps the name, port, state and actions in a split editor', async ({ workbench }) => {
  const view = await workbench.open('containers');
  const stack = workbench.row('stack');
  const list = view.getByRole('treegrid');
  const cells = [
    list.getByRole('columnheader', { name: 'Name' }),
    list.getByRole('columnheader', { name: 'Ports' }),
    stack.getByRole('gridcell', { name: 'stack', exact: true }),
    stack.getByRole('gridcell', { name: /running for/ }),
  ];
  await expect(stack).toContainText('running for');
  for (const width of [360, 359, 240, 220]) {
    await workbench.page.setViewportSize({ width, height: 800 });
    expect(await list.evaluate((list) => list.scrollWidth - list.clientWidth), `list at ${width}`).toBe(0);
    for (const cell of cells) {
      await expect(cell).toBeVisible();
      expect(await cell.evaluate((cell) => cell.scrollWidth - cell.clientWidth), `text at ${width}`).toBe(0);
    }
  }
  await stack.getByRole('link', { name: '8081' }).click({ trial: true });
  await stack.getByRole('button', { name: 'Stop stack' }).click({ trial: true });
  const more = stack.getByRole('button', { name: 'More' });
  await more.focus();
  await expect(more).toBeFocused();
  await stack.getByRole('button', { name: 'Logs of stack' }).click({ trial: true });
  const top = (await stack.boundingBox())!.y;
  await stack.getByRole('checkbox', { name: 'Select stack' }).check();
  const selected = view.getByRole('toolbar', { name: 'Selected' });
  for (const name of ['Start', 'Restart', 'Remove…']) await expect(selected.getByRole('button', { name, exact: true })).toBeVisible();
  await selected.getByRole('button', { name: 'Stop' }).click({ trial: true });
  expect((await stack.boundingBox())!.y).toBe(top);
  await selected.getByRole('button', { name: 'Select nothing' }).click();
  await expect(selected).toHaveCount(0);
});

test('keeps all selection actions reachable across editor splits', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await workbench.page.evaluate(async () => {
    const { containers } = window.docker;
    await containers.start((await containers.create({ name: 'active', Image: 'nginx:alpine' })).Id);
    await containers.create({ name: 'idle', Image: 'nginx:alpine' });
  });
  await expect(workbench.row('active')).toContainText('running for');
  const heading = (await view.getByRole('treegrid').getByRole('row').first().boundingBox())!;
  await view.getByRole('checkbox', { name: 'Select idle' }).check();
  const bar = view.getByRole('toolbar', { name: 'Selected' });
  await bar.getByRole('checkbox', { name: 'Select all' }).check();
  await expect(bar).toContainText('2 selected');
  for (const width of [220, 359, 360, 361, 480, 560, 561, 780, 781]) {
    await workbench.page.setViewportSize({ width, height: 800 });
    expect((await bar.boundingBox())!.height, `toolbar at ${width}`).toBe(heading.height);
    const covered = await bar.locator('button').evaluateAll((buttons) =>
      buttons.filter((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return !button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }).map((button) => button.textContent || button.getAttribute('aria-label')),
    );
    expect(covered, `covered actions at ${width}`).toEqual([]);
    for (const name of ['Stop', 'Start', 'Restart', 'Remove…']) {
      const action = bar.getByRole('button', { name, exact: true });
      await action.focus();
      await expect(action, `${name} at ${width}`).toBeFocused();
    }
  }
});

test('tabs from the field through CPU, memory and space to Run', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { size: { width: 360, height: 800 } });
  const header = view.locator('header');
  const { keyboard } = workbench.page;
  const cpu = header.getByRole('button', { name: /^CPU / });
  const memory = header.getByRole('button', { name: /^Memory / });
  const space = header.getByRole('button', { name: /\d+(?:\.\d+)? (?:B|kB|MB|GB|TB) space$/ });
  await expect(space).toBeVisible();
  await expect(space).toHaveAccessibleDescription('Open Space');
  await header.getByRole('combobox').focus();
  for (const button of [cpu, memory, space]) {
    await expect(button.getByRole('status')).toHaveCount(0);
    await keyboard.press('Tab');
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS('outline-style', 'solid');
  }
  await keyboard.press('Tab');
  await expect(header.getByRole('button', { name: 'Run…', exact: true })).toBeFocused();
  await keyboard.press('Shift+Tab');
  await expect(space).toBeFocused();
  await keyboard.press('Enter');
  expect(await workbench.opened('space')).toEqual({});
});

test('no row moves when the numbers of the machine arrive', async ({ workbench }) => {
  const { page } = workbench;
  const view = await workbench.open('containers');
  const row = workbench.row('stack');
  const header = view.locator('header');
  const numbers = header.getByRole('button', { name: /^CPU <?\d+\.\d cores?$/ });
  const memory = header.getByRole('button', { name: /^Memory \d+(?:\.\d+)? (?:B|kB|MB|GB|TB)$/ });
  const actions = header.getByRole('button', { name: /^(Create Environment|Run…)$/ });
  await expect(actions).toHaveText(['Create Environment', 'Run…']);
  await expect(actions.first()).toBeVisible();
  await expect(numbers).toBeVisible();
  await expect(numbers).toHaveAccessibleDescription('Sort by CPU');
  await expect(memory).toHaveAccessibleDescription('Sort by memory');
  await expect(memory).not.toHaveAttribute('data-tight');
  /** As long as nobody knows them, there is nothing at their place. */
  await view.locator('head').evaluate((head) => head.append(Object.assign(document.createElement('style'), { textContent: '.before-numbers header button:has(> span:not([aria-hidden])) { display: none }' })));
  const topOfRow = async (isBefore: boolean) => {
    await view.locator('html').evaluate((html, isBefore) => html.classList.toggle('before-numbers', isBefore), isBefore);
    await expect(numbers).toBeVisible({ visible: !isBefore });
    return (await row.boundingBox())!.y;
  };
  const checkHeader = async (width: number) => {
    await page.setViewportSize({ width, height: 800 });
    expect(await topOfRow(true), `at a width of ${width}`).toBe(await topOfRow(false));
    const overflow = await header.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow, `numbers and actions at a width of ${width}`).toBe(0);
  };
  for (const width of [220, 240, 360, 480, 620, 760, 900, 1050, 1100, 1200, 1400]) await checkHeader(width);
  await header.getByRole('button', { name: /space$/ }).evaluate((button) => {
    button.querySelector('span')!.after(' of 512 GB');
    button.append(', private window');
  });
  for (const width of [220, 240]) await checkHeader(width);
});

test.describe('in a list that is longer than the page', () => {
  const names = Array.from({ length: 12 }, (_, i) => `worker-${i + 10}`);
  const run = (workbench: Workbench, names: string[]) =>
    workbench.page.evaluate(async (names) => {
      const { containers } = (window as unknown as { docker: DockerClient }).docker;
      for (const name of names) await containers.start((await containers.create({ Image: 'nginx:alpine', name })).Id);
    }, names);
  const openLong = async (workbench: Workbench) => {
    const view = await workbench.open('containers', {}, { size: { width: 1200, height: 420 } });
    await run(workbench, names);
    await expect(workbench.row('worker-10')).toContainText('running for', { timeout: 20_000 });
    const page = view.locator('[class*=page]').first();
    await page.evaluate((page) => (page.scrollTop = 200));
    return { view, page, topOf: () => page.evaluate((page) => page.scrollTop) };
  };
  const middleOf = async (target: Locator) => {
    const { x, y, width, height } = (await target.boundingBox())!;
    return [x + width / 2, y + height / 2] as const;
  };

  test('a click reaches what it is on, wherever the keyboard was before', async ({ workbench }) => {
    const { page } = workbench;
    const { topOf } = await openLong(workbench);
    // The person has typed into a terminal, which is outside of this view.
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      const terminal = document.body.appendChild(document.createElement('textarea'));
      terminal.focus();
    });
    const row = workbench.row('worker-14');
    await page.mouse.move(...(await middleOf(row.getByRole('button', { name: 'Stop' }))));
    const top = await topOf();
    expect(top).toBeGreaterThan(100);
    await page.mouse.down();
    expect(await topOf()).toBe(top);
    await page.mouse.up();
    await expect(row).toContainText('stopped', { timeout: 15_000 });
    expect(await topOf()).toBe(top);
    // Whoever types sees what they type.
    await page.keyboard.type('w');
    await expect(workbench.view.getByRole('combobox')).toBeInViewport({ ratio: 1 });
    await expect(workbench.view.getByRole('combobox')).toHaveValue('w');
  });

  test('a row stays under the mouse while others come', async ({ workbench }) => {
    const { page } = workbench;
    const { page: scrolled } = await openLong(workbench);
    // The browser itself takes care of it in a list that is scrolled, but not at the top.
    await scrolled.evaluate((page) => (page.scrollTop = 0));
    const stop = workbench.row('worker-20').getByRole('button', { name: 'Stop' });
    const [x, y] = await middleOf(stop);
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y);
    await run(workbench, ['new-1']);
    await expect(workbench.row('new-1')).toHaveCount(1);
    expect(await middleOf(stop)).toEqual([x, y]);
  });

  test('a second click does nothing to the row that has taken the place of a removed one', async ({ workbench }) => {
    const { page } = workbench;
    await openLong(workbench);
    const [x, y] = await middleOf(workbench.row('worker-14').getByRole('button', { name: 'Stop' }));
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y);
    await page.evaluate(() => (window as unknown as { docker: DockerClient }).docker.containers.remove('worker-14', { force: true }));
    // At once, as a hand that is already on its way. An `expect` looks too seldom for that.
    await workbench.row('worker-14').waitFor({ state: 'detached' });
    await page.mouse.click(x, y);
    await page.waitForTimeout(1500);
    await expect(workbench.view.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
    // Whoever looks again and presses means it.
    await page.mouse.click(x, y);
    await expect(workbench.view.getByRole('button', { name: 'Start', exact: true })).toHaveCount(1, { timeout: 15_000 });
  });

  test('after the order changes, a press right away does nothing', async ({ workbench }) => {
    const { page } = workbench;
    const { view, page: scrolled } = await openLong(workbench);
    // At the top of the list, neither scroll anchoring nor ResizeObserver sees a same-height reorder.
    await scrolled.evaluate((el) => (el.scrollTop = 0));
    const [x, y] = await middleOf(workbench.row('worker-20').getByRole('button', { name: 'Stop' }));
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y);
    // Let the pointer rest past IN_USE (2 s) so a sort change replaces the row under it instead of scrolling.
    await page.waitForTimeout(2100);
    await view.getByRole('button', { name: 'Name' }).dispatchEvent('click');
    await expect.poll(async () => (await middleOf(workbench.row('worker-20').getByRole('button', { name: 'Stop' })))[1]).not.toBe(y);
    await page.mouse.click(x, y);
    await page.waitForTimeout(800);
    await expect(workbench.view.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  });

  test('after the order changes, a first press a second later counts', async ({ workbench }) => {
    const { page } = workbench;
    const { view, page: scrolled } = await openLong(workbench);
    await scrolled.evaluate((el) => (el.scrollTop = 0));
    const [x, y] = await middleOf(workbench.row('worker-20').getByRole('button', { name: 'Stop' }));
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y);
    await page.waitForTimeout(2100);
    await view.getByRole('button', { name: 'Name' }).dispatchEvent('click');
    await expect.poll(async () => (await middleOf(workbench.row('worker-20').getByRole('button', { name: 'Stop' })))[1]).not.toBe(y);
    await page.waitForTimeout(1000);
    await page.mouse.click(x, y);
    await expect(workbench.view.getByRole('button', { name: 'Start', exact: true })).toHaveCount(1, { timeout: 15_000 });
  });

  test('the wheel scrolls it, and a click right after that counts', async ({ workbench }) => {
    const { page } = workbench;
    const { topOf } = await openLong(workbench);
    const top = await topOf();
    const [x, y] = await middleOf(workbench.row('worker-14').getByRole('button', { name: 'Stop' }));
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -62);
    await expect.poll(topOf).toBe(top - 62);
    await page.mouse.click(x, y);
    await expect(workbench.view.getByRole('button', { name: 'Start', exact: true })).toHaveCount(1, { timeout: 15_000 });
  });

  test('no row shows above the heads', async ({ workbench }) => {
    const { view, page } = await openLong(workbench);
    const above = (await view.getByRole('columnheader', { name: 'Name' }).boundingBox())!;
    expect(above.y).toBeLessThan((await page.boundingBox())!.y + 10);
  });
});

test('leads to the live network', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'http' });
  await view.getByRole('button', { name: 'Live Network' }).click();
  expect(await workbench.opened('map')).toEqual({});
});

test('removes a project that only Compose knows, and asks first', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'http' });
  const remove = async () => {
    await workbench.row('http').click({ button: 'right' });
    await view.getByRole('menuitem', { name: 'Remove…' }).click();
  };
  await remove();
  const question = view.getByRole('alertdialog', { name: 'Remove “http”?' });
  // Its data stays, as long as nobody says something else.
  await expect(question.getByRole('checkbox', { name: /^Permanently delete/ })).not.toBeChecked();
  await question.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(workbench.row('http')).toBeVisible();
  await remove();
  await question.getByRole('button', { name: 'Remove' }).click();
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible({ timeout: 20_000 });
});

test('asks again when files change while the removal question is open', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', realProjects: true });
  await workbench.page.evaluate(async () => {
    const { cauldron } = window as unknown as { cauldron: CauldronClient };
    const waitEnd = async (events: AsyncIterable<EnvironmentEvent>) => {
      for await (const event of events) if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
    };
    const compose = 'services:\n  web:\n    image: nginx:alpine\n    stop_signal: KILL\n';
    await waitEnd(await cauldron.environments.create({ name: 'draft', from: { folder: 'draft' }, runsOnly: true }));
    await cauldron.files.write({ volume: 'draft' }, '/compose.yaml', new TextEncoder().encode(compose));
    await waitEnd(await cauldron.environments.open('draft'));
    await new Promise((r) => setTimeout(r, 1100));
    await cauldron.files.write({ volume: 'draft' }, '/first.txt', new TextEncoder().encode('one\n'));
  });
  await expect(workbench.row('draft')).toContainText('running for', { timeout: 20_000 });
  await workbench.row('draft').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  const question = view.getByRole('alertdialog', { name: 'Remove “draft”?' });
  await expect(question).toContainText('compose.yaml and first.txt, changed here');
  // A second file arrives while the question is open.
  await workbench.page.evaluate(async () => {
    const { cauldron } = window as unknown as { cauldron: CauldronClient };
    await cauldron.files.write({ volume: 'draft' }, '/second.txt', new TextEncoder().encode('two\n'));
  });
  await question.getByRole('button', { name: 'Remove' }).click();
  await expect(question).toContainText('Files changed before removal.', { timeout: 20_000 });
  await expect(question).toContainText('compose.yaml, first.txt and second.txt, changed here');
  await expect(workbench.row('draft')).toContainText('running for');
  if (process.env.REMOVAL_SHOT) await workbench.page.screenshot({ path: process.env.REMOVAL_SHOT });
  await question.getByRole('button', { name: 'Remove' }).click();
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible({ timeout: 20_000 });
});

test('asks with Cancel focused when a folder copy has files with old dates, and removes once restored', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', realProjects: true });
  await workbench.page.evaluate(async () => {
    const { cauldron, docker } = window as unknown as { cauldron: CauldronClient; docker: DockerClient };
    const waitEnd = async (events: AsyncIterable<EnvironmentEvent>) => {
      for await (const event of events) if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
    };
    const hex = async (data: BufferSource) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const encode = (text: string) => new TextEncoder().encode(text);
    const compose = 'services:\n  web:\n    image: nginx:alpine\n    stop_signal: KILL\n';
    await docker.volumes.create({ Name: 'seed' });
    await cauldron.files.write({ volume: 'seed' }, '/compose.yaml', encode(compose));
    await cauldron.files.write({ volume: 'seed' }, '/first', encode('old'));
    await cauldron.files.write({ volume: 'seed' }, '/second', encode('new'));
    // Wait so seed files have timestamps strictly older than the project created time.
    await new Promise((r) => setTimeout(r, 1100));
    const mark = await hex(
      encode(
        JSON.stringify([
          ['compose.yaml', await hex(encode(compose))],
          ['first', await hex(encode('old'))],
          ['second', await hex(encode('new'))],
        ]),
      ),
    );
    await waitEnd(await cauldron.environments.create({ name: 'plain', from: { folder: 'plain', mark }, runsOnly: true }));
    for (const file of ['/compose.yaml', '/first', '/second']) {
      await cauldron.files.copy({ volume: 'seed' }, file, { volume: 'plain' }, file);
    }
    await waitEnd(await cauldron.environments.open('plain'));
    // Add a file with an old timestamp (like cp -p / files/copy).
    await cauldron.files.copy({ volume: 'seed' }, '/second', { volume: 'plain' }, '/added');
  });
  await expect(workbench.row('plain')).toContainText('running for', { timeout: 20_000 });
  await workbench.row('plain').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  const question = view.getByRole('alertdialog', { name: 'Remove “plain”?' });
  await expect(question).toContainText('Permanently deleted: other changed files');
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await workbench.page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);
  await expect(workbench.row('plain')).toBeVisible();

  // Overwrite `first` with same size and old timestamp -> still asks with Cancel focused.
  await workbench.page.evaluate(async () => {
    const { cauldron } = window as unknown as { cauldron: CauldronClient };
    await cauldron.files.remove({ volume: 'plain' }, '/added');
    await cauldron.files.copy({ volume: 'seed' }, '/second', { volume: 'plain' }, '/first', { overwrite: true });
  });
  await workbench.row('plain').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  await expect(question).toContainText('Permanently deleted: other changed files');
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await workbench.page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);

  // Restore original `first` -> goes without a question.
  await workbench.page.evaluate(async () => {
    const { cauldron } = window as unknown as { cauldron: CauldronClient };
    await cauldron.files.copy({ volume: 'seed' }, '/first', { volume: 'plain' }, '/first', { overwrite: true });
  });
  await workbench.row('plain').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible({ timeout: 20_000 });
  await expect(question).toHaveCount(0);
});

test('waits for projects before asking to remove a new project row instead of treating it as a Compose stack', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', realProjects: true });
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible({ timeout: 20_000 });
  await workbench.page.evaluate(async () => {
    const { cauldron, docker, hold } = window as unknown as { cauldron: CauldronClient; docker: DockerClient; hold(match: string): () => void };
    const waitEnd = async (events: AsyncIterable<EnvironmentEvent>) => {
      for await (const event of events) if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
    };
    const hex = async (data: BufferSource) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const encode = (text: string) => new TextEncoder().encode(text);
    const compose = 'services:\n  web:\n    image: nginx:alpine\n    stop_signal: KILL\n    volumes:\n      - diary:/app\nvolumes:\n  diary:\n    external: true\n';
    await docker.volumes.create({ Name: 'diary-seed' });
    await cauldron.files.write({ volume: 'diary-seed' }, '/compose.yaml', encode(compose));
    await new Promise((r) => setTimeout(r, 1100));
    const mark = await hex(encode(JSON.stringify([['compose.yaml', await hex(encode(compose))]])));
    // Hold back every /environments answer to the view so the row appears from Docker before environments knows it.
    (window as unknown as { release: () => void }).release = hold('/environments');
    await waitEnd(await cauldron.environments.create({ name: 'diary', from: { folder: 'diary', mark }, runsOnly: true }));
    await cauldron.files.copy({ volume: 'diary-seed' }, '/compose.yaml', { volume: 'diary' }, '/compose.yaml');
    await waitEnd(await cauldron.environments.open('diary'));
  });
  await expect(workbench.row('diary')).toContainText('running for', { timeout: 20_000 });
  await workbench.row('diary').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  // While /environments is held back, no wrong Compose question ("delete the volume diary") may appear.
  await workbench.page.waitForTimeout(400);
  await expect(view.getByRole('alertdialog')).toHaveCount(0);
  // Release /environments: the clean project is recognized and removed without any question.
  await workbench.page.evaluate(() => (window as unknown as { release: () => void }).release());
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible({ timeout: 20_000 });
  await expect(view.getByRole('alertdialog')).toHaveCount(0);

  // Dirty project: waits for /environments, then asks the project question (not "delete the volume").
  await workbench.page.evaluate(async () => {
    const { cauldron, hold } = window as unknown as { cauldron: CauldronClient; hold(match: string): () => void };
    const waitEnd = async (events: AsyncIterable<EnvironmentEvent>) => {
      for await (const event of events) if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
    };
    const encode = (text: string) => new TextEncoder().encode(text);
    const compose = 'services:\n  web:\n    image: nginx:alpine\n    stop_signal: KILL\n    volumes:\n      - diary2:/app\nvolumes:\n  diary2:\n    external: true\n';
    (window as unknown as { release: () => void }).release = hold('/environments');
    await waitEnd(await cauldron.environments.create({ name: 'diary2', from: { folder: 'diary2' }, runsOnly: true }));
    await cauldron.files.write({ volume: 'diary2' }, '/compose.yaml', encode(compose));
    await waitEnd(await cauldron.environments.open('diary2'));
  });
  await expect(workbench.row('diary2')).toContainText('running for', { timeout: 20_000 });
  await workbench.row('diary2').click({ button: 'right' });
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  await workbench.page.waitForTimeout(400);
  await expect(view.getByRole('alertdialog')).toHaveCount(0);
  await workbench.page.evaluate(() => (window as unknown as { release: () => void }).release());
  const question = view.getByRole('alertdialog', { name: 'Remove “diary2”?' });
  await expect(question).toContainText('compose.yaml, changed here');
  await expect(question).not.toContainText('volume diary2');
  await question.getByRole('button', { name: 'Remove' }).click();
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible({ timeout: 20_000 });
});

test('the keyboard is enough', async ({ workbench }) => {
  const view = await workbench.open('containers');
  const { keyboard } = workbench.page;
  const field = view.getByRole('combobox');
  const [stack, client] = [workbench.row('stack'), workbench.row('client')];
  await expect(field).toBeFocused();
  await expect(stack).toHaveAttribute('aria-selected', 'true');
  await keyboard.press('ArrowRight');
  await keyboard.press('ArrowDown');
  await expect(client).toHaveAttribute('aria-selected', 'true');
  await keyboard.press('Shift+F10');
  await expect(view.getByRole('menuitem', { name: 'Open' })).toBeFocused();
  await keyboard.press('Escape');
  await expect(field).toBeFocused();
  // Whatever has the focus, letters and arrows are for the field.
  const memory = view.getByRole('columnheader', { name: 'Memory' }).getByRole('button');
  await memory.click();
  await keyboard.press('ArrowUp');
  await expect(stack).toHaveAttribute('aria-selected', 'true');
  await keyboard.press('ArrowLeft');
  await expect(stack).toHaveAttribute('aria-expanded', 'false');
  await memory.click();
  await keyboard.type('postgres');
  await expect(field).toHaveValue('postgres');
  await expect(workbench.row('db')).toBeVisible();
  await expect(client).toHaveCount(0);
  await keyboard.press('Escape');
  await expect(field).toHaveValue('');
});

test('marks where somebody works, wherever the container is shown', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'http' });
  await workbench.page.evaluate(async () => {
    const make = async (name: string, Labels: Record<string, string>) => {
      const { Id } = await window.docker.containers.create({ name, Image: 'alpine:3', Cmd: ['sleep', '1000'], Labels });
      await window.docker.containers.start(Id);
    };
    for await (const _ of await window.docker.images.pull('alpine:3'));
    await make('cauldron-terminal', { 'cauldron.terminal': '' });
    await make('shop-dev', { 'cauldron.environment': 'shop' });
  });
  await expect(workbench.row('cauldron-terminal').getByText('terminal', { exact: true })).toBeVisible();
  await view.getByRole('button', { name: 'Show the containers of shop' }).click();
  await expect(view.getByText('dev environment')).toHaveCount(1);
  await view.getByRole('button', { name: 'Live Network' }).click();
  await expect(view.getByRole('button', { name: /shop-dev, dev environment/ })).toBeVisible();
  await view.getByRole('button', { name: /shop-dev, dev environment/ }).click();
  await expect(view.getByRole('heading', { name: 'shop-dev' })).toBeVisible();
  await expect(view.getByText('dev environment')).toBeVisible();
});

test('points to the project menu for removal even when only that project is selected', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', size: { width: 360, height: 800 } });
  await workbench.page.evaluate(async () => {
    const { cauldron } = window as unknown as { cauldron: CauldronClient };
    for await (const event of await cauldron.environments.create({ name: 'tea', from: { template: 'python-node' } })) {
      if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
    }
  });
  const row = workbench.row('tea');
  await row.getByRole('checkbox', { name: 'Select tea', exact: true }).check();
  const remove = view.getByRole('toolbar', { name: 'Selected' }).getByRole('button', { name: 'Remove…', exact: true });
  await expect(remove).toBeDisabled();
  const warning = 'Review file deletion for “tea” in More → Remove…';
  await expect(remove).toHaveAttribute('data-tip', warning);
  await expect(remove).toHaveAccessibleDescription(warning);
  await row.getByRole('button', { name: 'More' }).click();
  await view.getByRole('menuitem', { name: 'Remove…' }).click();
  expect((await workbench.done()).at(-1)).toMatchObject({ action: 'remove', kind: 'environment', id: 'tea' });
});

test('does something with several at once', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  const field = view.getByRole('combobox');
  for (const image of ['redis:alpine', 'nginx:alpine']) {
    await field.fill(image);
    await field.press('Enter');
    await expect(workbench.row(image.split(':')[0]!)).toContainText('running for', { timeout: 20_000 });
  }
  await workbench.row('redis').hover();
  await view.getByRole('checkbox', { name: 'Select redis' }).check();
  const bar = view.getByRole('toolbar', { name: 'Selected' });
  await expect(bar).toContainText('1 selected');
  await expect(bar.getByRole('button', { name: 'Remove…', exact: true })).not.toHaveAttribute('aria-description');
  await bar.getByRole('checkbox', { name: 'Select all' }).check();
  await expect(bar).toContainText('2 selected');
  await expect(bar.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
  await bar.getByRole('button', { name: 'Stop' }).click();
  await expect(bar).toHaveCount(0);
  for (const name of ['redis', 'nginx']) await expect(workbench.row(name)).toContainText('stopped');

  await view.getByRole('checkbox', { name: 'Select nginx' }).check();
  await field.press('Escape');
  await expect(bar).toHaveCount(0);
  for (const name of ['redis', 'nginx']) await view.getByRole('checkbox', { name: `Select ${name}` }).check();
  await bar.getByRole('button', { name: 'Remove…' }).click();
  // Nobody has written anything into them, so nothing is lost, and nobody is asked.
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible();
});

test('says once that the tab has lost its room, and what helps', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { room: 'lost' });
  const line = view.getByRole('note', { name: 'Room for programs' });
  await expect(line).toHaveText('This tab has no room for programs. Open Cauldron in a new one.');
  await expect(line.getByRole('button')).toHaveCount(0);
});

test('says that Cauldron is nearly full before it is, and what takes the room', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', room: 14 });
  const line = view.getByRole('note', { name: 'Room for programs' });
  const count = 5;
  await workbench.page.evaluate(async (count) => {
    const { containers } = (window as unknown as { docker: DockerClient }).docker;
    for (let i = 1; i <= count; i++) await containers.start((await containers.create({ Image: 'nginx:alpine', name: `more-${i}` })).Id);
  }, count);
  await expect(line).toContainText(/room for (more )?programs, most in/);
  // Never what only a programmer of browsers knows.
  await expect(line).not.toContainText(/wasm|memor/i);
  await line.getByRole('button', { name: 'Sort by Programs' }).click();
  await workbench.page.evaluate(async (count) => {
    const { containers } = (window as unknown as { docker: DockerClient }).docker;
    for (let i = 1; i <= count; i++) await containers.remove(`more-${i}`, { force: true });
  }, count);
  await expect(line).toHaveCount(0);
});

test('the list is one Tab stop with 1 or 77 containers, and arrows work inside', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  const { keyboard } = workbench.page;
  const make = (from: number, to: number) =>
    workbench.page.evaluate(
      async ([from, to]) => {
        const { containers } = (window as unknown as { docker: DockerClient }).docker;
        for (let i = from; i <= to; i++) await containers.create({ Image: 'nginx:alpine', name: `row-${String(i).padStart(2, '0')}` });
      },
      [from, to] as const,
    );
  const more = view.locator('header').getByRole('button', { name: 'More' });
  // In the line below the list, which comes with the first container that runs.
  const after = view.getByRole('note').getByRole('button').first();
  const tabsAcross = async (): Promise<number> => {
    await more.focus();
    for (let presses = 1; presses <= 400; presses++) {
      await keyboard.press('Tab');
      if (await after.evaluate((button) => button === document.activeElement)) return presses;
    }
    throw new Error('Tab did not reach the control after the list');
  };

  await make(1, 1);
  await workbench.page.evaluate(() => (window as unknown as { docker: DockerClient }).docker.containers.start('row-01'));
  await expect(after).toBeVisible();
  const withOne = await tabsAcross();
  expect(withOne).toBe(2);

  await make(2, 77);
  await expect(view.locator('[data-row]')).toHaveCount(77);
  const withMany = await tabsAcross();
  expect(withMany).toBe(withOne);

  // Move across rows and into a row's controls with arrows, Home and End, then leave in one Tab.
  const rows = view.locator('[data-row]');
  await more.focus();
  await keyboard.press('Tab');
  await expect(workbench.row('row-01')).toBeFocused();
  await keyboard.press('Home');
  await expect(rows.first()).toBeFocused();
  await keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await keyboard.press('ArrowUp');
  await expect(rows.first()).toBeFocused();
  await keyboard.press('End');
  await expect(rows.last()).toBeFocused();
  await keyboard.press('Home');
  await expect(rows.first()).toBeFocused();
  await keyboard.press('ArrowRight');
  await expect(rows.first().getByRole('checkbox')).toBeFocused();
  await keyboard.press('ArrowRight');
  await expect(rows.first().getByRole('button', { name: /^Show the details/ })).toBeFocused();
  await keyboard.press('ArrowLeft');
  await expect(rows.first().getByRole('checkbox')).toBeFocused();
  await keyboard.press('ArrowLeft');
  await expect(rows.first()).toBeFocused();
  await keyboard.press('ArrowRight');
  await keyboard.press('Tab');
  await expect(after).toBeFocused();
});

test('keeps the keyboard on the row when a button goes away, and on its neighbour when a row is removed', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', unkept: true });
  const { keyboard } = workbench.page;
  await workbench.page.evaluate(async () => {
    const { containers } = (window as unknown as { docker: DockerClient }).docker;
    for (const name of ['alpha', 'bravo', 'charlie']) await containers.create({ Image: 'nginx:alpine', name });
  });
  await expect(view.locator('[data-row]')).toHaveCount(3);

  // Enter on Start (which disables and turns into Stop): focus moves to the row itself instead of body.
  const bravo = workbench.row('bravo');
  const start = bravo.getByRole('button', { name: 'Start', exact: true });
  await start.focus();
  await expect(start).toBeFocused();
  await keyboard.press('Enter');
  await expect(bravo.getByRole('button', { name: 'Stop', exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(bravo).toBeFocused();

  // Removing the focused middle row moves focus to its neighbour rather than body.
  await workbench.page.evaluate(() => (window as unknown as { docker: DockerClient }).docker.containers.remove('bravo', { force: true }));
  await bravo.waitFor({ state: 'detached' });
  // Regardless of sort order after starting, the remaining neighbour row gets focus (not body).
  await expect(view.locator('[data-row]:focus')).toHaveCount(1);

  // Focus the last row and remove it: focus moves to the previous neighbour.
  await keyboard.press('End');
  const lastRow = view.locator('[data-row]').last();
  await expect(lastRow).toBeFocused();
  const lastText = (await lastRow.textContent()) ?? '';
  const lastName = lastText.includes('charlie') ? 'charlie' : 'alpha';
  const otherName = lastName === 'charlie' ? 'alpha' : 'charlie';
  await workbench.page.evaluate(
    (name) => (window as unknown as { docker: DockerClient }).docker.containers.remove(name, { force: true }),
    lastName,
  );
  await expect(view.locator('[data-row]')).toHaveCount(1);
  await expect(workbench.row(otherName)).toBeFocused();

  // When focus is outside the list (on the search field), removing a row does not steal focus.
  const field = view.getByRole('combobox');
  await field.focus();
  await expect(field).toBeFocused();
  await workbench.page.evaluate(
    (name) => (window as unknown as { docker: DockerClient }).docker.containers.remove(name, { force: true }),
    otherName,
  );
  await expect(view.locator('[data-row]')).toHaveCount(0);
  await expect(field).toBeFocused();
});

test('inline Remove question returns focus to the row on Cancel/Escape and to its neighbour on Remove', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'http', unkept: true });
  const { keyboard } = workbench.page;
  await workbench.page.evaluate(async () => {
    const { containers, images } = (window as unknown as { docker: DockerClient }).docker;
    for await (const _ of await images.pull('nginx:alpine'));
    for (const name of ['alpha', 'zulu']) await containers.create({ Image: 'nginx:alpine', name });
  });
  await expect(workbench.row('zulu')).toBeVisible();

  const openRemove = async (name: string) => {
    await workbench.row(name).focus();
    await keyboard.press('Shift+F10');
    await expect(view.getByRole('menuitem').first()).toBeFocused();
    await keyboard.type('remove');
    await expect(view.getByRole('menuitem', { name: 'Remove…' })).toBeFocused();
    await keyboard.press('Enter');
  };

  for (const [i, answer] of (['Cancel', 'Escape', 'Remove'] as const).entries()) {
    if (i > 0) await workbench.page.waitForTimeout(650);
    await openRemove('http');
    const question = view.getByRole('alertdialog');
    await expect(question).toBeVisible();
    if (answer === 'Escape') {
      await keyboard.press('Escape');
    } else {
      await question.getByRole('button', { name: answer }).focus();
      await keyboard.press('Enter');
    }
    await expect(question).toHaveCount(0);
    if (answer === 'Remove') {
      await expect(workbench.row('http')).toHaveCount(0, { timeout: 20_000 });
      await expect(view.locator('[data-row]:focus')).toHaveCount(1);
    } else {
      await expect(workbench.row('http')).toBeFocused();
    }
  }
});

test('removing an off-screen focused row moves focus to its neighbour without scrolling away', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', unkept: true });
  await workbench.page.evaluate(async () => {
    const { containers, images } = (window as unknown as { docker: DockerClient }).docker;
    for await (const _ of await images.pull('nginx:alpine'));
    for (let i = 0; i < 60; i++) await containers.create({ Image: 'nginx:alpine', name: `row-${String(i).padStart(2, '0')}` });
  });
  await expect(view.locator('[data-row]')).toHaveCount(60);
  const names = await view.locator('[data-row]').evaluateAll((all) => all.map((row) => row.querySelector('[role=gridcell][data-cut]')!.textContent!));
  await workbench.row(names[2]!).focus();
  await workbench.page.keyboard.press('ArrowDown');
  await expect(workbench.row(names[3]!)).toBeFocused();

  const last = workbench.row(names[59]!);
  await last.scrollIntoViewIfNeeded();
  const top = async () => Math.round((await last.boundingBox())!.y);
  const before = await top();

  await workbench.page.evaluate((name) => (window as unknown as { docker: DockerClient }).docker.containers.remove(name, { force: true }), names[3]!);
  await expect(view.locator('[data-row]')).toHaveCount(59);
  await expect(workbench.row(names[4]!)).toBeFocused();

  const after = await top();
  expect(Math.abs(after - before)).toBeLessThan(80);

  // Clicking Start with the mouse on the visible last row does not pull keyboard focus away.
  await last.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(last.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled({ timeout: 20_000 });
});
