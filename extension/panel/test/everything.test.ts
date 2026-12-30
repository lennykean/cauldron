// Everything goes into a file and comes back. In the extension, the engine does not end with the page, and the browser gets
// the file from the extension's own service worker.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { ElementHandle, Page } from 'puppeteer-core';
import { eventually, PATIENCE, prefix } from '@cauldron/test-support';
import { alerts, click, closeWithEngine, logs, openWithEngine, panel, rowWith, session, type } from './setup.ts';

const LIMIT = 8 * 60_000;
const NOTE = `${prefix}note`;
const downloads = mkdtempSync(join(tmpdir(), 'cauldron-everything-'));

before(() => openWithEngine());
after(async () => {
  await closeWithEngine();
  rmSync(downloads, { recursive: true, force: true });
});

test('everything goes into a file and comes back', { timeout: LIMIT }, async () => {
  await eventually('an empty list', () => panel.$eval('.containers', (list) => (list as HTMLElement).innerText.includes('No containers are running')).catch(() => false));
  await panel.click('summary');
  await type('Container name', NOTE);
  // It writes the note only once, and ends if that is gone.
  await type('Command', `sh -c 'if [ -e /started ]; then grep kept /note || exit 1; else touch /started; echo kept > /note; fi; exec sleep 100000'`);
  await type('Image', 'alpine:3.20.5');
  await click('Run');
  await rowWith('note', /^running$/);

  await click('Open Editor');
  const target = await session.browser.waitForTarget((target) => target.url().endsWith('/editor.html'), { timeout: PATIENCE });
  const page = (await target.asPage())!;
  await containerInEditor(page);
  await openBackup(page);

  const browser = await session.browser.target().createCDPSession();
  await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  let downloadState = '';
  browser.on('Browser.downloadProgress', ({ state }) => { downloadState = state; });
  assert.equal(await page.$eval('#images', (input) => (input as HTMLInputElement).checked), false);
  await page.click('#save');
  await answer(page, /^Sent to browser · cauldron-[\d-]+\.tar\.gz$/);
  const name = await eventually('the finished download', () => {
    assert.notEqual(downloadState, 'canceled', 'Chrome cancelled the download');
    const entries = readdirSync(downloads);
    return entries.length === 1 && /^cauldron-[\d-]+\.tar\.gz$/.test(entries[0]!) ? entries[0] : false;
  }).catch((error: Error) => {
    throw new Error(`${error.message} (downloads: ${JSON.stringify(readdirSync(downloads))}, state: ${downloadState || 'unknown'})`);
  });
  assert.deepEqual(readdirSync(downloads), [name]);
  const { size } = statSync(join(downloads, name));
  assert.ok(size > 1e6, `expected archive over 1 MB, got ${size}`);
  console.log(`saved ${name} (${size} bytes)`);

  // Change the disk so that leaving it untouched cannot pass for a restore.
  await page.click('#back');
  await startNote(page);
  await containerInEditor(page);
  await page.evaluate((name) => (globalThis as any).editor.commands.executeCommand('cauldron.openTerminal', name, {
    command: ['/bin/sh', '-c', 'echo changed > /note && cat /note; exec sh'],
  }), NOTE);
  await eventually('the changed note', () => page.$$eval('.terminal-wrapper.active .xterm-rows > div', (rows) => rows.some((row) => row.textContent?.trim() === 'changed')));

  await openBackup(page);
  await ((await page.$('#file')) as ElementHandle<HTMLInputElement>).uploadFile(join(downloads, name));
  await answer(page, /^Backup loaded .*\nCauldron will download \d+ image layers? when it starts\..*\nRestoring replaces Cauldron’s disk and settings, including VS Code settings, and deletes suspend checkpoints\.$/);
  await page.click('#replace');
  await startNote(page);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await rowWith('note', /^running$/);
  await click(`Logs of ${NOTE}`);
  await eventually('the restored note', async () => (await logs()).includes('kept'));
  assert.equal(await alerts(), '');
});

async function containerInEditor(page: Page): Promise<void> {
  await eventually('the running container in the editor', () => page.$$eval('.part.sidebar .monaco-list-row', (rows, name) =>
    rows.some((row) => row.querySelector('.label-name')?.textContent === name && row.querySelector('.label-description')?.textContent?.startsWith('running')), NOTE));
}

async function openBackup(page: Page): Promise<void> {
  void page.evaluate(() => void (globalThis as any).editor.commands.executeCommand('cauldron.saveEverything'));
  await (await page.waitForSelector('::-p-xpath(//*[contains(@class, "monaco-dialog-box")]//a[text()="Stop and Continue"] | //*[contains(@class, "monaco-dialog-box")]//*[@role="button"][text()="Stop and Continue"])', { timeout: PATIENCE }))!.click();
  await eventually('the page', () => page.url().endsWith('/everything.html'));
  await answer(page, /^$/);
}

async function startNote(page: Page): Promise<void> {
  await eventually('the editor', () => page.url().endsWith('/editor.html'));

  // The backup includes the explicit Stop. Start Cauldron before restarting the container.
  await click('Start');
  await rowWith('note', /^stopped$/);
  await click(`Start ${NOTE}`);
  await rowWith('note', /^running$/);
}

async function answer(page: Page, wanted: RegExp): Promise<void> {
  const state = () => page.evaluate(() => {
    const [text, progress, choices, question] = ['state', 'progress', 'choices', 'question'].map((id) => document.getElementById(id)!);
    return { text: text!.textContent!, isReady: progress!.hidden && (!choices!.hidden || !question!.hidden), isBad: text!.hasAttribute('data-bad') };
  });
  await eventually(`the answer ${wanted}`, async () => (await state().catch(() => undefined))?.isReady).catch(async (error) => {
    throw new Error(`${error.message}: ${JSON.stringify(await state())}`);
  });
  const { text, isBad } = await state();
  assert.match(text, wanted);
  assert.ok(!isBad, text);
}
