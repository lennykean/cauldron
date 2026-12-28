// Runs Blink's own tests (built into bench/bin/tests) in the wasm build, under
// Node, in a container. A test passes when it exits with 0.
// usage: node check.mjs [BUILD] [NAME...]     (BUILD: proxied unless given)
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moveToContainer } from './container.mjs';

moveToContainer();

const here = dirname(fileURLToPath(import.meta.url));
const [build = 'proxied', ...names] = process.argv.slice(2);
const tests = readdirSync(join(here, '..', 'bench', 'bin', 'tests')).filter((t) => !names.length || names.includes(t));

const run = (t) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(here, 'try-node.mjs'), build, '-', `/bench/tests/${t}`], { env: { ...process.env, PROGRAMS: `tests/${t}` } });
  let text = '';
  child.stdout.on('data', (d) => (text += d));
  child.stderr.on('data', (d) => (text += d));
  const timer = setTimeout(() => child.kill(), 30000);
  child.on('exit', () => { clearTimeout(timer); resolve({ t, exit: text.match(/^\[exit (.*?)\] module/m)?.[1] ?? 'no answer in 30 s', text }); });
});

const queue = [...tests], results = [];
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) results.push(await run(queue.shift())); }));
const bad = results.filter((r) => r.exit !== '0').sort((a, b) => a.t.localeCompare(b.t));
console.log(`${build}: ${results.length - bad.length} of ${results.length} tests pass`);
for (const r of bad) console.log(`  ${r.t}: ${r.exit}${names.length ? '\n' + r.text : ''}`);
