// How fast the files of containers are in Chrome: node test/storage/measure-chrome.ts
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { buildFiles } from '../../build.ts';
import { startChrome } from '../../chrome/chrome.ts';
import { startServer } from '../../chrome/server.ts';
import { findImages, storesFolder } from './stores.ts';

limitThisScript({ megabytes: 6000, seconds: 300 });

const { images, stores } = await findImages();
const dist = await buildFiles({ more: [fileURLToPath(new URL('./measure-worker.ts', import.meta.url))] });
dist.set('index.html', new TextEncoder().encode('<!doctype html>'));
const server = await startServer({ dist, stores: storesFolder });
const chrome = await startChrome();
console.log(chrome.version);
try {
  const page = await chrome.openPage(`${server.url}/dist/index.html`, {
    keepsFiles: true,
    onConsole: (type, text) => console.log(`  [${type}] ${text}`),
    functions: { say: console.log },
  });
  await page.evaluate(`new Promise((resolve, reject) => {
    const worker = new Worker('/dist/measure-worker.js', { type: 'module' });
    worker.onerror = (event) => reject(new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (data.error) reject(new Error(data.error));
      else if (data.text === null) resolve();
      else say(data.text);
    };
    worker.postMessage(${JSON.stringify({ images, stores })});
  })`);
} finally {
  await chrome.close();
  server.close();
}
process.exit();
