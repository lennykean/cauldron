// Opening a project with one visible file can hand over the keyboard while the Project tab is loading.
// On macOS with text rendering, run node tests/story/first-project.ts [--page FOLDER] [--out FOLDER].
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { engineOf, finished } from './containers.ts';
import { inFront } from './story.ts';
import { viewOf } from './views.ts';
import { cacheFolder } from '../src/paths.ts';

const { values: options } = parseArgs({ options: {
  page: { type: 'string' },
  out: { type: 'string', default: join(cacheFolder, 'story', 'first-project') },
} });
mkdirSync(options.out, { recursive: true });
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }) });
try {
  // Use the browser's original tab. Activating another tab can hide the loss.
  const opened = editor.page;
  const page = (await opened.browser().pages()).find((one) => one !== opened && one.url() === 'about:blank')!;
  const address = opened.url();
  await opened.close();
  await page.evaluateOnNewDocument(asText);
  await page.goto(address);
  await page.setViewport(null);

  const home = await viewOf(page, 'containers', 'Node.js');
  const { environments, files } = (await engineOf(page)).cauldron;
  const template = (await environments.templates()).find((one) => one.title === 'Node.js')!;
  await finished(environments.create({ name: 'shelf', from: { template: template.id } }));
  const project = (await environments.list()).find((one) => one.name === 'shelf')!;
  const place = { volume: project.volume! };
  const root = project.volumePath || '/';
  await files.write(place, root.replace(/\/$/, '') + '/visible.txt', new TextEncoder().encode('fixture row\n'));
  assert.deepEqual((await files.list(place, root)).map((file) => file.name), ['visible.txt']);

  const row = await home.waitForSelector('[data-row="shelf"] [role="gridcell"]:nth-child(2)', { visible: true });
  assert.ok(row);
  const start = Date.now();
  let navigation: number | undefined;
  page.on('framenavigated', (frame) => {
    if (frame.url().startsWith('http') && new URL(frame.url()).searchParams.get('extensionId')?.toLowerCase() === 'cauldron.container-tools') navigation = Date.now() - start;
  });
  await row.click();
  await until('the project', () => new URL(page.url()).searchParams.get('project') === 'shelf', 60_000);
  const { view, terminal } = await inFront(page);
  const handoff = await view.evaluate(() => ({ at: Date.now(), ready: !!document.querySelector('iframe.webview.ready'), mounted: document.querySelectorAll('iframe.webview').length }));
  const line = async () => (await terminal()).split('\n').at(-1);
  await until('the prompt', async () => /[#$]$/.test((await line()) ?? ''), 60_000);
  const prompt = Date.now() - start;
  const before = await line();
  const command = 'node -p 7432';
  await Promise.all([page.evaluate(countKeys), view.evaluate(countKeys)]);
  await view.click('.terminal-wrapper.active .xterm-screen');
  await page.keyboard.type(command, { delay: 25 });
  const outer = await page.evaluate(keys);
  const inner = await view.evaluate(keys);
  writeFileSync(join(options.out, 'typed.log'), JSON.stringify({ outer, inner, before, actual: await line(), handoff, prompt, navigation }) + '\n');
  await viewOf(page, 'project', 'shelf-dev');
  if (inner.terminal === command.length) await until('the full command', async () => (await line()) === before + ' ' + command, 2300);
  const actual = await line();
  const report = { handoff: { ...handoff, at: handoff.at - start }, navigation, prompt, outer, inner, before, actual, version: await page.browser().version() };
  writeFileSync(join(options.out, 'received.log'), JSON.stringify(report) + '\n');
  console.log(report);
  await page.screenshot({ path: join(options.out, 'typed.png') });
  assert.equal(inner.terminal, command.length);
  assert.equal(outer.total, 0);
  assert.equal(inner.total, command.length);
  assert.equal(actual, before + ' ' + command);
  assert.ok(await view.evaluate(() => document.hasFocus() && document.activeElement?.matches('.xterm-helper-textarea')));
  assert.equal(await line(), before + ' ' + command);
  await page.keyboard.press('Enter');
  await until('the answer', async () => /^7432$/m.test(await terminal()) && /[#$]$/.test((await line()) ?? ''), 13_000);
  console.log('The first command printed 7432.');
} finally {
  await editor.close();
}

function countKeys(): void {
  const counts = { total: 0, terminal: 0 };
  Object.assign(globalThis, { projectKeys: counts });
  addEventListener('keydown', (event) => {
    if (!event.isTrusted) return;
    counts.total++;
    if (event.target instanceof Element && event.target.matches('.xterm-helper-textarea')) counts.terminal++;
  }, { capture: true, passive: true });
}

function keys(): { total: number; terminal: number } {
  return (globalThis as typeof globalThis & { projectKeys: { total: number; terminal: number } }).projectKeys;
}

// Use text rendering in the original tab, as in first-letters.ts.
function asText(): void {
  if (location.pathname.includes('/webview/')) return;
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...options: unknown[]) {
    return kind.startsWith('webgl') ? null : Reflect.apply(getContext, this, [kind, ...options]);
  } as typeof getContext;
}
