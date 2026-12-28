// Builds machine/dist, which is what a page needs to run containers: the scripts of
// the machine and the image store, and the wasm files that they need next to them.
//   node build.ts [--minify]
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type BuildOptions, type OutputFile } from 'esbuild';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scripts that a page or a worker starts with. */
const ENTRIES = ['machine', 'kernel-thread', 'packs-worker', 'packs-service', 'disk-worker', 'images'];

/**
 * Workers that also start later, when the server can be gone. `platform.takeAlong` keeps these scripts in memory,
 * where they find no other files. So each one has everything in itself.
 */
const LATE = ['program-worker', 'files-worker', 'translator', 'images/worker'];
/** Only the kernel thread uses these parts of the platform. */
const NOT_LATE = ['../../scry/*', './git-servers-browser.ts'];

/** Built by kernel/build-kernel.sh, cpu/build.mjs, images/scripts/build.ts, bridge/client/build.sh, cli/tools/build.ts and cli/terminal/build.ts. */
const OTHER_FILES = {
  'babayaga.wasm': `${here}../kernel/build/babayaga.wasm`,
  'emulator.wasm': `${here}../cpu/dist/emulator.wasm`,
  'emulator-96m.wasm': `${here}../cpu/dist/emulator-96m.wasm`,
  'emulator-1g.wasm': `${here}../cpu/dist/emulator-1g.wasm`,
  'emulator-3g.wasm': `${here}../cpu/dist/emulator-3g.wasm`,
  'translator.wasm': `${here}../cpu/dist/translator.wasm`,
  'images.wasm': `${here}../images/dist/images.wasm`,
  'bridge-client.wasm': `${here}../bridge/client/build/bridge-client.wasm`,
  'tools.json': `${here}../cli/tools/dist/tools.json`,
  'tools.tar': `${here}../cli/tools/dist/tools.tar`,
  'terminal.json': `${here}../cli/terminal/dist/terminal.json`,
  'terminal.tar': `${here}../cli/terminal/dist/terminal.tar`,
};

/** Returns the files by their names. `more` are further scripts, for tests. */
export async function buildFiles({ minify = false, more = [] as string[] } = {}): Promise<Map<string, Uint8Array>> {
  const entries = (names: string[]) => names.map((name) => ({ in: `${here}src/${name}.ts`, out: name }));
  const common = {
    outdir: here,
    write: false as const,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['browser'],
    target: 'chrome137',
    sourcemap: true,
    minify,
    chunkNames: 'chunk-[hash]',
    logLevel: 'warning',
  } satisfies BuildOptions;
  const files = new Map<string, Uint8Array>();
  for (const [name, path] of Object.entries(OTHER_FILES)) {
    if (existsSync(path)) files.set(name, readFileSync(path));
    else console.warn(`There is no ${name}, because ${path} was not built.`);
  }
  const add = ({ outputFiles }: { outputFiles: OutputFile[] }) => {
    for (const { path, contents } of outputFiles) files.set(relative(here, path).replaceAll('\\', '/'), contents);
  };
  add(await build({ ...common, external: NOT_LATE, entryPoints: entries(LATE) }));
  // A page that is open for days must not take one of these from a server that has another version by then.
  const digests = [...files].filter(([name]) => /\.(js|wasm)$/.test(name))
    .map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')]);
  add(await build({
    ...common,
    define: { DIGESTS: JSON.stringify(Object.fromEntries(digests)) },
    splitting: true,
    entryPoints: [...entries(ENTRIES), ...more.map((path) => ({ in: path, out: basename(path, '.ts') }))],
  }));
  return files;
}

if (import.meta.main) {
  const files = await buildFiles({ minify: process.argv.includes('--minify') });
  const dist = `${here}dist`;
  mkdirSync(dist, { recursive: true });
  for (const name of readdirSync(dist)) if (!files.has(name)) rmSync(`${dist}/${name}`, { recursive: true });
  for (const [name, bytes] of files) {
    mkdirSync(dirname(`${dist}/${name}`), { recursive: true });
    writeFileSync(`${dist}/${name}`, bytes);
  }
  const sizes = [...files]
    .filter(([name]) => !name.endsWith('.map'))
    .map(([name, { length }]) => `${name} ${(length / 1024).toFixed(0)} KB`);
  console.log(`machine/dist: ${sizes.join(', ')}`);
}
