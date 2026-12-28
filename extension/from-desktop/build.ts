// Builds those of VS Code's own extensions that its version for browsers does not have, or only a part of:
//   node from-desktop/build.ts <output-folder>
//
// They are the ones of the desktop, without a change. Node's modules lead to the container. See README.md.

import { existsSync } from 'node:fs';
import { cp, readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rolldown, type Plugin } from 'rolldown';
import { vscodeDir } from '../../editor/scripts/paths.mjs';
import { nodeApi } from '../node-api/bundle.ts';
import { FROM_DESKTOP } from './names.ts';

const source = (name: string) => join(vscodeDir, 'extensions', name);

export async function buildFromDesktop(outDir: string): Promise<void> {
  if (!existsSync(source(''))) throw new Error('VS Code is not there. In editor/: npm run setup');
  await Promise.all(FROM_DESKTOP.map((name) => buildOne(name, join(outDir, name))));
}

/**
 * Only the extension itself gets these in the place of the originals. `vscode` must not be in `external` of the options:
 * that counts first, and the extension would have all of VS Code, without what src/vscode.ts puts before it.
 */
const own = (folder: string): Plugin => {
  let isGuarded = false;
  return {
    name: 'from-desktop',
    resolveId(name, importer = '') {
      if (name === 'request-light') return join(import.meta.dirname, 'src/request.ts');
      if (name !== 'vscode') return undefined;
      if (!importer.startsWith(`${folder}/`)) return { id: name, external: true };
      isGuarded = true;
      return join(import.meta.dirname, 'src/vscode.cjs');
    },
    buildEnd(error) {
      if (!error && !isGuarded) throw new Error(`${folder} would get VS Code without src/vscode.ts`);
    },
  };
};

async function buildOne(name: string, outDir: string): Promise<void> {
  const { main, scripts, dependencies, devDependencies, ...original } = JSON.parse(await readFile(join(source(name), 'package.json'), 'utf8'));
  const { plugins, ...options } = nodeApi();
  await using build = await rolldown({
    input: join(import.meta.dirname, 'src/extension.ts'),
    tsconfig: join(source(name), 'tsconfig.json'),
    ...options,
    plugins: [own(source(name)), plugins],
    resolve: { alias: { 'from-desktop:extension': join(source(name), `${main.replace(/^\.\/out\//, 'src/')}.ts`) } },
  });
  await mkdir(outDir, { recursive: true });
  const manifest = {
    ...original,
    // Of two extensions with the same ID, VS Code takes the newer one.
    version: original.version.replace(/\d+$/, (patch: string) => String(Number(patch) + 1)),
    // VS Code only takes `*` from what it brings itself.
    engines: { vscode: '^1.0.0' },
    browser: './extension.js',
    extensionDependencies: ['cauldron.container-tools'],
  };
  const files = ['package.nls.json', 'images', 'media'].filter((file) => existsSync(join(source(name), file)));
  await Promise.all([
    build.write({ file: join(outDir, 'extension.js'), format: 'cjs', minify: true, codeSplitting: false }),
    writeFile(join(outDir, 'package.json'), JSON.stringify(manifest, null, 2)),
    ...files.map((file) => cp(join(source(name), file), join(outDir, file), { recursive: true })),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('Usage: node build.ts <output-folder>');
  await buildFromDesktop(resolve(outDir));
}
