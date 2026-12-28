// Builds the VS Code extension: its script, its package.json, and the views for its webviews. The other built-in
// extensions are in folders below it.
//
// Called by panel/wxt.config.ts and editor/web/vite.config.ts, or directly from the command line:
//   node container-tools/build.ts <output-folder>

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rolldown, type OutputOptions } from 'rolldown';
import { buildTypeScript } from '../typescript/build.ts';
import { manifest } from './manifest.ts';

const desktop = join(import.meta.dirname, '../../desktop');

export async function buildContainerTools(outDir: string): Promise<void> {
  await mkdir(join(outDir, 'views'), { recursive: true });
  const iconSvg = await readFile(join(desktop, 'icons/cauldron.svg'), 'utf8');
  await Promise.all([
    bundle('src/extension.ts', { file: join(outDir, 'extension.js'), format: 'cjs' }),
    writeFile(join(outDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n'),
    // VS Code asks for translations of package.json several times, and logs an error if there are none.
    writeFile(join(outDir, 'package.nls.json'), '{}\n'),
    copyFile(join(desktop, 'icons/cauldron.svg'), join(outDir, 'cauldron.svg')),
    // Webview panel tabs render SVG iconPath as an image rather than a mask, so provide light and dark tints.
    writeFile(join(outDir, 'cauldron-light.svg'), iconSvg.replace('fill="#000"', 'fill="#424242"')),
    writeFile(join(outDir, 'cauldron-dark.svg'), iconSvg.replace('fill="#000"', 'fill="#C5C5C5"')),
    buildViews(join(outDir, 'views')),
    buildTypeScript(join(outDir, 'typescript')),
  ]);
}

/** Writes views.js and views.css, which src/view-host.ts loads into every webview. */
async function buildViews(folder: string): Promise<void> {
  if (!existsSync(join(desktop, 'node_modules'))) throw new Error(`The views need their packages. Run "npm ci" in ${desktop}.`);
  const { buildViews } = await import('../../desktop/build.ts');
  await buildViews(folder);
}

async function bundle(input: string, output: OutputOptions): Promise<void> {
  // What comes from desktop/src does not have these packages in its own folder.
  const alias = Object.fromEntries(['api-client', 'shared'].map((name) => [`@cauldron/${name}`, join(import.meta.dirname, '..', name, 'src/index.ts')]));
  await using build = await rolldown({ input: join(import.meta.dirname, input), external: ['vscode'], platform: 'browser', resolve: { alias } });
  await build.write(output);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('Usage: node build.ts <output-folder>');
  await buildContainerTools(resolve(outDir));
}
