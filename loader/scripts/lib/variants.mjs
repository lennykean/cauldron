// The variants of each program that the benchmarks compare.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './loader.mjs';

export const PROGRAMS = ['arith', 'matmul', 'fib', 'zlib', 'lua', 'sqlite'];

const WHOLE_LIST = {
  fork: ['wosix_1.fork'],
  anywhere: ['wosix_1.*', 'wasi_snapshot_preview1.*', 'cauldron.checkin'],
};

/**
 * options: for the library, or null to leave the program as it is
 * asyncify: calls during which Asyncify can save the stack. The library then only
 *   adds check-ins, and lists the functions that need Asyncify.
 * optimize: only runs Binaryen's optimizer
 */
export const VARIANTS = {
  original: { label: 'original' },
  optimizer: { label: 'original, optimized by Binaryen', optimize: true },
  checkins: { label: 'check-ins', options: '' },
  'own-fork': { label: 'saving at fork, our own', options: 'save=fork' },
  'own-anywhere': { label: 'saving anywhere, our own', options: 'save=anywhere' },
  'asyncify-fork': { label: 'saving at fork, Asyncify', options: 'save=fork', asyncify: WHOLE_LIST.fork },
  'asyncify-anywhere': { label: 'saving anywhere, Asyncify', options: 'save=anywhere', asyncify: WHOLE_LIST.anywhere },

  // Where the checks go, and what they look like
  everywhere: { label: 'every function and loop', options: 'entry=all' },
  'loops-only': { label: 'only loops', options: 'entry=none' },
  'entry-only': { label: 'only functions', options: 'entry=all,loops=none' },
  'program-memory': { label: "flag in the program's memory", options: 'flag=program:0' },
  'no-hints': { label: 'no branch hints', options: 'hints=off' },
  word: { label: '32-bit read', options: 'read=word' },
};

export const SETS = {
  main: ['original', 'checkins', 'own-fork', 'asyncify-fork', 'own-anywhere', 'asyncify-anywhere', 'optimizer'],
  checks: ['original', 'checkins', 'everywhere', 'loops-only', 'entry-only', 'program-memory', 'word', 'no-hints'],
};

export const manifestPath = join(root, 'build', 'variants', 'manifest.json');

/** Builds what is missing or outdated, a few at a time. */
export async function buildVariants(names, programs = PROGRAMS, { parallel = 4 } = {}) {
  mkdirSync(join(root, 'build', 'variants'), { recursive: true });
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath)) : {};
  const jobs = programs.flatMap((program) => names.map((name) => ({
    id: `${program}.${name}`, program, variant: VARIANTS[name],
  })));
  // The slow ones first, so that they do not end up last and alone.
  const slow = ({ program, variant }) => (variant.asyncify || variant.optimize ? PROGRAMS.indexOf(program) + 1 : 0);
  jobs.sort((a, b) => slow(b) - slow(a));
  const work = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const built = existsSync(join(root, 'build', 'variants', `${job.id}.wasm`));
      const { unchanged, ...result } = await makeInProcess({ ...job, previous: built ? manifest[job.id] : undefined });
      manifest[job.id] = result;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
      if (!unchanged && result.binaryenMs) console.log(`  ${job.id}: Binaryen took ${(result.binaryenMs / 1000).toFixed(1)} s`);
    }
  };
  await Promise.all(Array.from({ length: parallel }, work));
  return manifest;
}

function makeInProcess(job) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath,
      [join(root, 'scripts', 'lib', 'make-variant.mjs'), JSON.stringify(job)],
      { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (part) => { output += part; });
    child.on('exit', (code) => {
      if (code === 0) resolve(JSON.parse(output.trim().split('\n').at(-1)));
      else reject(new Error(`${job.id} failed (${code})`));
    });
  });
}
