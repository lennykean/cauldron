/**
 * Runs the client tests in Chrome, against the engine as wasm: `npm run chrome`. This starts a
 * Chrome of its own, without a window and with a temporary profile.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { finish } from '../../../tools/finish.ts';
import puppeteer from 'puppeteer-core';
import { chromePath } from '../../../tools/chrome.ts';
import { prepareProfile } from '../../../tools/profile.ts';
import type { Result } from './node/test.ts';
import { startFileServer } from './server.ts';

const files = ['../client/docker.test.ts', '../entry/cauldron.test.ts', '../entry/logins.test.ts', './pages.test.ts'];

const work = join(import.meta.dirname, '../../.work');
await mkdir(work, { recursive: true });
const profile = await mkdtemp(join(work, 'chrome-'));
const server = await startFileServer();
const chrome = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  pipe: true,
  userDataDir: await prepareProfile(profile),
  args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'],
});
let results: Result[] = [];
try {
  const page = await chrome.newPage();
  page.on('console', (message) => console.log(`  [${message.type()}] ${message.text()}`));
  page.on('response', (response) => response.ok() || console.log(`  [${response.status()}] ${response.url()}`));
  page.on('pageerror', (error) => console.log(`  [error] ${(error as Error).stack}`));
  await page.goto(`${server.address}/core/test/chrome/index.html`);
  await page.waitForFunction('globalThis.runTests');
  console.log(await chrome.version());
  const wanted = process.argv.slice(2);
  const chosen = files.filter((file) => wanted.length === 0 || wanted.some((name) => file.includes(name)));
  results = (await page.evaluate(`runTests(${JSON.stringify(chosen)})`)) as Result[];
} finally {
  await chrome.close();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
for (const { name, milliseconds, skipped, error } of results) {
  console.log(`${error ? '✖' : skipped ? '-' : '✔'} ${name}${skipped ? ' (skipped)' : ` (${milliseconds.toFixed(0)} ms)`}`);
  if (error) console.log(`    ${error.replaceAll('\n', '\n    ')}`);
}
const failed = results.filter(({ error }) => error).length;
const skipped = results.filter((result) => result.skipped).length;
console.log(`\n${results.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped`);
await finish(failed > 0 || results.length === 0 ? 1 : 0);
