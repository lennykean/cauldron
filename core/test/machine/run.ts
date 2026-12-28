/**
 * Runs containers with the engine, the real machine and real images:
 *
 *     npm run machine                    in Node
 *     npm run machine -- --chrome        in Chrome, with all scripts bundled as in the product
 *     npm run machine -- 'exit code'     only the cases with this text in their name
 *
 * It needs kernel/build/babayaga.wasm, cpu/dist/emulator.wasm and images/dist/images.wasm. Images come
 * through the mirror in $CAULDRON_MIRROR, or from Docker Hub.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finish } from '../../../tools/finish.ts';
import type { Outcome } from './play.ts';

const chosen = process.argv.slice(2).find((argument) => !argument.startsWith('--'));
const work = join(import.meta.dirname, '../../.work');
mkdirSync(work, { recursive: true });
const folder = mkdtempSync(join(work, 'machine-'));
let outcomes: Outcome[] = [];
try {
  outcomes = process.argv.includes('--chrome') ? await playInChrome() : await (await import('./play.ts')).play({ folder }, chosen);
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
for (const { name, milliseconds, error } of outcomes) {
  console.log(`${error ? '✖' : '✔'} ${name} (${milliseconds.toFixed(0)} ms)`);
  if (error) console.log(`    ${error.replaceAll('\n', '\n    ')}`);
}
await finish(outcomes.length === 0 || outcomes.some(({ error }) => error) ? 1 : 0);

async function playInChrome(): Promise<Outcome[]> {
  const { build } = await import('vite');
  const { buildFiles } = await import('../../../machine/build.ts');
  const { startServer } = await import('../../../server/serve.ts');
  const { startChrome } = await import('../../../machine/chrome/chrome.ts');
  await build({
    configFile: false,
    root: import.meta.dirname,
    base: './',
    logLevel: 'warn',
    worker: { format: 'es' },
    build: { outDir: folder, emptyOutDir: true, target: 'chrome137', assetsInlineLimit: 0, chunkSizeWarningLimit: 2000 },
  });
  for (const [name, bytes] of await buildFiles()) {
    const path = join(folder, 'machine', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const mirror = process.env.CAULDRON_MIRROR;
  const server = await startServer({ folder, port: 0, mirrors: mirror ? { 'docker.io': `http://${mirror}` } : undefined });
  const chrome = await startChrome();
  try {
    console.log(chrome.version);
    const page = await chrome.openPage(`${server.origin}/`, {
      keepsFiles: true,
      onConsole: (type, text) => console.log(`  [${type}] ${text}`),
    });
    return await page.evaluate(`new Promise((done) => { const look = () => globalThis.play ? done(play(${JSON.stringify(chosen ?? '')})) : setTimeout(look, 20); look(); })`);
  } finally {
    await chrome.close();
    await server.close();
  }
}
