import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createServer } from 'vite';

/** Serves the workbench on a free port while the tests run, and says which Chrome they use. */
export default async function serve(): Promise<() => Promise<void>> {
  // Without `ws: false`, Vite's part in the page loads it again when its connection is cut, in the middle of a test.
  const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false, ws: false, watch: null } });
  await server.listen();
  // Previews need a name that others can be in front of.
  process.env.WORKBENCH = `http://cauldron.localhost:${(server.httpServer!.address() as AddressInfo).port}/`;
  // Playwright reads the tools as CommonJS and cannot import this one.
  process.env.CAULDRON_CHROME ??= execFileSync(process.execPath, [join(import.meta.dirname, '../../tools/chrome.ts')], { encoding: 'utf8' }).trim();
  return () => server.close();
}
