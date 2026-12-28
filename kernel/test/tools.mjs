// Runs hundreds of command lines with BusyBox in Alpine and in our container, and
// compares their output and exit codes.
//   node test/tools.mjs             all of them
//   node test/tools.mjs sort        only those that contain "sort"
import { readFileSync } from 'node:fs';
import { ENV, HOST_NAME, runInAlpine } from './compare/alpine.mjs';
import { COMMANDS } from './compare/commands.mjs';
import { DIFFERENCES } from './compare/differences.mjs';
import { FILES, TIME } from './compare/files.mjs';
import { startChrome } from './chrome.mjs';
import { startServer } from './server.mjs';
import { limitThisScript } from '../../tools/limit.ts';

limitThisScript({ megabytes: 3000, seconds: 900 });

const only = process.argv[2] ?? '';
const commands = COMMANDS.filter((command) => command.includes(only));
const alpine = runInAlpine(commands);

const files = Object.fromEntries(Object.entries(FILES).map(([path, file]) =>
  [path, { ...file, content: file.content && Buffer.from(file.content).toString('base64') }]));
files['/t'] = { time: TIME };
for (const [path, content] of Object.entries(alpine.system)) files[path] = { content: content.toString('base64') };
files['/etc/hostname'] = { content: Buffer.from(`${HOST_NAME}\n`).toString('base64') };

const server = await startServer();
const chrome = await startChrome();
let different = 0;
let explained = 0;
const tools = new Set();
const applets = new Set(readFileSync(new URL('../build/busybox.wasm.links', import.meta.url), 'utf8')
  .trim().split('\n').map((path) => path.replace(/.*\//, '')));

const show = (buffer) => {
  const text = buffer.toString('utf8');
  return text.length > 1200 ? `${text.slice(0, 1200)}… (${buffer.length} bytes)` : text;
};
const indent = (text) => text.replace(/^/gm, '      ');

try {
  const page = await chrome.openPage(`${server.url}/test/compare/page.html`, {
    onConsole: (type, text) => console.log(`  [${type}] ${text}`),
  });
  await page.waitFor('window.compare');
  await page.evaluate(`compare.prepare(${JSON.stringify(files)})`);
  for (const [index, command] of commands.entries()) {
    const expected = alpine.results[index];
    const result = await page.evaluate(
      `compare.run(${JSON.stringify(command)}, ${JSON.stringify({ env: ENV, hostname: HOST_NAME })})`);
    const output = Buffer.from(result.output, 'base64');
    const isSame = result.status === expected.status && output.equals(expected.output);
    const reason = DIFFERENCES[command];
    for (const part of command.split(/[|;&]+/)) {
      const name = part.trim().split(' ')[0];
      if (applets.has(name) && isSame) tools.add(name);
    }
    if (isSame && !reason) continue;
    if (!isSame && reason) {
      explained++;
      continue;
    }
    different++;
    console.log(`DIFFERENT  ${command}`);
    if (isSame) {
      console.log('    It is the same now. Remove it from differences.mjs.');
      continue;
    }
    console.log(`    Alpine: exit code ${expected.status}\n${indent(show(expected.output))}`);
    console.log(`    here: exit code ${result.status}\n${indent(show(output))}`);
    if (result.log.length) console.log(`    log: ${result.log.join('\n')}`);
  }
} finally {
  await chrome.close();
  await server.close();
}
const same = commands.length - different - explained;
console.log(`${same} of ${commands.length} command lines do the same as in Alpine, with ${tools.size} different tools.`);
if (explained) console.log(`${explained} differ for a known reason, see test/compare/differences.mjs.`);
if (different) console.log(`${different} differ without an explanation.`);
process.exitCode = different ? 1 : 0;
