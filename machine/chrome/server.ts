// Serves the files of a page for tests and for `cli.ts run --chrome`, with the two
// headers that a page must have for shared memory.
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
};

/** A folder, or files in memory by their names. */
export type Source = string | Map<string, Uint8Array>;

/** `sources` says what is at which first part of the path: `/dist/machine.js`. */
export async function startServer(sources: Record<string, Source>, port = 0): Promise<{ url: string; close(): void }> {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost');
    const [, name, ...rest] = decodeURIComponent(pathname).split('/');
    const headers = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cache-Control': 'no-store',
    };
    const source = sources[name];
    if (source instanceof Map) {
      const file = rest.join('/');
      const bytes = source.get(file);
      if (bytes) response.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(bytes);
      else response.writeHead(404, headers).end('Not found');
      return;
    }
    const folder = normalize(source ?? '');
    const file = join(folder, ...rest);
    const info = source && file.startsWith(join(folder, sep)) ? statSync(file, { throwIfNoEntry: false }) : undefined;
    if (!info?.isFile()) {
      response.writeHead(404, headers).end('Not found');
      return;
    }
    response.writeHead(200, {
      ...headers,
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size,
    });
    createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
