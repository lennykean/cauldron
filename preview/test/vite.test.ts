// A real Vite with hot reload, in a preview. Its client opens a WebSocket to the address of the page.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from 'vite';
import { show, startRig, waitForFrame } from './rig.ts';

test('Vite updates a page without loading it again', { timeout: 60_000 }, async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'cauldron-vite-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(path.join(folder, name), text);
  mkdirSync(path.join(folder, 'src'));
  write('index.html', '<!doctype html><html><head><title>Vite</title></head><body><p id="text"></p><script type="module" src="/src/main.js"></script></body></html>');
  write('src/main.js', `import { text } from './text.js';
    import './style.css';
    const show = (text) => (document.querySelector('#text').textContent = text);
    show(text);
    window.loads = (window.loads ?? 0) + 1;
    import.meta.hot.accept('./text.js', (module) => show(module.text));`);
  write('src/text.js', "export const text = 'first';");
  write('src/style.css', '#text { color: rgb(1, 1, 1) }');

  const vite = await createServer({ root: folder, configFile: false, logLevel: 'warn', server: { port: 0, host: '127.0.0.1' } });
  t.after(() => vite.close());
  await vite.listen();
  const { port } = vite.httpServer!.address() as AddressInfo;
  const rig = await startRig();
  t.after(() => rig.close());
  const home = await rig.openHome({ 5173: port });

  const frame = await show(home, 'http://localhost:5173/');
  const waitForText = (text: string) => frame.waitForFunction((text) => document.querySelector('#text')?.textContent === text, { timeout: 15_000 }, text);
  await waitForText('first');
  await frame.evaluate(() => Object.assign(window, { mark: 'still the same page' }));

  const start = performance.now();
  write('src/text.js', "export const text = 'second';");
  await waitForText('second');
  t.diagnostic(`a new text was there after ${Math.round(performance.now() - start)} ms`);
  write('src/style.css', '#text { color: rgb(2, 2, 2) }');
  await frame.waitForFunction(() => getComputedStyle(document.querySelector('#text')!).color === 'rgb(2, 2, 2)', { timeout: 15_000 });
  assert.equal(await frame.evaluate(() => (window as any).mark), 'still the same page');

  // A change that Vite cannot replace loads the page again.
  write('index.html', '<!doctype html><html><head><title>New title</title></head><body><p id="text"></p><script type="module" src="/src/main.js"></script></body></html>');
  await home.waitForFunction(() => window.page.states.at(-1)?.title === 'New title', { timeout: 15_000 });
  const again = await waitForFrame(home, 'http://localhost:5173/');
  assert.equal(await again.evaluate(() => (window as any).mark), undefined);
});
