// Measures run time and size in a separate headless Chrome.
//   node scripts/bench.mjs [set] [--programs=a,b] [--rounds=n] [--save-at=n] [--fresh]
// Sets: main, checks.
// With --save-at, every program is saved and rebuilt once, at that check-in.
// The first run builds the variants. Results of earlier runs with the same
// variants are kept and included, so a few runs at different times give better
// numbers. --fresh starts again.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runInChrome } from './lib/chrome.mjs';
import { read, root } from './lib/loader.mjs';
import { median, ratio, samples } from './lib/results.mjs';
import { PROGRAMS, SETS, VARIANTS, buildVariants } from './lib/variants.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    programs: { type: 'string', default: PROGRAMS.join() },
    rounds: { type: 'string', default: '15' },
    warmup: { type: 'string', default: '10' },
    flags: { type: 'string', default: '' },
    'save-at': { type: 'string', default: '0' },
    fresh: { type: 'boolean', default: false },
    'print-only': { type: 'boolean', default: false },
  },
});
const set = positionals[0] ?? 'main';
const variants = SETS[set] ?? set.split(',');
const programs = values.programs.split(',');
const manifest = await buildVariants(variants, programs);
const options = {
  programs, variants, rounds: Number(values.rounds), warmup: Number(values.warmup),
  flags: values.flags, saveAt: Number(values['save-at']),
};

// Only results of exactly these files and options belong together.
const key = createHash('sha256').update(JSON.stringify([options, programs.map((p) =>
  variants.map((v) => manifest[`${p}.${v}`].input))])).digest('hex');
const name = set.replaceAll(',', '+') + (options.saveAt ? '-rebuilt' : '');
const path = join(root, 'results', `${name}.json`);
const old = existsSync(path) ? JSON.parse(readFileSync(path)) : null;
const saved = old?.key === key && !values.fresh ? old : { key, set, options, cpu: cpus()[0].model, runs: [] };

if (!values['print-only']) {
  const started = performance.now();
  const run = { date: new Date().toISOString(), programs: {} };
  const { agent } = await runInChrome(`/web/bench.html?options=${encodeURIComponent(JSON.stringify(options))}`, {
    timeout: 600_000,
    flags: values.flags ? values.flags.split(' ') : [],
    onMessage: ({ program, variants: results }) => {
      run.programs[program] = Object.fromEntries(results.map(({ name, warm, ...rest }) => [name, { ...rest, firstRun: warm[0] }]));
    },
  });
  run.seconds = (performance.now() - started) / 1000;
  run.browser = agent.match(/Chrome\/[\d.]+/)[0];
  saved.runs.push(run);
  mkdirSync(join(root, 'results'), { recursive: true });
  writeFileSync(path, JSON.stringify(saved, null, 1));
}
if (!saved.runs.length) throw new Error('there are no results for these variants yet');

const width = Math.max(...variants.map((name) => VARIANTS[name].label.length));
const row = (label, cells) => console.log(`${label.padEnd(width)}  ${cells.map((c) => String(c).padStart(10)).join('')}`);
const table = (title, cell, rows = variants) => {
  console.log(`\n${title}`);
  row('', programs);
  for (const name of rows) row(VARIANTS[name].label, programs.map((program) => cell(program, name)));
};
const every = (p, v, key) => saved.runs.map((run) => run.programs[p][v][key]);

table('Run time compared with the original', (p, v) => `${ratio(saved, p, v).toFixed(2)}x`);
if (saved.runs.length > 1) {
  table('The same, lowest and highest single run', (p, v) => {
    const each = saved.runs.map((run) => ratio(saved, p, v, [run]));
    return `${Math.min(...each).toFixed(2)}-${Math.max(...each).toFixed(2)}`;
  });
}
table('Median run time in ms', (p, v) => median(samples(saved, p, v)).toFixed(1));
table('First run in ms, with a cold compiler', (p, v) => median(every(p, v, 'firstRun')).toFixed(0));
if (options.saveAt) {
  table('Saving and rebuilding once, in ms', (p, v) => median(every(p, v, 'saves').flat()).toFixed(2), variants.slice(1));
  table('Size of the saved stack in bytes', (p, v) => every(p, v, 'stackBytes')[0], variants.slice(1));
}
table('Size compared with the original', (p, v) =>
  `${(manifest[`${p}.${v}`].bytes / read('build', 'programs', `${p}.wasm`).length).toFixed(2)}x`);
table('Checks executed in one run, in millions', (p, v) => ((saved.runs[0].programs[p][v].checks ?? 0) / 1e6).toFixed(2));
console.log(`\n${saved.runs.length} runs of ${options.rounds} rounds, after ${options.warmup} rounds to warm up. `
  + `The last run took ${saved.runs.at(-1).seconds.toFixed(0)} seconds. ${saved.runs.at(-1).browser}`);
