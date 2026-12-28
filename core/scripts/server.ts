/** Starts the native test server directly on this PC: `npm run server -- [--port 23750] [--data dir]`. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { root, run } from './tools.ts';

const binary = join(root, 'dist', 'wci-core-server');
if (!existsSync(binary)) {
  console.error('The server is missing. Run: npm run build');
  process.exit(1);
}
run(binary, ...process.argv.slice(2));
