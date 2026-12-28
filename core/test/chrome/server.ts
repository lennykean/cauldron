/** Serves the tests to Chrome. TypeScript files lose their types on the way, as in Node. */

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';

const root = join(import.meta.dirname, '../../..');
/** Nothing else is served. */
const folders = ['core/dist/stand-ins', 'core/dist/web', 'core/test', 'core/web', 'extension/api-client/src', 'machine/src'].map((folder) => normalize(join(root, folder)) + sep);

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};

/** Workers do not know import maps, so the server looks up the name itself. */
const forBrowser = (source: string) => stripTypeScriptTypes(source).replaceAll("'#platform'", "'/core/web/platform-browser.ts'");

export async function startFileServer(): Promise<{ address: string; close(): void }> {
  const server = createServer(async ({ url = '' }, response) => {
    const path = normalize(join(root, decodeURIComponent(new URL(url, 'http://x').pathname)));
    try {
      if (!folders.some((folder) => path.startsWith(folder))) throw new Error('This folder is not served');
      const contents = await readFile(path);
      const body = extname(path) === '.ts' ? forBrowser(contents.toString()) : contents;
      response.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
    } catch (error) {
      response.writeHead(404).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
