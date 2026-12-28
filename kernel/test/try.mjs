// Runs commands in a container, and shows the terminal and the kernel's numbers.
//   node test/try.mjs "echo hello | cat" "spin" "^C"
import { startChrome } from './chrome.mjs';
import { startServer } from './server.mjs';
import { limitThisScript } from '../../tools/limit.ts';

limitThisScript({ megabytes: 3000, seconds: 120 });
const seconds = Number(process.env.SECONDS ?? 3);
const server = await startServer();
const chrome = await startChrome();
try {
  const page = await chrome.openPage(`${server.url}/test/page.html`, {
    onConsole: (type, text) => console.log(`[${type}] ${text}`),
  });
  await page.waitFor('window.kernelTests');
  const lines = process.argv.slice(2).map((line) => (line === '^C' ? '\x03' : `${line}\r`));
  const result = await page.evaluate(`kernelTests.try(${JSON.stringify(lines)}, ${seconds * 1000})`);
  console.log(result.output);
  console.log(result.count, result.log, result.failure ?? '');
} finally {
  await chrome.close();
  await server.close();
}
