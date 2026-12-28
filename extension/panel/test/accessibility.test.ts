// The panel without a mouse, and for screen readers.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import type { AxeResults } from 'axe-core';
import { cleanUp, docker, eventually, inspectDirectly, prefix, runDirectly, TEST_IMAGE } from '@cauldron/test-support';
import { alertWith, click, connect, COUNT, find, logs, panel, relay, row, rowGone, rowWith, setUp, tearDown, type } from './setup.ts';

const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

before(setUp);
after(tearDown);

/** Runs every rule of axe, including contrast, in the light and in the dark theme. */
async function check(what: string): Promise<void> {
  await panel.evaluate(axe);
  for (const scheme of ['light', 'dark']) {
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    const { violations, passes }: AxeResults = await panel.evaluate(() => (window as any).axe.run());
    assert.deepEqual(violations.map(({ id, nodes }) => `${id}: ${nodes.map(({ html, any }) => `${html} ${any[0]?.message ?? ''}`).join('; ')}`), [], `${what}, ${scheme}`);
    assert.ok(passes.some(({ id }) => id === 'color-contrast'), 'the check for contrast really ran');
  }
}

/** The role and name of what has the focus, as a screen reader would say it. */
async function focusTarget(): Promise<{ id: number; name: string }> {
  const cdp = await panel.createCDPSession();
  try {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.activeElement' });
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { objectId: result.objectId!, fetchRelatives: false });
    const node = nodes[0]!;
    assert.ok(node.backendDOMNodeId !== undefined, 'the focused element has a DOM node');
    return { id: node.backendDOMNodeId, name: `${node.role?.value} ${node.name?.value}` };
  } finally {
    await cdp.detach();
  }
}

const focused = async () => (await focusTarget()).name;

/** Rows can share names. Stop on a repeated element, even when the list is long. Returns how many Tabs it took. */
async function tabTo(wanted: string): Promise<number> {
  const seen = new Map<number, string>();
  let presses = 0;
  // Bound the search even if every key replaces the focused element.
  const limit = await panel.evaluate(() => document.querySelectorAll('*').length);
  while (seen.size < limit) {
    await panel.keyboard.press('Tab');
    presses++;
    const { id, name } = await focusTarget();
    if (name === wanted) return presses;
    if (seen.has(id)) break;
    seen.set(id, name);
  }
  assert.fail(`Tab does not lead to "${wanted}", only to ${[...seen.values()].join(', ')}`);
}

const said = () => panel.$eval('[role=status].hidden', (status) => status.textContent);

/** Stopped containers show "stopped" on Cauldron (which records EndedBy) and "exited (0)" on Docker. */
async function stoppedState(id: string): Promise<RegExp> {
  const state = await eventually(`${id} to exit`, async () => {
    const { State } = await docker.containers.inspect(id);
    return State.Status === 'exited' && State;
  });
  assert.equal(state.Running, false);
  assert.equal(state.ExitCode, 0);
  const { OperatingSystem } = await docker.info();
  const isCauldron = OperatingSystem === 'Cauldron';
  assert.equal(state.EndedBy, isCauldron ? 'user' : undefined);
  return isCauldron ? /^stopped$/ : /^exited \(0\)$/;
}

test('everything works with the keyboard alone', async () => {
  // The proxy form appears only after the stored address fails.
  await find('textbox', 'Proxy address');
  await tabTo('textbox Proxy address');
  await connect();

  await panel.keyboard.press('Tab');
  assert.equal(await focused(), 'textbox Image');
  await panel.keyboard.type(TEST_IMAGE);
  await tabTo('DisclosureTriangle Options');
  await panel.keyboard.press('Enter');
  await tabTo('textbox Container name');
  await panel.keyboard.type(`${prefix}keyboard`);
  await tabTo('textbox Command');
  await panel.keyboard.type(`sh -c '${COUNT}'`);
  await panel.keyboard.press('Enter');
  await rowWith('keyboard', /^running$/);
  await eventually('the announcement', async () => (await said()) === `${prefix}keyboard has started`);
  assert.equal(await focused(), 'textbox Image');

  await tabTo(`listitem ${prefix}keyboard`);
  await panel.keyboard.press('ArrowRight');
  assert.equal(await focused(), `button Logs of ${prefix}keyboard`);
  await panel.keyboard.press('Enter');
  await eventually('the logs', async () => (await logs()).length > 3);
  assert.equal(await focused(), `log Logs of ${prefix}keyboard`);
  await panel.keyboard.press('Escape');
  assert.equal(await panel.$('[role=log]'), null);
  assert.equal(await focused(), `button Logs of ${prefix}keyboard`, 'back to where it was opened');

  await panel.keyboard.press('ArrowRight');
  assert.equal(await focused(), `button Stop ${prefix}keyboard`);
  await panel.keyboard.press('Enter');
  await rowWith('keyboard', await stoppedState(`${prefix}keyboard`));
  await eventually('the announcement', async () => (await said()) === `${prefix}keyboard has stopped`);
  assert.equal(await focused(), `button Start ${prefix}keyboard`, 'the focus stays on the button');

  await runDirectly('neighbour', COUNT);
  await rowWith('neighbour', /^running$/);
  await panel.keyboard.press('ArrowRight');
  assert.equal(await focused(), `button Remove ${prefix}keyboard`);
  await panel.keyboard.press('Enter');
  await find('dialog', `Remove ${prefix}keyboard`);
  assert.equal(await focused(), 'button Cancel', 'the safe choice comes first');
  await panel.keyboard.press('Escape');
  assert.equal(await focused(), `button Remove ${prefix}keyboard`);
  await panel.keyboard.press('Enter');
  await find('dialog', `Remove ${prefix}keyboard`);
  await panel.keyboard.down('Shift');
  await panel.keyboard.press('Tab');
  await panel.keyboard.up('Shift');
  assert.equal(await focused(), 'button Remove');
  await panel.keyboard.press('Enter');
  await rowGone('keyboard');
  assert.equal(await inspectDirectly(`${prefix}keyboard`), undefined);
  assert.equal(await focused(), `listitem ${prefix}neighbour`, 'the focus moves to another container');

  // The same when a container disappears while its logs have the focus
  await click(`Logs of ${prefix}neighbour`);
  await eventually('the logs', async () => (await focused()) === `log Logs of ${prefix}neighbour`);
  await docker.containers.remove(`${prefix}neighbour`, { force: true });
  await rowGone('neighbour');
  assert.match(await focused(), /^heading containers/i);

  await tabTo('button Open Editor');
});

test('77 containers take the same number of Tab presses as 1', async () => {
  const ready = await panel.waitForSelector('input[aria-label="Image"], form input');
  if (await ready!.evaluate((el) => el.getAttribute('aria-label') !== 'Image')) await connect();
  await cleanUp();

  const createRow = (index: number) =>
    docker.containers.create({
      name: `${prefix}many-${String(index).padStart(2, '0')}`,
      Image: TEST_IMAGE,
      Cmd: ['true'],
      Labels: { 'cauldron.dev': 'true' },
    });

  await createRow(1);
  await rowWith('many-01', /^created$/);
  await (await find('textbox', 'Image')).focus();
  const tabsWithOne = await tabTo('button Open Editor');

  for (let start = 2; start <= 77; start += 10) {
    const batch = Array.from({ length: Math.min(10, 78 - start) }, (_, offset) => createRow(start + offset));
    await Promise.all(batch);
  }
  await eventually('all 77 containers', async () => (await panel.$$eval('li', (items) => items.length)) >= 77);

  await (await find('textbox', 'Image')).focus();
  const tabsWithMany = await tabTo('button Open Editor');
  assert.equal(tabsWithMany, tabsWithOne, `expected the same Tab count for 77 rows as for 1 (${tabsWithOne}), got ${tabsWithMany}`);

  // Arrow keys move between rows, to first and last, and through the buttons of a row.
  const names = await panel.$$eval('li h3', (headings) => headings.map((heading) => heading.textContent!));
  const [first, second, last] = [names[0]!, names[1]!, names.at(-1)!];
  await panel.keyboard.down('Shift');
  await panel.keyboard.press('Tab');
  await panel.keyboard.up('Shift');
  assert.equal(await focused(), `listitem ${prefix}many-01`);
  await panel.keyboard.press('Home');
  assert.equal(await focused(), `listitem ${first}`);
  await panel.keyboard.press('ArrowDown');
  assert.equal(await focused(), `listitem ${second}`);
  await panel.keyboard.press('ArrowUp');
  assert.equal(await focused(), `listitem ${first}`);
  await panel.keyboard.press('End');
  assert.equal(await focused(), `listitem ${last}`);
  await panel.keyboard.press('Home');
  assert.equal(await focused(), `listitem ${first}`);
  await panel.keyboard.press('ArrowRight');
  assert.equal(await focused(), `button Logs of ${first}`);
  await panel.keyboard.press('ArrowRight');
  assert.equal(await focused(), `button Start ${first}`);
  await panel.keyboard.press('ArrowRight');
  assert.equal(await focused(), `button Remove ${first}`);
  await panel.keyboard.press('ArrowLeft');
  assert.equal(await focused(), `button Start ${first}`);
  await panel.keyboard.press('ArrowLeft');
  assert.equal(await focused(), `button Logs of ${first}`);
  await panel.keyboard.press('ArrowLeft');
  assert.equal(await focused(), `listitem ${first}`);
  await panel.keyboard.press('Tab');
  assert.equal(await focused(), 'button Open Editor');

  await cleanUp();
  await rowGone('many-01');
});

test('axe finds no problems, in both themes', async () => {
  await runDirectly('talking', COUNT);
  await runDirectly('failed', 'exit 1');
  await rowWith('failed', /^exited \(1\)$/);
  await click(`Logs of ${prefix}talking`);
  await eventually('the logs', async () => (await logs()).length > 3);
  await check('containers and logs');

  await type('Image', 'cauldron-ext-test.invalid/nothing');
  await click('Run');
  await alertWith('Cannot run');
  await panel.click('summary');
  await check('the form with an error');

  await click(`Remove ${prefix}failed`);
  await find('dialog', `Remove ${prefix}failed`);
  await check('the dialog');
  await click('Cancel');

  await relay.stop();
  await alertWith('Docker is not running');
  await check('Docker is not running');
  await relay.start();
  await eventually('the list', () => row('talking'));
});
