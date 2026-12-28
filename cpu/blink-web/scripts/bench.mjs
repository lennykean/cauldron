// Measures the same programs natively (in Docker) and in Blink in headless
// Chrome, and prints how many times slower the browser is.
//
// usage: node bench.mjs [compute|startup|loop|node|fork|imports ...]
//          --build A,B      which variants of Blink, side by side (default single)
//          --only ID,ID     only these measurements
//          --runs N         runs in the browser
//          --browser-only   skip the native runs
//          --reference      no browser: compare with Blink as a Linux program
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SETS, median } from '../bench/workloads.js';
import { LIMIT_MB, openChrome } from './chrome.mjs';
import { ROOT, serve } from './server.mjs';

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const flag = (name) => { const i = args.indexOf(name); return i >= 0 && !!args.splice(i, 1); };
const builds = (option('--build') ?? 'single').split(',');
const only = option('--only');
const runs = option('--runs');
const browserOnly = flag('--browser-only');
const reference = flag('--reference');
const sets = args.length ? args : ['compute', 'startup', 'loop'];
const list = sets.flatMap((s) => SETS[s]).filter((w) => !only || only.split(',').includes(w.id));
const IMAGES = { alpine: 'cauldron-cpu-alpine:3.25.1', node: 'cauldron-cpu-node:24', python: 'cauldron-cpu-python:3.13' };

const ms = (ns) => { const v = ns / 1e6; return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2); };
const times = (ns, base) => `${(ns / base).toFixed(0)}x`;
const save = (name, data) => {
  mkdirSync(join(ROOT, 'results'), { recursive: true });
  const file = join(ROOT, 'results', `${name}.json`);
  writeFileSync(file, JSON.stringify({ date: new Date().toISOString(), ...data }, null, 1));
  console.log(`\nAll runs: ${file}`);
};

// Runs a program in Docker and returns the time of every run in nanoseconds.
// `through` puts a program in front of the command, such as native Blink.
function native(w, count = w.runs.native, through = []) {
  const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  const command = [...through, ...w.argv].map(quote).join(' ');
  const script = w.timer === 'process'
    ? `/bench/spawn ${count} ${command}`
    : `for i in $(seq ${count}); do ${command}; done`;
  const r = spawnSync('docker', ['run', '--rm', '--name', 'cauldron-cpu-native', '--cpus', '4', '--memory', '4g',
    '-v', `${join(ROOT, 'bench', 'bin')}:/bench:ro`, ...Object.entries(w.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    IMAGES[w.image ?? 'alpine'], 'sh', '-c', script], { encoding: 'utf8', timeout: 180_000 });
  if (r.error) throw new Error(`native ${w.id}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`native ${w.id}: ${r.stderr}`);
  return r.stdout.trim().split('\n').map((l) => +(w.timer === 'process' ? l : l.split(' ')[1]));
}

function compareWithLinux() {
  const modes = { 'JIT, direct memory': [], 'JIT, checked memory': ['-m'], 'Interpreter, direct': ['-j'], 'Interpreter, checked': ['-jm'] };
  console.log(`\nBlink as a Linux program, without a browser. Times in ms.\n\n| Measurement | Native | ${Object.keys(modes).join(' | ')} |\n|---|---|---|---|---|---|`);
  const rows = list.map((w) => {
    const row = { id: w.id, title: w.title, native: median(native(w)) };
    for (const [name, flags] of Object.entries(modes)) row[name] = median(native(w, runs ?? Math.min(w.runs.browser, 3), ['/bench/blink', ...flags]));
    console.log(`| ${w.title} | ${ms(row.native)} | ${Object.keys(modes).map((k) => `${ms(row[k])} (${times(row[k], row.native)})`).join(' | ')} |`);
    return row;
  });
  save(`reference-${sets.join('-')}`, { rows });
}

async function browser() {
  const info = {}, results = {};
  let finish, watchdog;
  const finished = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  const resetWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => finish.reject(new Error('Browser benchmark step timed out after 180 s')), 180_000);
  };
  const server = await serve({
    onPost(path, data) {
      resetWatchdog();
      if (path === '/info') Object.assign(info, data);
      if (path === '/run') {
        if (data.exit !== 0) console.error(`${data.id}: exit ${data.exit}\n${data.stderr}`);
        (results[`${data.id}/${data.build}`] ??= []).push(data);
      }
      if (path === '/done') data.error ? finish.reject(new Error(data.error)) : finish.resolve();
    },
  });
  const query = new URLSearchParams({ set: sets.join(), build: builds.join(), ...(only && { only }), ...(runs && { runs }) });
  let peakMB;
  resetWatchdog();
  const chrome = await openChrome(`http://127.0.0.1:${server.address().port}/bench.html?${query}`);
  try {
    await Promise.race([finished, chrome.exited.then(() => { throw new Error('Chrome stopped early'); })]);
  } finally {
    clearTimeout(watchdog);
    peakMB = await chrome.close();
    server.close();
    server.closeAllConnections();
  }
  return { info: { ...info, peakMB }, results };
}

async function compareWithNative() {
  const nativeNs = Object.fromEntries(list.map((w) => [w.id, browserOnly ? undefined : native(w)]));
  const { info, results } = await browser();
  const columns = builds.flatMap((b) => { const n = builds.length > 1 ? ` (${b})` : ''; return [`Browser ms${n}`, `Slower by${n}`]; });
  console.log(`\n${info.browser}, wasm compiled in ${info.compileMs.toFixed(0)} ms\n`);
  console.log(`| Measurement | Native ms | ${columns.join(' | ')} | First run ms | Memory MB |\n|${'---|'.repeat(columns.length + 4)}`);
  const rows = list.map((w) => {
    const base = nativeNs[w.id] && median(nativeNs[w.id]);
    const variants = (w.build ? [w.build] : builds).map((b) => {
      const all = results[`${w.id}/${b}`];
      return { build: b, ns: median(all.map((r) => r.ns)), memoryMB: median(all.map((r) => r.memoryMB)), runs: all.map(({ stdout, stderr, ...r }) => r) };
    });
    console.log(`| ${w.title} | ${base ? ms(base) : ''} | ${variants.flatMap((v) => [ms(v.ns), base ? times(v.ns, base) : '']).join(' | ')} | ${variants.map((v) => ms(v.runs[0].ns)).join(' / ')} | ${variants.map((v) => v.memoryMB.toFixed(0)).join(' / ')} |`);
    return { id: w.id, title: w.title, nativeNs: base, nativeRuns: nativeNs[w.id], variants };
  });
  const all = Object.values(results).flat();
  const part = (k) => median(all.map((r) => r.ms[k])).toFixed(0);
  console.log(`\nNot counted above: starting a worker ${part('worker')} ms, creating the wasm instance ${part('instantiate')} ms, listing the image's files ${part('files')} ms.`);
  if (info.peakMB) console.log(`Chrome used at most ${info.peakMB} MB in total. The limit is ${LIMIT_MB} MB.`);
  const forks = all.map((r) => r.forks).filter(Boolean);
  if (forks.length) console.log(`Each fork() spent ${median(forks.map((f) => f.copyMs / f.count)).toFixed(1)} ms copying memory.`);
  save(`${builds.join('-')}-${sets.join('-')}`, { ...info, rows });
}

await (reference ? compareWithLinux() : compareWithNative());
