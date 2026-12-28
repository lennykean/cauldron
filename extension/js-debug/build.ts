// Builds VS Code's JavaScript debugger for the page. It is the released extension without a change, and with other
// modules in the place of Node's. See README.md.
//
//   node js-debug/build.ts <output-folder>

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { nodeApi } from '@cauldron/node-api/bundle';
import { unzipSync } from 'fflate';
import { rolldown, type Plugin } from 'rolldown';
import { cacheDir } from '../../tools/cache.ts';
import { FOLDER, isType } from './src/folder.ts';

/** The one that comes with VS Code 1.151.1. editor/ has that version of VS Code. */
const version = '1.151.0';
const checksum = 'd2192e1dc0475330b306f637e286189981f54ab498655e746a4d81aa3758a4a1';

/** Cauldron's tools bring the same file into each environment. */
const BOOTLOADER = join(import.meta.dirname, '../../debugger/js/bootloader.js');

const decoder = new TextDecoder();

export async function buildJsDebug(outDir: string): Promise<void> {
  const files = unzipSync(await download());
  const file = (path: string) => files[`extension/${path}`]!;
  const settings = nodeApi({ workers: Object.fromEntries(['hash.js', 'renameWorker.js'].map((name) => [name, script(file(`src/${name}`))])) });
  await using build = await rolldown({
    input: join(import.meta.dirname, 'src/extension.ts'),
    ...settings,
    plugins: [original(file), settings.plugins],
    // js-debug can do without all of these, and most are only for Windows.
    external: ['utf-8-validate', 'bufferutil', '@vscode/dwarf-debugging', /\.node$/],
    // Somebody else's code, which has warnings of its own.
    onLog: () => {},
  });
  await build.write({ file: join(outDir, 'extension.js'), format: 'cjs', codeSplitting: false, minify: true });

  const others = Object.keys(files).filter((name) => /^extension\/(resources\/(?!.*\/$)|src\/ui\/|package\.nls\.json|LICENSE\.txt|ThirdPartyNotices\.txt)/.test(name) && !name.endsWith('/'));
  await Promise.all([
    write(join(outDir, 'package.json'), JSON.stringify(manifest(JSON.parse(decoder.decode(file('package.json')))), null, 2)),
    ...others.map((name) => write(join(outDir, name.slice('extension/'.length)), files[name]!)),
  ]);
}

/** The scripts of the released extension, for the imports of src/extension.ts. Only they get another `vscode`. */
function original(file: (path: string) => Uint8Array): Plugin {
  const prefix = '\0js-debug:';
  return {
    name: 'js-debug',
    resolveId(name, importer = '') {
      if (name === 'js-debug:extension') return `${prefix}extension.js`;
      if (name === 'js-debug:chromehash') return `${prefix}chromehash_bg.wasm`;
      if (name === 'js-debug:bootloader') return `${prefix}bootloader`;
      if (name === 'vscode') return importer.startsWith(prefix) ? join(import.meta.dirname, 'src/vscode.cjs') : { id: name, external: true };
      if (!importer.startsWith(prefix)) return undefined;
      if (!name.startsWith('./')) return undefined;
      const path = posix.join(posix.dirname(importer.slice(prefix.length)), name);
      return prefix + (path.endsWith('.js') ? path : `${path}.js`);
    },
    load(id) {
      if (!id.startsWith(prefix)) return undefined;
      if (id === `${prefix}bootloader`) return { code: `export default ${JSON.stringify(readFileSync(BOOTLOADER, 'utf8'))};`, moduleType: 'js' };
      const data = file(`src/${id.slice(prefix.length)}`);
      if (id.endsWith('.wasm')) return { code: `export default Uint8Array.fromBase64('${Buffer.from(data).toString('base64')}');`, moduleType: 'js' };
      return { code: script(data), moduleType: 'js' };
    },
  };
}

/** One of js-debug's scripts, with the folder where it finds its files. */
function script(data: Uint8Array): string {
  // Nobody takes part in Microsoft's experiments. src/vscode.ts turns them off already, and this makes sure that no
  // request can go out by mistake.
  const code = decoder.decode(data).replaceAll('https://default.exp-tas.com/', 'about:blank#');
  return `var __dirname = ${JSON.stringify(FOLDER)};\n${code}`;
}

interface Manifest {
  activationEvents: string[];
  capabilities: Record<string, unknown>;
  contributes: { debuggers: { type: string }[] };
}

/** What the extension says about itself, for the page. */
function manifest(released: Record<string, unknown> & Manifest): object {
  const { main: _main, extensionKind: _kind, activationEvents, capabilities, contributes, ...rest } = released;
  const debuggers = contributes.debuggers.filter(({ type }) => isType(type));
  return {
    ...rest,
    browser: './extension.js',
    activationEvents: [...activationEvents, 'onCommand:cauldron.js-debug.attach'],
    capabilities: { ...capabilities, virtualWorkspaces: true },
    contributes: { ...contributes, debuggers },
  };
}

async function download(): Promise<Uint8Array> {
  const path = join(cacheDir, 'debug', 'downloads', `ms-vscode.js-debug.${version}.vsix`);
  const check = (data: Uint8Array) => {
    if (createHash('sha256').update(data).digest('hex') !== checksum) throw new Error(`js-debug ${version} does not have the right checksum`);
    return data;
  };
  if (existsSync(path)) return check(await readFile(path));
  const response = await fetch(`https://github.com/microsoft/vscode-js-debug/releases/download/v${version}/ms-vscode.js-debug.${version}.vsix`);
  if (!response.ok) throw new Error(`${response.status} ${response.url}`);
  const data = check(new Uint8Array(await response.arrayBuffer()));
  // Under another name until it is complete, because several builds can run at once.
  await write(`${path}.${process.pid}`, data);
  await rename(`${path}.${process.pid}`, path);
  return data;
}

async function write(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('Usage: node build.ts <output-folder>');
  await buildJsDebug(resolve(outDir));
}
