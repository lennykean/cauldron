// Serves Cauldron's page, fetches images and Git repositories for it, and starts cauldron-bridge for its containers.
//
//   node server/serve.ts [folder] [options]
//
// README.md has the options, and says who can reach what.

import { existsSync } from 'node:fs';
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HostSockets } from '../machine/src/way-out-node.ts';
import { previewFile } from '../preview/files.ts';
import { BRIDGE_PATH, builtBridge, NOT_BUILT, PageBridge } from './bridge.ts';
import { Files } from './files.ts';
import { roomOnDisk } from './free-space.ts';
import { GitProxy } from './git.ts';
import { RegistryProxy } from './registry.ts';

/** The page asks for this when its own files do not load, see editor/web/index.html. */
const FRESH_PATH = '/fresh-files';
/** And for this as long as the browser could delete what people have saved, see editor/web/keep-data.ts. */
const FREE_PATH = '/room-on-disk';

/** The page asks here whether the address after its # is `ServerOptions.proxy`. */
const PROXY_PATH = '/development-proxy';

/** 2739 spells BREW on a phone keypad. A fixed port, because the browser keeps images and volumes by address. */
export const DEFAULT_PORT = 2739;
/**
 * The page's own name. Browsers lead every name that ends in `.localhost` to
 * this PC. Previews are at `PORT.cauldron.localhost`: another origin than the
 * page, but the same site, so that logins in previews work.
 */
const NAME = 'cauldron.localhost';
/** Other names under which people come here. They are sent on to `NAME`. */
const OTHER_NAMES = ['localhost', '127.0.0.1', '[::1]'];
/** Each published port has a name of its own, such as `8080.cauldron.localhost`. */
const PREVIEW_NAME = new RegExp(`^[1-9]\\d{0,4}\\.${NAME.replaceAll('.', '\\.')}$`);
/** So does each webview of the editor, because it shows what extensions want, and previews in frames. */
const WEBVIEW_NAME = new RegExp(`^webview-[0-9a-v]{1,52}\\.${NAME.replaceAll('.', '\\.')}$`);
/**
 * An app can set cookies for all names under `cauldron.localhost`. Chrome keeps up to 180 of 4 KB
 * each, and the page would not load any more if they were too much.
 */
const MAX_HEADERS = 1024 * 1024;

export interface ServerOptions {
  /** The page's files. */
  folder?: string;
  /** 0 means any free port. */
  port?: number;
  /** Private addresses that images may come from and containers may reach, such as `192.168.1.0/24`. */
  allow?: string[];
  /** The path of cauldron-bridge. Without it, containers only reach what Scry reaches. */
  bridge?: string;
  /**
   * The address of the development proxy, with its token. The page only takes this one instead of the engine: anybody can
   * write a link with another.
   */
  proxy?: string;
  /** Other pages that may fetch images and repositories here, such as a development server. */
  origins?: string[];
  /** Other addresses for registries, for example `{ 'docker.io': 'http://127.0.0.1:5001' }`. */
  mirrors?: Record<string, string>;
  /** The same for Git servers, for example `{ 'github.com': 'http://127.0.0.1:3000' }`. For tests. */
  gitServers?: Record<string, string>;
  /** The same for registries. */
  registries?: Record<string, string>;
  /** A folder on the disk that the browser uses, if that is not the one with the person's files. For tests. */
  disk?: string;
  /** Where to keep downloaded layers. */
  cache?: string;
  /** How many bytes of them. */
  cacheLimit?: number;
}

export interface CauldronServer {
  /** For example `http://cauldron.localhost:2739`. */
  readonly origin: string;
  readonly port: number;
  close(): Promise<void>;
}

const root = fileURLToPath(new URL('..', import.meta.url));

/** Shared memory only works on a page that is isolated from other sites. */
const PAGE_HEADERS: OutgoingHttpHeaders = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'credentialless',
  'cross-origin-resource-policy': 'same-origin',
  // Previews are the same site. This keeps them in another process.
  'origin-agent-cluster': '?1',
  // No other page can show this one in a frame and trick people into clicking.
  'content-security-policy': "frame-ancestors 'self'",
  // An app in a preview cannot take the keyboard while somebody types a password beside it.
  'permissions-policy': 'focus-without-user-activation=(self)',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

/**
 * Code of others, such as VS Code extensions, runs in frames that have the origin `null`. They load files of
 * this server too, and nothing in the files is secret.
 */
const FILE_HEADERS: OutgoingHttpHeaders = {
  ...PAGE_HEADERS,
  'cross-origin-resource-policy': 'cross-origin',
  'access-control-allow-origin': '*',
};

export async function startServer(options: ServerOptions = {}): Promise<CauldronServer> {
  const { origins = [], mirrors, allow, cacheLimit } = options;
  const folder = options.folder ?? path.join(root, 'editor', 'dist', 'web');
  const cache = options.cache ?? path.join(process.env.CAULDRON_MAIN ?? root, '.cache', 'registry');
  const sockets = new HostSockets({ allow });
  const registry = new RegistryProxy({ cache, cacheLimit, sockets, mirrors, places: options.registries });
  const git = new GitProxy({ sockets, servers: options.gitServers });
  const files = new Files({ folder, headers: FILE_HEADERS });
  let port = options.port ?? DEFAULT_PORT;
  let bridge: PageBridge | undefined;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const name = readHost(request, port);
    if (PREVIEW_NAME.test(name)) return servePreview(request, response, `http://${NAME}:${port}`);
    const { pathname } = new URL(request.url!, 'http://localhost');
    if (WEBVIEW_NAME.test(name)) {
      const headers = {
        'content-security-policy': `frame-ancestors 'self' http://${NAME}:${port}`,
        // A view can show the page of a server in a frame, and the machine has to know whose view it is.
        'referrer-policy': 'strict-origin',
      };
      if (pathname.startsWith('/editor/') && await files.serve(request, response, pathname, headers)) return;
      return refuse(response, 404, `There is no ${pathname} for webviews`);
    }
    // A page can point its own domain at 127.0.0.1. The Host header then still names that domain.
    if (name !== NAME && !OTHER_NAMES.includes(name)) {
      return refuse(response, 403, `This server does not answer for ${JSON.stringify(request.headers.host ?? '')}`);
    }
    const proxy = pathname.startsWith('/registry/') ? registry : pathname.startsWith('/git/') ? git : undefined;
    if (proxy) {
      const known = [...[NAME, ...OTHER_NAMES].map((name) => `http://${name}:${port}`), ...origins];
      if (!isFromPage(request, known)) return refuse(response, 403, 'Only the page itself can use this');
      if (origins.includes(request.headers.origin ?? '')) allowOrigin(request, response);
      if (request.method === 'OPTIONS') return void response.writeHead(204).end();
      return proxy.handle(request, response, `http://${request.headers.host}`);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(response, 405, 'This is only for reading');
    // The page asks before it connects, because a WebSocket does not say why it fails.
    if (pathname === BRIDGE_PATH) return void response.writeHead(bridge ? 204 : 404, { 'cache-control': 'no-store' }).end();
    // Only a yes or a no, because the token leads into a real Docker.
    if (pathname === PROXY_PATH) {
      const isOurs = options.proxy !== undefined && new URL(request.url!, 'http://localhost').searchParams.get('address') === options.proxy;
      return void response.writeHead(isOurs ? 204 : 404, { 'cache-control': 'no-store' }).end();
    }
    // After a power cut, the browser can have parts of files, and then the page does not start. This only drops its copies
    // of our files. What people have saved is `storage`, and stays.
    if (pathname === FRESH_PATH) return void response.writeHead(204, { 'clear-site-data': '"cache"', 'cache-control': 'no-store' }).end();
    if (pathname === FREE_PATH) {
      // Under any other name, somebody may have made this server public. Then its disk is not that of the browser.
      if (name !== NAME || !isFromPage(request, [`http://${NAME}:${port}`])) return refuse(response, 403, 'Only the page itself can ask for this');
      const text = JSON.stringify(await roomOnDisk(options.disk));
      return void response.writeHead(200, { ...PAGE_HEADERS, 'content-type': 'application/json', 'cache-control': 'no-store' }).end(text);
    }
    // Storage belongs to a name. People would miss their containers if they came back under another one.
    if (name !== NAME && isVisit(request)) {
      return void response.writeHead(307, { location: `http://${NAME}:${port}${request.url}`, 'cache-control': 'no-store' }).end();
    }
    if (await files.serve(request, response, pathname)) return;
    const isMissing = pathname === '/' && !existsSync(path.join(folder, 'index.html'));
    refuse(response, 404, isMissing ? 'The page is not built yet. Run "npm run build:page" in editor/' : `There is no ${pathname}`);
  };

  const listener: http.RequestListener = (request, response) => {
    handle(request, response).catch((error) => {
      console.error(error);
      if (response.headersSent) response.destroy();
      else refuse(response, 500, 'Something went wrong. The server has printed what');
    });
  };

  /** A WebSocket. Browsers let every page open one, so this only lets the page itself in. */
  const upgrade = (request: IncomingMessage, socket: Socket, first: Buffer) => {
    const isPage = readHost(request, port) === NAME && request.headers.origin === `http://${NAME}:${port}`;
    if (bridge && isPage && request.url === BRIDGE_PATH) return void bridge.passOn(request, socket, first);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
  };

  const open = async (address: string) => {
    const server = http.createServer({ maxHeaderSize: MAX_HEADERS, noDelay: true }, listener);
    server.on('upgrade', upgrade);
    await listen(server, port, address);
    port = (server.address() as AddressInfo).port;
    return server;
  };
  const servers = [await open('127.0.0.1')];
  // Browsers try ::1 first for `localhost`. Without this, another program there could answer instead.
  await open('::1').then((server) => servers.push(server), (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRNOTAVAIL' && error.code !== 'EAFNOSUPPORT') console.warn(`Port ${port} of ::1 is in use: ${error.message}`);
  });

  const origin = `http://${NAME}:${port}`;
  const close = async () => {
    registry.close();
    git.close();
    const stopped = servers.map((server) => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    await Promise.all([...stopped, bridge?.close()]);
  };
  try {
    if (options.bridge) bridge = await PageBridge.start({ program: options.bridge, origin, allow, closed: [port] });
  } catch (error) {
    await close();
    throw error;
  }
  return { origin, port, close };
}

/** The app itself is not here, but what brings it into the page is. */
function servePreview(request: IncomingMessage, response: ServerResponse, home: string): void {
  const { pathname } = new URL(request.url!, 'http://localhost');
  const { status, headers, body } = previewFile({ pathname, headers: request.headers, home });
  response.writeHead(status, headers).end(request.method === 'HEAD' ? undefined : body);
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** The name in the Host header, or an empty text if the port is not ours. */
function readHost({ headers }: IncomingMessage, port: number): string {
  const [, name = '', given = '80'] = /^(\[[\da-f:.]+\]|[^:]+)(?::(\d+))?$/i.exec(headers.host ?? '') ?? [];
  return Number(given) === port ? name.toLowerCase() : '';
}

/** Whether somebody opens a page, and does not only load something for one. */
function isVisit({ headers }: IncomingMessage): boolean {
  return headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document';
}

/** Programs on this PC do not say where they come from. They can reach registries without us. */
function isFromPage({ headers }: IncomingMessage, known: string[]): boolean {
  const { origin, 'sec-fetch-site': site, 'sec-fetch-mode': mode } = headers;
  if (mode === 'navigate') return false;
  if (origin !== undefined) return known.includes(origin);
  return site === undefined || site === 'same-origin';
}

function allowOrigin({ headers }: IncomingMessage, response: ServerResponse): void {
  response.setHeader('access-control-allow-origin', headers.origin!);
  response.setHeader('access-control-allow-methods', 'GET, HEAD, POST, PUT');
  response.setHeader('access-control-allow-headers', 'authorization, accept, content-type, content-encoding, git-protocol');
  response.setHeader('access-control-expose-headers', '*, www-authenticate, docker-content-digest, x-cauldron-moved');
  response.setHeader('vary', 'origin');
}

function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { ...PAGE_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  response.end(`${message}\n`);
}

const HELP = `Serves Cauldron's page on this PC, fetches images for it, and connects its containers with the network.

  node server/serve.ts [folder] [options]

  folder               The built page. The default is editor/dist/web
  --port PORT          The port on 127.0.0.1. The default is ${DEFAULT_PORT}
  --origin ORIGIN      Lets another page fetch images too, such as http://localhost:5173
  --mirror NAME=URL    Another address for a registry, such as docker.io=http://127.0.0.1:5001
  --allow RANGE        Lets containers reach a private address and images come from there, such as
                       192.168.1.0/24, or 127.0.0.1 for this PC. Can be used more than once
  --no-bridge          Does not start cauldron-bridge. Containers then only reach the web, and
                       published ports do not open on this PC
  --cache FOLDER       Where downloaded layers are kept. The default is .cache/registry
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: {
      bridge: { type: 'boolean', default: true },
      port: { type: 'string' },
      allow: { type: 'string', multiple: true },
      origin: { type: 'string', multiple: true },
      mirror: { type: 'string', multiple: true },
      cache: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return void process.stdout.write(HELP);
  // tools/env.sh sets this, because Docker Hub limits how much developers can download.
  const mirrors: Record<string, string> = {};
  if (process.env.CAULDRON_MIRROR) mirrors['docker.io'] = `http://${process.env.CAULDRON_MIRROR}`;
  for (const mirror of values.mirror ?? []) {
    const [, name, url] = /^([^=]+)=(https?:\/\/.+)$/.exec(mirror) ?? [];
    if (!name || !url) throw new Error(`${JSON.stringify(mirror)} should be NAME=URL`);
    mirrors[name] = url;
  }
  const bridge = values.bridge ? builtBridge() : undefined;
  if (values.bridge && !bridge) console.warn(NOT_BUILT);
  const server = await startServer({
    folder: positionals[0],
    bridge,
    port: values.port === undefined ? undefined : Number(values.port),
    allow: values.allow,
    origins: values.origin,
    mirrors,
    cache: values.cache,
  });
  console.log(`Cauldron is at ${server.origin}/`);
  const stop = () => void server.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
