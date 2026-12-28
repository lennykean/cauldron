// A static file server that sets the two headers shared memory needs. It also has the
// scripts of the machine, built from their sources, at /machine/dist/.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
};

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

const MACHINE = '/machine/dist/';

/** Builds the scripts of the machine when a page needs them. */
let machine;
async function readMachine(name) {
  machine ??= import('../../machine/build.ts').then(({ buildFiles }) => buildFiles());
  const bytes = (await machine).get(name);
  if (!bytes) throw new Error('not a part of the machine');
  return bytes;
}

export async function startServer({ root = ROOT, port = 0 } = {}) {
  const base = normalize(root).replace(/[\\/]$/, '');
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    const file = normalize(join(base, decodeURIComponent(pathname)));
    const headers = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cache-Control': 'no-store',
    };
    try {
      if (!file.startsWith(base + sep)) throw new Error('outside the folder');
      const body = await (pathname.startsWith(MACHINE) ? readMachine(pathname.slice(MACHINE.length)) : readFile(file));
      response.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
      response.end(body);
    } catch (error) {
      if (pathname.startsWith(MACHINE)) console.error(`${pathname}: ${error.message}`);
      response.writeHead(404, headers);
      response.end('Not found');
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
