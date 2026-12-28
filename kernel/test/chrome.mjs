// Starts a private headless Chrome with a temporary profile and drives it over
// the DevTools protocol. It never touches a Chrome that is already running. The
// scripts that use this limit their memory with tools/limit.ts.
//
// CHROME_FLAGS adds flags for it.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromePath } from '../../tools/chrome.ts';

export async function startChrome() {
  const profiles = fileURLToPath(new URL('../build/chrome-profiles', import.meta.url));
  await mkdir(profiles, { recursive: true });
  const profile = await mkdtemp(join(profiles, 'run-'));
  const child = spawn(await chromePath(), [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--mute-audio',
    // On a Mac, Chrome otherwise asks the user's keychain for a key for its cookies,
    // and sends no request until somebody answers.
    '--use-mock-keychain',
    '--password-store=basic',
    ...(process.env.CHROME_FLAGS?.split(' ') ?? []),
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const killOnExit = () => child.kill();
  process.once('exit', killOnExit);

  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start:\n${log}`)), 20_000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => {
      log += text;
      const match = log.match(/DevTools listening on (ws:\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once('exit', (code) => reject(new Error(`Chrome exited with ${code}:\n${log}`)));
  });

  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('Cannot connect to Chrome'));
  });

  let nextId = 1;
  const waiting = new Map();
  const listeners = new Set();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const { resolve, reject, method } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    } else {
      for (const listener of listeners) listener(message);
    }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject, method });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });

  /**
   * Opens a page and returns helpers for it. It has a profile and a process of its own, so nothing is left of
   * the pages before it: Chrome frees the memories of wasm programs only a while after their end.
   * @param {(type: string, text: string) => void} [options.onConsole]
   * @param {Record<string, (text: string) => void>} [options.bindings] functions
   *   that the page can call, each with one string
   */
  async function openPage(url, { onConsole, bindings = {} } = {}) {
    const { browserContextId } = await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    let loaded;
    const load = new Promise((resolve) => (loaded = resolve));
    listeners.add((message) => {
      if (message.sessionId !== sessionId) return;
      if (message.method === 'Page.loadEventFired') loaded();
      if (message.method === 'Runtime.consoleAPICalled') {
        const text = message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ');
        onConsole?.(message.params.type, text);
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const { exceptionDetails: details } = message.params;
        onConsole?.('exception', details.exception?.description ?? details.text);
      }
      if (message.method === 'Runtime.bindingCalled') bindings[message.params.name](message.params.payload);
    });
    await page('Page.enable');
    await page('Runtime.enable');
    for (const name in bindings) await page('Runtime.addBinding', { name });
    await page('Page.navigate', { url });
    await load;
    return {
      send: page,
      /** Waits until an expression is true. */
      async waitFor(expression, timeout = 10_000) {
        const deadline = Date.now() + timeout;
        while (!(await this.evaluate(`Boolean(${expression})`))) {
          if (Date.now() > deadline) throw new Error(`Still not true: ${expression}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      },
      async evaluate(expression) {
        const { result, exceptionDetails } = await page('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (exceptionDetails) {
          throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        }
        return result.value;
      },
      close: () => send('Target.disposeBrowserContext', { browserContextId }),
    };
  }

  async function close() {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    send('Browser.close').catch(() => {});
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
    child.kill();
    process.off('exit', killOnExit);
    // Windows keeps files of a closing process locked for a moment.
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await rm(profile, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    console.error(`Could not remove the temporary profile: ${profile}`);
  }

  const { product } = await send('Browser.getVersion');
  return { version: product, openPage, close, send };
}
