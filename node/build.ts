// Builds node/dist: one script for a worker, with Node's own JavaScript in it.
//   node build.ts [--minify]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { PATCHES } from './patches.ts';
import { applyEdits, contextEdits, withBodyStarts } from './src/awaits.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const description = JSON.parse(readFileSync(`${here}data/node-24.json`, 'utf8')) as { version: string; builtins: string[] };

/** Node's source, at the version of the description. */
const source = execFileSync(`${here}source.sh`, { encoding: 'utf8' }).trim();

/** Modules that Node takes from other projects. */
const PLACES: [string, string][] = [
  ['internal/deps/undici/undici', 'deps/undici/undici'],
  ['internal/deps/minimatch/index', 'deps/minimatch/index'],
  ['internal/deps/', 'deps/'],
];

function pathOf(id: string): string | undefined {
  const own = `${source}/lib/${id}.js`;
  if (existsSync(own)) return own;
  for (const [start, place] of PLACES) {
    if (id.startsWith(start)) return `${source}/${place}${id.slice(start.length)}.js`;
  }
  return undefined;
}

/** All built-in modules by their names, as text. */
function readLibrary(): Record<string, string> {
  const library: Record<string, string> = {};
  for (const id of description.builtins) {
    // The tools that read V8's profiles, for `node --prof-process`.
    if (id.startsWith('internal/deps/v8/')) continue;
    const path = pathOf(id);
    if (!path || !existsSync(path)) throw new Error(`Node's source has no ${id}`);
    library[id] = readFileSync(path, 'utf8');
  }
  for (const { id, find, replace } of PATCHES) {
    const parts = library[id]!.split(find);
    if (parts.length !== 2) throw new Error(`A patch for ${id} fits in ${parts.length - 1} places: ${find.slice(0, 60)}`);
    library[id] = parts.join(replace);
  }
  const Parser = withBodyStarts(createRequire(import.meta.url)(`${source}/deps/acorn/acorn/dist/acorn.js`).Parser);
  for (const [id, code] of Object.entries(library)) {
    if (!/\bawait\b/.test(code)) continue;
    const options = { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true };
    library[id] = applyEdits(code, contextEdits(new Parser(options, code).parse()));
  }
  return library;
}

const libraryPlugin: Plugin = {
  name: 'library',
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /^library$/ }, () => ({ path: 'library', namespace: 'library' }));
    onLoad({ filter: /.*/, namespace: 'library' }, () => ({ contents: JSON.stringify(readLibrary()), loader: 'json' }));
  },
};

/** The other workers, as texts inside of the first one. */
const workersPlugin: Plugin = {
  name: 'workers',
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /^(porter|starter)$/ }, ({ path }) => ({ path, namespace: 'worker' }));
    onLoad({ filter: /.*/, namespace: 'worker' }, async ({ path }) => {
      const { outputFiles } = await build({ entryPoints: [`${here}src/${path}.ts`], write: false, bundle: true, format: 'iife', minify: true, target: 'chrome137' });
      return { contents: outputFiles[0]!.text, loader: 'text' };
    });
  },
};

export async function buildNode({ minify = false } = {}): Promise<Uint8Array> {
  const { outputFiles } = await build({
    entryPoints: [`${here}src/worker.ts`],
    write: false,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome137',
    minify,
    loader: { '.wasm': 'base64' },
    alias: { 'cjs-module-lexer/lexer': `${here}node_modules/cjs-module-lexer/lexer.js` },
    plugins: [libraryPlugin, workersPlugin],
    logLevel: 'warning',
    // So the script can start itself again in another worker, see src/starter.ts.
    banner: { js: '(function runCauldronNode() {' },
    footer: { js: '})();' },
  });
  return outputFiles[0]!.contents;
}

if (import.meta.main) {
  const contents = await buildNode({ minify: process.argv.includes('--minify') });
  mkdirSync(`${here}dist`, { recursive: true });
  writeFileSync(`${here}dist/node-24.js`, contents);
  // It names the other projects as well.
  copyFileSync(`${source}/LICENSE`, `${here}dist/node-24.LICENSE.txt`);
  console.log(`node/dist/node-24.js: ${(contents.length / 1024).toFixed(0)} KB`);
}
