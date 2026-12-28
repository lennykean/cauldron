// Builds the VS Code extension for languages with a server in a container.
//
//   node languages/build.ts <output-folder>

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { manifest } from './manifest.ts';
import { buildServers } from './servers.ts';

export async function buildLanguages(outDir: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await using build = await rolldown({ input: join(import.meta.dirname, 'src/extension.ts'), external: ['vscode'], platform: 'browser', resolve: { alias: { 'node:path': 'path-browserify' } } });
  await Promise.all([
    ...Object.entries(await buildServers()).map(([name, content]) => writeFile(join(outDir, name), content)),
    build.write({ file: join(outDir, 'extension.js'), format: 'cjs', minify: true }),
    writeFile(join(outDir, 'package.json'), JSON.stringify(manifest, null, 2)),
    // VS Code asks for translations of package.json, and logs an error if there are none.
    writeFile(join(outDir, 'package.nls.json'), '{}\n'),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('Usage: node build.ts <output-folder>');
  await buildLanguages(resolve(outDir));
}
