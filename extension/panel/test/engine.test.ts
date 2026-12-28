// The extension as people use it: with its own engine, and without Docker.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Page } from 'puppeteer-core';
import { eventually, PATIENCE, prefix } from '@cauldron/test-support';
import { alerts, alertWith, click, closeWithEngine, find, logs, openWithEngine, panel, reopenPanel, rowWith, session, type } from './setup.ts';

/** For one test. Each step in it can wait for `PATIENCE`. */
const LIMIT = 5 * 60_000;

const CLOCK = `${prefix}clock`;

before(() => openWithEngine());
after(closeWithEngine);

test('it runs an image without Docker', { timeout: LIMIT }, async () => {
  await eventually('an empty list', () => panel.$eval('.containers', (list) => (list as HTMLElement).innerText.includes('No containers are running')).catch(() => false));
  await panel.click('summary');
  await type('Container name', CLOCK);
  await type('Command', `sh -c 'while sleep 1; do date +%s; done'`);
  await type('Image', 'alpine:3.20.5');
  await click('Run');
  await rowWith('clock', /^running$/);
  await click(`Logs of ${CLOCK}`);
  await eventually('some lines', async () => (await logs()).length > 2);
});

test('the editor has the same container, and a terminal in it', { timeout: LIMIT }, async () => {
  const editor = await openEditor();
  await editor.evaluate((name) => (globalThis as any).editor.commands.executeCommand('cauldron.openTerminal', name), CLOCK);
  const screen = () => editor.$$eval('.terminal-wrapper.active .xterm-rows > div', (rows) => rows.map((row) => row.textContent!.replaceAll('\u00a0', ' ').trimEnd()).join('\n'));
  await eventually('the prompt', async () => /#$/m.test(await screen()));
  // While the panel opens, the terminal moves once more.
  await eventually('the terminal to have the focus', async () => {
    await editor.click('.terminal-wrapper.active');
    return editor.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  });
  // BusyBox loses what comes right after its first prompt. See `typeInTerminal` in editor/tests/harness.mjs.
  await new Promise((resolve) => setTimeout(resolve, 250));
  await editor.keyboard.type('echo kept > /note; cat /note /etc/alpine-release\r');
  await eventually('the answer', async () => /^kept\n3\.20\.5$/m.test(await screen())).catch(async (error) => {
    throw new Error(`${error.message}\n${await screen()}`);
  });
});

test('containers go on when the panel and the editor are closed', { timeout: LIMIT }, async () => {
  const contexts = () => session.background.evaluate(async () => (await chrome.runtime.getContexts({})).map(({ contextType }) => contextType as string).sort());
  const last = Number((await logs()).at(-1));
  await (await openEditor()).close();
  await panel.close();
  await eventually('both to close', async () => (await contexts()).join() === 'BACKGROUND,OFFSCREEN_DOCUMENT');
  await new Promise((resolve) => setTimeout(resolve, 5000));

  await reopenPanel();
  await rowWith('clock', /^running$/);
  await click(`Logs of ${CLOCK}`);
  await eventually('lines from now', async () => Number((await logs()).at(-1)) >= last + 5);
  const between = (await logs()).map(Number).filter((time) => time > last && time <= last + 5);
  assert.ok(between.length >= 3, `only ${between.length} lines in five seconds`);
});

test('after an engine failure the panel offers recovery from saved files', { timeout: LIMIT }, async () => {
  // Puppeteer cannot run code in workers that have started before it connects to them.
  const worker = session.browser.targets().find((target) => /\/assets\/worker-[^/]+\.js$/.test(target.url()))!;
  const debuggerOf = await worker.createCDPSession();
  // A panic in one of the engine's tasks looks like this.
  const expression = `dispatchEvent(new PromiseRejectionEvent('unhandledrejection', { promise: Promise.resolve(), reason: new WebAssembly.RuntimeError('A test has broken it.') }))`;
  await debuggerOf.send('Runtime.evaluate', { expression });
  await alertWith('Engine stopped unexpectedly.');
  await click('Try Again');
  await alertWith('Resume restarts programs from saved files.');
  await click('Resume');
  await rowWith('clock', /^stopped$/);
  assert.equal(await alerts(), '');
  await click(`Start ${CLOCK}`);
  await rowWith('clock', /^running$/);
});

test('Suspend preserves a Run Image draft in the open panel', { timeout: LIMIT }, async () => {
  if (!(await panel.$('details[open]'))) await panel.click('summary');
  const draft = { Image: 'alpine:3.20.5', 'Container name': `${prefix}draft`, Ports: '8989:80', 'Environment variables': 'COLOR=green', Command: 'sleep 45' };
  for (const [field, value] of Object.entries(draft)) await type(field, value);
  await click('Suspend');
  await panel.waitForSelector('.cauldron-suspended-resume:enabled', { timeout: PATIENCE });
  await click('Resume');
  await find('button', 'Run');
  assert.ok(await panel.$('details[open]'), 'Options stayed open');
  for (const [field, value] of Object.entries(draft)) {
    assert.equal(await (await find('textbox', field)).evaluate((input) => (input as HTMLInputElement).value), value, field);
  }
});

/** The editor's tab. If it is not there yet, the button in the panel opens it. */
async function openEditor(): Promise<Page> {
  await click('Open Editor');
  const target = await session.browser.waitForTarget((target) => target.url().endsWith('/editor.html'), { timeout: PATIENCE });
  const editor = (await target.asPage())!;
  await eventually(`${CLOCK} in the editor`, async () => (await editor.$$eval('.part.sidebar .monaco-list-row', (rows) => rows.map((row) => row.textContent).join('\n'))).includes(CLOCK));
  return editor;
}
