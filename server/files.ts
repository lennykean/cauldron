// Serves the page's files.

import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createBrotliCompress, createGzip, createZstdCompress } from 'node:zlib';

const TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webm': 'video/webm',
  '.webmanifest': 'application/manifest+json',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
};

/** Other files are compressed already, or could be. */
const COMPRESS = /^(text\/|image\/svg|application\/(json|wasm|manifest))/;
/** Below this, compressing takes longer than it saves. */
const WORTH_COMPRESSING = 1024;

/** The best first. zstd takes about 3 ms for each megabyte, so nothing has to be kept. */
const CODINGS = {
  zstd: () => createZstdCompress(),
  br: () => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
  gzip: () => createGzip({ level: 4 }),
};

/**
 * Whether a build tool put a hash of the contents in the name, as in
 * `assets/index-B7mPqX2k.js`. Such a file never changes. The hash must not look
 * like a word, or `assets/emulator-threaded.wasm` would never be updated.
 */
export function hasHash(file: string): boolean {
  const [, hash] = /(?:^|\/)assets\/(?:.*\/)?[^/]*[.-]([\w-]{8,})\.\w+$/.exec(file) ?? [];
  return hash !== undefined && /[\dA-Z]/.test(hash.slice(-8));
}

export interface FilesOptions {
  folder: string;
  /** Headers for every file. */
  headers: OutgoingHttpHeaders;
}

export class Files {
  readonly #options: FilesOptions;

  constructor(options: FilesOptions) {
    this.#options = options;
  }

  /** Returns false if there is no such file. `more` are headers that only this answer has. */
  async serve(request: IncomingMessage, response: ServerResponse, pathname: string, more: OutgoingHttpHeaders = {}): Promise<boolean> {
    const file = await this.#find(pathname);
    if (!file) return false;
    const type = TYPES[path.extname(file.path).toLowerCase()] ?? 'application/octet-stream';
    const tag = `"${file.size.toString(36)}-${Math.round(file.changed).toString(36)}"`;
    const headers: OutgoingHttpHeaders = {
      ...this.#options.headers,
      ...more,
      'content-type': type,
      // `no-cache` means that the browser keeps the file, but asks each time whether it has changed.
      'cache-control': hasHash(pathname) ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag: tag,
      vary: 'accept-encoding',
    };
    if (request.headers['if-none-match']?.split(/,\s*/).some((known) => known.replace(/^W\//, '') === tag)) {
      response.writeHead(304, headers).end();
      return true;
    }
    const range = readRange(request.headers.range, file.size);
    if (range === 'invalid') {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${file.size}` }).end();
      return true;
    }
    const coding = range || file.size < WORTH_COMPRESSING || !COMPRESS.test(type) ? null : chooseCoding(request);
    if (coding) headers['content-encoding'] = coding;
    else headers['content-length'] = range ? range.end - range.start + 1 : file.size;
    if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${file.size}`;
    else headers['accept-ranges'] = 'bytes';
    response.writeHead(range ? 206 : 200, headers);
    if (request.method === 'HEAD') return void response.end(), true;
    const content = createReadStream(file.path, { ...(range ?? {}), highWaterMark: 256 * 1024 });
    // It fails when the page goes away in the middle, and then there is nobody to tell.
    await (coding ? pipeline(content, CODINGS[coding](), response) : pipeline(content, response)).catch(() => {});
    return true;
  }

  async #find(pathname: string): Promise<{ path: string; size: number; changed: number } | null> {
    let name: string;
    try {
      name = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    // Names that start with a dot are never meant for the page.
    if (name.includes('\0') || name.includes('\\') || /(^|\/)\.(?!well-known\/)/.test(name)) return null;
    const folder = await realpath(this.#options.folder).catch(() => null);
    if (!folder) return null;
    let file = path.join(folder, name);
    let info = await stat(file).catch(() => null);
    if (info?.isDirectory()) {
      file = path.join(file, 'index.html');
      info = await stat(file).catch(() => null);
    }
    if (!info?.isFile()) return null;
    // A symlink could lead out of the folder.
    const real = await realpath(file);
    if (!real.startsWith(folder + path.sep)) return null;
    return { path: real, size: info.size, changed: info.mtimeMs };
  }
}

function chooseCoding({ headers }: IncomingMessage): keyof typeof CODINGS | null {
  const accepted = String(headers['accept-encoding'] ?? '')
    .split(',')
    .map((part) => part.trim().split(/\s*;\s*q=/))
    .filter(([, quality]) => quality === undefined || Number(quality) > 0)
    .map(([name]) => name);
  return (Object.keys(CODINGS) as (keyof typeof CODINGS)[]).find((coding) => accepted.includes(coding)) ?? null;
}

/** Reads `bytes=0-99`, `bytes=100-` or `bytes=-100`. Several ranges at once are answered with the whole file. */
function readRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? [];
  if (first === undefined || last === undefined || (!first && !last)) return null;
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return start <= end ? { start, end } : 'invalid';
}
