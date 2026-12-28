// Serves the web folder to this PC only. The two headers make the page
// cross-origin isolated, which shared memory and precise timers need.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { extname, join, normalize, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };

export function serve({ port = 0, onPost } = {}) {
  const server = createServer(async (req, res) => {
    const headers = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cache-Control': 'no-cache',
    };
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (req.method === 'POST' && onPost) {
      let body = '';
      for await (const chunk of req) body += chunk;
      onPost(path, JSON.parse(body));
      res.writeHead(204, headers).end();
      return;
    }
    // /bench/* comes from the bench folder, everything else from web.
    let file;
    if (path === '/workloads.js') file = join(ROOT, 'bench', 'workloads.js');
    else if (path.startsWith('/bench/')) file = join(ROOT, 'bench', 'bin', normalize(path.slice(6)));
    else file = join(ROOT, 'web', normalize(path === '/' ? '/index.html' : path));
    if (!file.startsWith(ROOT + sep)) return void res.writeHead(403, headers).end();
    // Files are passed on piece by piece. Some are larger than 100 MB.
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return void res.writeHead(404, headers).end('not found');
    res.writeHead(200, { ...headers, 'Content-Length': info.size, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
    await pipeline(createReadStream(file), res).catch(() => res.destroy());
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
