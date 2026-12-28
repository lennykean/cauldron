/** Removes built files and scratch folders (`npm run clean`), and with `--all` also compiled Rust code. */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './tools.ts';

const folders = ['dist', '.work', ...(process.argv.includes('--all') ? ['target'] : [])];
for (const folder of folders) rmSync(join(root, folder), { recursive: true, force: true });
