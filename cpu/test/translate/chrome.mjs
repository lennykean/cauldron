// Runs a worker of cpu/ in Chrome.
import { fileURLToPath } from 'node:url';
import { startChrome } from '../../../machine/chrome/chrome.ts';
import { startServer } from '../../../machine/chrome/server.ts';

const cpu = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Starts Chrome. Returns functions to run workers, and to end it. `folders` are more folders that the page
 * can read, by the first part of the path.
 */
export async function openChrome(folders = {}) {
  const server = await startServer({ cpu, ...folders });
  const chrome = await startChrome();
  const page = await chrome.openPage(`${server.url}/cpu/test/translate/page.html`, {
    onConsole: (type, text) => console.error(`[${type}] ${text}`),
  });
  /** Starts a script, sends it one message, and waits for one answer. The path begins in cpu/. */
  const run = (script, message) => page.evaluate(`new Promise((resolve, reject) => {
      const worker = new Worker('/cpu/${script}', { type: 'module' });
      worker.onmessage = ({ data }) => { worker.terminate(); resolve(data); };
      worker.onerror = (event) => reject(new Error(event.message + ' in ' + event.filename + ':' + event.lineno));
      worker.postMessage(${JSON.stringify(message)});
    })`);
  return {
    run,
    /** Calls a function of a module in a worker. */
    async call(module, name, input) {
      const result = await run('test/translate/worker.mjs', { module: `/cpu/${module}`, name, input });
      if (result?.error) throw new Error(result.error);
      return result;
    },
    async close() {
      await chrome.close();
      server.close();
    },
  };
}
