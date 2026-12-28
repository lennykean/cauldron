// Compares translated code with the interpreter, with random programs. See differential.mjs.
//   node cpu/test/translate/random.mjs                 for 10 seconds
//   node cpu/test/translate/random.mjs --seconds=300 --seed=1000000
//   node cpu/test/translate/random.mjs --chrome        in Chrome
//   node cpu/test/translate/random.mjs --behind        for processes with memory behind the shared window, see docs/machine.md
//   node cpu/test/translate/random.mjs --names         for processes that map shared memory twice
//   node cpu/test/translate/random.mjs --far           for processes with far addresses
//   node cpu/test/translate/random.mjs --only=1234     one program, with all details if it is wrong
// Before that: node cpu/test/build-trial.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Difference, runRandom } from './differential.mjs';
import { explain } from './explain.mjs';
import { files } from './trial.mjs';

const { values } = parseArgs({
  options: {
    seconds: { type: 'string', default: '10' },
    seed: { type: 'string', default: '1' },
    only: { type: 'string' },
    chrome: { type: 'boolean' },
    behind: { type: 'boolean' },
    names: { type: 'boolean' },
    far: { type: 'boolean' },
  },
});
const dist = fileURLToPath(new URL('../../dist/trial/', import.meta.url));

const how = { seconds: values.only ? 0 : Number(values.seconds), seed: Number(values.only ?? values.seed), isBehind: values.behind, hasNames: values.names, hasFar: values.far };
if (values.chrome) {
  const { openChrome } = await import('./chrome.mjs');
  const chrome = await openChrome();
  const text = await chrome.run('test/translate/random-worker.mjs', how);
  await chrome.close();
  console.log(text);
  process.exit(text.startsWith('ok') ? 0 : 1);
}

const modules = Object.fromEntries(files.map((name) => [name, new WebAssembly.Module(readFileSync(dist + name))]));
const { differential, text, error } = runRandom(modules, how);
console.log(text);
if (values.only && error instanceof Difference) explain(differential, error);
process.exit(error ? 1 : 0);
