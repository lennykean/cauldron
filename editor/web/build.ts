// Builds the page that people open: a folder of static files.
//
//   node web/build.ts [folder]     The default is dist/web
//     --stand-ins                  without the machine. Then the page only works with ?stand-ins in its address
//
// It says so if something that it needs from another part is not there.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'vite';
import { stageBridge } from '../../tools/stage-bridge.mjs';
import { buildExtensions } from '../../extension/build.ts';
import { linkFolder } from '../scripts/files.mjs';
import { distDir, editorDir } from '../scripts/paths.mjs';
import { buildFiles } from '../../machine/build.ts';

const root = join(import.meta.dirname, '../..');
export const webDir = join(distDir, 'web');

export interface PageOptions {
  folder?: string;
  /** Without it, the page can only start with the stand-ins. That is enough to work on the interface. */
  machine?: boolean;
}

export async function buildPage({ folder = webDir, machine = true }: PageOptions = {}): Promise<void> {
  need(join(editorDir, 'open-editor.js'), 'VS Code', 'npm run setup && npm run build, in editor/');
  need(join(root, 'core/dist/web/wci_core_web.js'), 'The engine', 'node core/scripts/build.ts web');
  if (machine) await buildMachine(folder);
  await buildScripts(folder);
  // Hard links, because the editor has 140 MB.
  rmSync(join(folder, 'editor'), { recursive: true, force: true });
  linkFolder(editorDir, join(folder, 'editor'));
  await buildExtensions(join(folder, 'extensions'));
  await stageBridge(folder, { page: true });
  numberPages(folder);
}

/** Writes into each page which version it is: a hash of all files, because most of them keep their names. See version.ts. */
function numberPages(folder: string): void {
  const names = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map(({ parentPath, name }) => join(parentPath, name));
  const hash = createHash('sha256');
  // The optional download is built after the page and can remain from a previous build.
  const download = join(folder, 'cauldron-extension.zip');
  for (const name of names.sort()) {
    if (name !== download) hash.update(`${relative(folder, name)}\0`).update(readFileSync(name));
  }
  const build = hash.digest('hex').slice(0, 16);
  for (const page of ['index.html', 'everything.html'].map((name) => join(folder, name))) {
    const text = readFileSync(page, 'utf8');
    const numbered = text.replace('<meta name="build" content="">', `<meta name="build" content="${build}">`);
    if (numbered === text) throw new Error(`${page} has no place for the number of the build`);
    writeFileSync(page, numbered);
  }
}

/** What runs the containers: the kernel, the emulator, the image store and their workers. */
export async function buildMachine(folder: string): Promise<void> {
  need(join(root, 'kernel/build/babayaga.wasm'), 'The kernel', 'kernel/build-kernel.sh');
  need(join(root, 'cpu/dist/emulator.wasm'), 'The emulator', 'node cpu/build.mjs');
  need(join(root, 'images/dist/images.wasm'), 'The image store', 'node images/scripts/build.ts wasm');
  const files = await buildFiles({ minify: true });
  rmSync(join(folder, 'machine'), { recursive: true, force: true });
  for (const [name, bytes] of files) {
    const file = join(folder, 'machine', name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
}

/** The page's own script, and the one of the engine's worker. */
export async function buildScripts(folder: string): Promise<void> {
  await build({
    configFile: false,
    root: import.meta.dirname,
    // The page can be in any folder of a server.
    base: './',
    logLevel: 'warn',
    resolve: {
      alias: {
        '@cauldron/api-client': join(root, 'extension/api-client/src/index.ts'),
        '@cauldron/shared': join(root, 'extension/shared/src/index.ts'),
      },
    },
    worker: { format: 'es' },
    build: {
      outDir: folder,
      emptyOutDir: false,
      target: 'chrome137',
      assetsInlineLimit: 0,
      chunkSizeWarningLimit: 2000,
      rollupOptions: {
        input: ['index.html', 'everything.html', 'everything-download.ts'].map((name) => join(import.meta.dirname, name)),
        // A service worker needs an address that stays the same.
        output: { entryFileNames: ({ name }) => (name === 'everything-download' ? '[name].js' : 'assets/[name]-[hash].js') },
      },
    },
  });
}

function need(file: string, part: string, command: string): void {
  if (!existsSync(file)) throw new Error(`${part} is not built. In the project's folder: ${command}`);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'stand-ins': { type: 'boolean' } } });
    await buildPage({ folder: positionals[0] && resolve(positionals[0]), machine: !values['stand-ins'] });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
