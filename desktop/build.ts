/**
 * Builds the views for the webviews of the container tools: one script and one style sheet, with the
 * fonts inside. Webviews can then load them from anywhere, without rules for more files.
 *
 *   node build.ts <output folder>
 */

import { resolve } from 'node:path';
import { build } from 'vite';

export async function buildViews(folder: string): Promise<void> {
  await build({
    root: import.meta.dirname,
    configFile: resolve(import.meta.dirname, 'vite.config.ts'),
    logLevel: 'warn',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      outDir: resolve(folder),
      emptyOutDir: false,
      copyPublicDir: false,
      assetsInlineLimit: 1e6,
      cssCodeSplit: false,
      lib: { entry: resolve(import.meta.dirname, 'src/webview.tsx'), formats: ['iife'], name: 'views', fileName: () => 'views.js', cssFileName: 'views' },
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const folder = process.argv[2];
  if (!folder) throw new Error('Usage: node build.ts <output folder>');
  await buildViews(folder);
}
