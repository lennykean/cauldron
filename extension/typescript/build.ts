// Builds the TypeScript extension for windows that are in a container:
//   node typescript/build.ts <output-folder>
//
// The sources of VS Code's extension stay as they are.

import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rolldown, type Plugin } from 'rolldown';
import { vscodeDir } from '../../editor/scripts/paths.mjs';
import { nodeApi } from '../node-api/bundle.ts';
import { buildWorkers } from '../node-worker/build.ts';
import { pack } from '../sync-files/pack.ts';

const source = join(vscodeDir, 'extensions/typescript-language-features');
const typescript = join(vscodeDir, 'extensions/node_modules/typescript');

/** Modules of VS Code's extension, and the files that are used instead of them. */
const replacements: Record<string, string> = {
  experimentationService: 'experiments.ts',
  'tsServer/logDirectoryProvider.electron': 'logs.ts',
  'tsServer/versionProvider.electron': 'version.ts',
  'utils/temp.electron': 'temp.ts',
};

const own: Plugin = {
  name: 'typescript-extension',
  resolveId(name, importer) {
    const src = join(source, 'src');
    if (name === '@vscode/extension-telemetry') return join(import.meta.dirname, 'src/telemetry.ts');
    // The client for experiments. Only types of it are left.
    if (name === 'vscode-tas-client') return join(import.meta.dirname, 'src/experiments.ts');
    if (name.startsWith('vscode-typescript/')) return join(src, `${name.slice('vscode-typescript/'.length)}.ts`);
    if (!importer?.startsWith(src) || !name.startsWith('.')) return undefined;
    const replacement = replacements[resolve(importer, '..', name).slice(src.length + 1)];
    return replacement && join(import.meta.dirname, 'src', replacement);
  },
};

export async function buildTypeScript(outDir: string): Promise<void> {
  if (!existsSync(source)) throw new Error('VS Code is not there. In editor/: npm run setup');
  await mkdir(join(outDir, 'dist'), { recursive: true });
  const { plugins, ...options } = nodeApi();
  await using build = await rolldown({
    input: join(import.meta.dirname, 'src/extension.ts'),
    external: ['vscode'],
    tsconfig: join(source, 'tsconfig.json'),
    ...options,
    plugins: [own, plugins],
  });
  await Promise.all([
    build.write({ file: join(outDir, 'dist/extension.js'), format: 'cjs', minify: true, codeSplitting: false }),
    buildWorkers(join(outDir, 'dist')),
    packTypeScript().then((bytes) => writeFile(join(outDir, 'dist/typescript.pack'), bytes)),
    manifest().then((text) => writeFile(join(outDir, 'package.json'), text)),
    ...['package.nls.json', 'media', 'resources', 'schemas'].map((name) => cp(join(source, name), join(outDir, name), { recursive: true })),
  ]);
}

/** The server, and the types that every program has. */
async function packTypeScript(): Promise<Uint8Array> {
  const lib = (await readdir(join(typescript, 'lib'))).filter((name) => /^lib\..*d\.ts$/.test(name) || ['tsserver.js', '_tsserver.js', 'typescript.js', 'typesMap.json'].includes(name));
  const names = ['package.json', 'LICENSE.txt', 'ThirdPartyNoticeText.txt', ...lib.map((name) => `lib/${name}`)];
  return pack(await Promise.all(names.map(async (name) => ({ name, data: await readFile(join(typescript, name)) }))));
}

async function manifest(): Promise<string> {
  const { main, scripts, dependencies, devDependencies, ...original } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const settings = Object.assign({}, ...[original.contributes.configuration].flat().map(({ properties }) => properties));
  // The server hears about changes from the engine itself. VS Code only knows them for folders that it has shown.
  settings['typescript.tsserver.watchOptions'].default = settings['js/ts.tsserver.watchOptions'].default = {};
  // It would run npm for this, and could not wait for it.
  settings['typescript.disableAutomaticTypeAcquisition'].default = true;
  // Of two extensions with the same ID, VS Code takes the newer one.
  const version = original.version.replace(/\d+$/, (patch: string) => String(Number(patch) + 1));
  // `ipc` is the way to the page.
  const enabledApiProposals = [...(original.enabledApiProposals ?? []), 'ipc'];
  return JSON.stringify({ ...original, version, enabledApiProposals, browser: './dist/extension.js', extensionDependencies: ['cauldron.container-tools'] }, null, 2);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('Usage: node build.ts <output-folder>');
  await buildTypeScript(resolve(outDir));
}
