// Measures what a call costs. The program is programs/bench.c. The README compares
// this with calls through a central kernel thread, which no longer exists.
import { limitThisScript } from '../../tools/limit.ts';
import { startChrome } from './chrome.mjs';
import { startServer } from './server.mjs';

limitThisScript({ megabytes: 3000, seconds: 300 });

// How many calls to make per round. A round has to be long compared with the
// clock's steps of 5 microseconds, and short enough to finish.
const CALLS = { getpid: 2_000_000, enter: 1_000_000, null: 1_000_000, write: 655_360, pingpong: 10_000 };
const TITLES = {
  getpid: 'getpid',
  enter: 'close(-1), the shortest way in and out',
  null: 'write 1 byte to /dev/null',
  write: 'write 1 byte to a pipe',
  pingpong: '1 byte to another process and back',
};
const TOGETHER = [1, 2, 4, 8];
const ROUNDS = 11;
const RUNS = 3; // New container each time, because the browser can end up with different code.

const server = await startServer();
const chrome = await startChrome();
const time = (ns) => (ns < 100 ? `${ns.toFixed(1)} ns` : ns < 10_000 ? `${ns.toFixed(0)} ns` : `${(ns / 1000).toFixed(1)} µs`);
const row = (cells) => console.log(`| ${cells.join(' | ')} |`);

try {
  console.log(`${chrome.version}\n`);
  const page = await chrome.openPage(`${server.url}/test/page.html`, {
    onConsole: (type, text) => type !== 'log' && console.log(`  [${type}] ${text}`),
  });
  await page.waitFor('window.kernelTests');
  const bench = (...args) => page.evaluate(`kernelTests.bench(${JSON.stringify(args.map(String))})`);

  console.log(`Time per call. Median of ${RUNS * ROUNDS} rounds, and the range of the middle 80%.\n`);
  row(['', 'Direct']);
  row(['---', '---']);
  for (const [what, calls] of Object.entries(CALLS)) {
    const numbers = [];
    for (let run = 0; run < RUNS; run++) numbers.push(...(await bench(what, calls, ROUNDS)));
    numbers.sort((a, b) => a - b);
    const at = (share) => numbers[Math.round(share * (numbers.length - 1))];
    row([TITLES[what], `${time(at(0.5))} (${time(at(0.1))} – ${time(at(0.9))})`]);
  }

  console.log('\nSeveral programs that each write to a pipe of their own, at the same time.');
  console.log('Calls per second for all of them together, in millions.\n');
  row(['Programs', 'Direct']);
  row(['---', '---']);
  for (const programs of TOGETHER) {
    const numbers = [];
    for (let run = 0; run < RUNS; run++) {
      numbers.push(...(await bench('together', programs, 'write', CALLS.write * 4)));
    }
    numbers.sort((a, b) => a - b);
    row([programs, (1000 / numbers[Math.floor(numbers.length / 2)]).toFixed(2)]);
  }
} finally {
  await chrome.close();
  await server.close();
}
