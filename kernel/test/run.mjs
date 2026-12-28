// Runs the kernel tests, in Node or in a private headless Chrome.
//   node test/run.mjs [--chrome] [text]
// With a text, only the tests with it in their name. Chrome is what counts in the
// end, but Node starts faster and shows more when something breaks.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { finish } from '../../tools/finish.ts';
import { limitThisScript } from '../../tools/limit.ts';

limitThisScript({ megabytes: 4000, seconds: 900 });

const options = process.argv.slice(2);
const useChrome = options.includes('--chrome');
const only = options.find((option) => !option.startsWith('--')) ?? '';

const generate = fileURLToPath(new URL('../wosix/generate.mjs', import.meta.url));
execFileSync(process.execPath, [generate, '--check'], { stdio: 'inherit' });
console.log('ok  everything generated from wosix.toml is up to date');
await checkEntries();

/**
 * Every call must first check that its thread may still use the kernel. Before
 * that, it must not touch the kernel's memory, because its stack there may belong
 * to another worker by now. A compiler could break this rule without notice, so
 * this looks at the code that the build produced.
 */
async function checkEntries() {
  const text = await readFile(new URL('../build/babayaga.wat', import.meta.url), 'utf8');
  const functions = new Map();
  for (const part of text.split('\n (func ').slice(1)) functions.set(part.match(/^\S+/)[0].replace(')', ''), part);
  // These only read constants or things of the thread itself, see calls.rs.
  const harmless = new Set(['wosix_1.getpid']);
  let checked = 0;
  for (const [, name, id] of text.matchAll(/\(export "((?:wosix|linux)_1\.\w+)" \(func (\S+?)\)\)/g)) {
    if (harmless.has(name)) continue;
    // Where its own stack is never changes, and whether there is enough left of it has to come first.
    const code = functions.get(id).replace(/\(i32\.load \S+ offset=\d+\s+\(local\.get \S+\)\s*\)\s+\(i32\.const 49152\)/, '');
    const first = code.match(/\b(\w+\.(?:atomic|load|store)\S*|memory\.\w+)/)?.[0];
    if (first !== 'i32.atomic.rmw.cmpxchg') throw new Error(`${name} begins with ${first}`);
    checked++;
  }
  if (!checked) throw new Error('No calls found in build/babayaga.wat');
  console.log(`ok  ${checked} calls check their thread before they touch the kernel's memory`);
}

/** Opens Chrome, and returns the tests in it and a function that closes it. */
async function openChrome() {
  const { startChrome } = await import('./chrome.mjs');
  const { startServer } = await import('./server.mjs');
  const KEYS = {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    'Control+c': { key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 2 },
  };
  const server = await startServer();
  const chrome = await startChrome();
  /** Each test has a page of its own, so that it has room for the memories of all its programs. */
  async function inPage(act) {
    const page = await chrome.openPage(`${server.url}/test/page.html`, {
      onConsole: (type, text) => {
        if (type !== 'log') console.log(`  [${type}] ${text}`);
      },
      bindings: {
        async pressKeys(json) {
          for (const item of JSON.parse(json)) {
            const events = KEYS[item] ? [KEYS[item]] : [...item].map((key) => ({ key, text: key }));
            for (const event of events) {
              await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
              await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event, text: undefined });
            }
          }
          await page.evaluate('kernelTests.keysPressed()');
        },
      },
    });
    try {
      await page.waitFor('window.kernelTests');
      return await act(page);
    } finally {
      await page.close();
    }
  }
  console.log(chrome.version);
  return {
    names: await inPage((page) => page.evaluate('kernelTests.names')),
    run: (name) => inPage((page) => page.evaluate(`kernelTests.run(${JSON.stringify(name)})`)),
    async close() {
      await chrome.close();
      await server.close();
    },
  };
}

async function openNode() {
  await import('./node/browser.mjs');
  await import('./tests.js');
  console.log(`Node ${process.version}`);
  return { ...globalThis.kernelTests, close: async () => {} };
}

const tests = await (useChrome ? openChrome() : openNode());
let failed = 0;
let passed = 0;
try {
  for (const name of tests.names) {
    if (!name.toLowerCase().includes(only.toLowerCase())) continue;
    const { detail, error, ms } = await tests.run(name);
    if (error) failed++;
    else passed++;
    console.log(`${error ? 'FAILED' : 'ok'}  ${name} (${(ms / 1000).toFixed(1)} s)`);
    if (error ?? detail) console.log(`    ${(error ?? detail).replaceAll('\n', '\n    ')}`);
  }
} finally {
  await tests.close();
}
if (failed) console.log(`\n${failed} of ${failed + passed} tests failed`);
else if (passed) console.log(`\nAll ${passed} tests passed`);
else console.log(only ? `\nNo kernel tests matched ${JSON.stringify(only)}` : '\nNo kernel tests were found');
await finish(failed || !passed ? 1 : 0);
