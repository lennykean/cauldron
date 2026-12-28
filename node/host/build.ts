// Builds node/dist/extension-host.js: VS Code's own extension host for the desktop, as a program for our Node.
//   node host/build.ts VSCODE [--minify]
// VSCODE is the folder with its source, after `editor/scripts/patch.mjs`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { IMPORT, replaceImports } from '../src/imports.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
/** Where the program says that it is. Nothing is there. */
export const FILE = '/opt/cauldron/lib/extension-host.js';

/** Modules for a processor. VS Code goes on without them, and the parts that need them are not for Linux or not used here. */
const MISSING = ['@vscode/native-watchdog', '@vscode/ripgrep-universal', '@vscode/windows-ca-certs', '@vscode/windows-process-tree', '@vscode/windows-registry', 'kerberos'];

const replacements: Plugin = {
  name: 'replacements',
  setup({ onResolve }) {
    onResolve({ filter: /^@vscode\/spdlog$/ }, () => ({ path: `${here}spdlog.ts` }));
  },
};

/** The page loads this program, so `import()` in it would be the browser's. This one is Node's, which also knows the module `vscode`. */
const importer = `const ${IMPORT} = new (require('vm').Script)('(name) => import(name)', { importModuleDynamically: require('vm').constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInThisContext();`;

export async function buildHost(vscode: string, { minify = false } = {}): Promise<Uint8Array> {
  const { outputFiles } = await build({
    entryPoints: [`${vscode}/src/vs/workbench/api/node/extensionHostProcess.ts`],
    tsconfig: `${vscode}/src/tsconfig.json`,
    write: false,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    minify,
    external: MISSING,
    define: { 'import.meta.url': 'hostUrl', 'import.meta.dirname': '__dirname', 'import.meta.filename': '__filename' },
    // The worker runs it as a module of this name.
    // Both parts of the script know `cauldronPacks`: see packs.ts.
    banner: { js: `const cauldronPacks = {}; globalThis.cauldronProgram = { file: ${JSON.stringify(FILE)}, run(exports, require, module, __filename, __dirname) { const hostUrl = ${JSON.stringify(`file://${FILE}`)}; ${importer} globalThis._VSCODE_FILE_ROOT = __dirname;` },
    footer: { js: '} };' },
    plugins: [replacements],
    logLevel: 'warning',
  });
  const start = await build({ entryPoints: [`${here}start.ts`], write: false, bundle: true, format: 'iife', target: 'chrome137', minify });
  const text = outputFiles[0]!.text;
  // The one in the banner is in a text, and stays.
  const begin = text.indexOf(importer) + importer.length;
  return Buffer.concat([Buffer.from(text.slice(0, begin) + replaceImports(text.slice(begin))), start.outputFiles[0]!.contents]);
}

if (import.meta.main) {
  const contents = await buildHost(process.argv[2]!, { minify: process.argv.includes('--minify') });
  mkdirSync(`${here}../dist`, { recursive: true });
  writeFileSync(`${here}../dist/extension-host.js`, contents);
  console.log(`node/dist/extension-host.js: ${(contents.length / 1024).toFixed(0)} KB`);
}
