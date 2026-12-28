// Bundles the MV3 Scry extension (sw.ts, offscreen.ts, worker.ts) into dist/extension/.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as esbuild from 'esbuild';

const root = join(import.meta.dirname, '..');
const srcExt = join(root, 'src/extension');
const outExt = join(root, 'dist/extension');

export async function buildExtension(): Promise<string> {
  mkdirSync(outExt, { recursive: true });
  await esbuild.build({
    entryPoints: [
      join(srcExt, 'sw.ts'),
      join(srcExt, 'offscreen.ts'),
      join(srcExt, 'worker.ts'),
    ],
    outdir: outExt,
    bundle: true,
    format: 'esm',
    target: 'chrome130',
    platform: 'browser',
    sourcemap: false,
    logLevel: 'warning',
  });
  copyFileSync(join(srcExt, 'manifest.json'), join(outExt, 'manifest.json'));
  copyFileSync(join(srcExt, 'offscreen.html'), join(outExt, 'offscreen.html'));
  return outExt;
}

if (import.meta.main) {
  const dir = await buildExtension();
  console.log(`Built extension in ${dir}`);
}
