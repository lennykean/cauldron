// Builds the two workers. Both are classic scripts, because VS Code only starts such ones for extensions.

import { join } from 'node:path';
import { rolldown, type InputOptions } from 'rolldown';
import { nodeApi } from '../node-api/bundle.ts';

/** `files-worker.js` reads the files of a container, and each program runs in a `node-worker.js`. */
export async function buildWorkers(folder: string, { minify = true }: { minify?: boolean } = {}): Promise<void> {
  const workers: [name: string, options: InputOptions][] = [
    ['files-worker.js', { input: join(import.meta.dirname, '../sync-files/src/worker.ts'), platform: 'browser' }],
    ['node-worker.js', { input: join(import.meta.dirname, 'src/worker.ts'), ...nodeApi() }],
  ];
  for (const [name, options] of workers) {
    await using build = await rolldown(options);
    await build.write({ file: join(folder, name), format: 'iife', minify, codeSplitting: false });
  }
}
