// Apps for the tests. They do what real ones do, as directly as possible.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';

export interface App {
  /** The real port. The tests publish it as another one. */
  port: number;
  /** The requests so far. */
  requests: { method: string; url: string; headers: IncomingMessage['headers'] }[];
  /** Connections that are open now. */
  open: Set<Socket>;
  webSockets: Set<WebSocket>;
  close(): void;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

/** Some servers take longer addresses than ours. */
const MAX_HEADERS = 2 << 20;

export async function startApp(handle: Handler, port = 0): Promise<App> {
  const requests: App['requests'] = [];
  const open = new Set<Socket>();
  const server = http.createServer({ maxHeaderSize: MAX_HEADERS }, (request, response) => {
    requests.push({ method: request.method!, url: request.url!, headers: request.headers });
    Promise.resolve(handle(request, response)).catch((error) => {
      console.error(error);
      response.destroy();
    });
  });
  server.on('connection', (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  const sockets = new WebSocketServer({ server, path: '/echo', handleProtocols: (protocols) => [...protocols][0]! });
  sockets.on('connection', (socket, request) => {
    requests.push({ method: 'WEBSOCKET', url: request.url!, headers: request.headers });
    socket.on('message', (data, isBinary) => {
      const text = data.toString();
      if (text === 'end') socket.close(4000, 'as you wish');
      else if (text === 'break') socket.terminate();
      else socket.send(data, { binary: isBinary });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    open,
    webSockets: sockets.clients,
    close: () => {
      server.close();
      for (const socket of open) socket.destroy();
    },
  };
}

const PAGE = (title: string, body = '') =>
  `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="/style.css"><script src="/app.js"></script></head><body>${body}</body></html>`;

const read = async (request: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

const cookiesOf = (request: IncomingMessage) =>
  Object.fromEntries((request.headers.cookie ?? '').split('; ').filter(Boolean).map((pair) => pair.split(/=(.*)/s).slice(0, 2)));

/** The app at localhost:8080. */
export const mainApp: Handler = async (request, response) => {
  const url = new URL(request.url!, 'http://localhost');
  const html = (body: string, headers: Record<string, string | string[]> = {}) =>
    void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);
  const json = (value: unknown, headers: Record<string, string | string[]> = {}) =>
    void response.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
  const go = (location: string, headers: Record<string, string | string[]> = {}) => void response.writeHead(302, { location, ...headers }).end();
  switch (url.pathname) {
    case '/':
      return html(PAGE('Main page', '<h1>Hello from a container</h1><a id="next" href="/second">Second</a>'));
    case '/second':
      return html(PAGE('Second page', '<h1>Second</h1>'));
    case '/style.css':
      return void response.writeHead(200, { 'content-type': 'text/css' }).end('h1 { color: rgb(1, 2, 3) }');
    case '/app.js':
      return void response.writeHead(200, { 'content-type': 'text/javascript' }).end(
        'window.app = { worker: "serviceWorker" in navigator, socket: WebSocket.name, ours: [...document.scripts].filter((script) => script.src.includes("/.cauldron/")).length };',
      );
    case '/request':
      return json({ method: request.method, headers: request.headers, raw: request.rawHeaders });
    case '/login':
      if (request.method !== 'POST') return html(PAGE('Login', '<form method="post"><input name="user" value="baba"><button>Log in</button></form>'));
      return go('http://localhost:8080/account', { 'set-cookie': [`session=${(await read(request)).toString().slice(5)}; HttpOnly; Path=/; SameSite=Lax`, 'theme=dark; Path=/'] });
    case '/account':
      return cookiesOf(request).session ? html(PAGE('Account', `<p id="user">${cookiesOf(request).session}</p>`)) : go('/login');
    case '/logout':
      return go('/', { 'set-cookie': 'session=; Path=/; Max-Age=0' });
    case '/late':
      await sleep(1500);
      return html(PAGE('Late'));
    case '/silent':
      return html(PAGE('Silent', '<form method="post" action="/cookies"><button>go</button></form><a href="/cookies">look</a>'), { 'referrer-policy': 'no-referrer' });
    case '/cookies':
      return json(cookiesOf(request), url.search ? { 'set-cookie': url.searchParams.getAll('set') } : {});
    case '/upload': {
      const hash = createHash('sha256');
      let size = 0;
      for await (const part of request) {
        hash.update(part);
        size += part.length;
      }
      return json({ size, hash: hash.digest('hex'), length: request.headers['content-length'] });
    }
    case '/events': {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (let i = 1; !response.destroyed; i++) {
        await new Promise((resolve) => response.write(`id: ${i}\ndata: ${i} ${Date.now()}\n\n`, resolve));
        if (`${i}` === url.searchParams.get('break')) return void response.destroy();
        await sleep(Number(url.searchParams.get('every') ?? 100));
      }
      return;
    }
    case '/large': {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      const piece = Buffer.alloc(1 << 20, 7);
      const closed = once(response, 'close');
      for (let i = 0; i < Number(url.searchParams.get('mb')) && !response.destroyed; i++) {
        if (!response.write(piece)) await Promise.race([once(response, 'drain'), closed]);
      }
      return void response.end();
    }
    case '/gzip':
      return void response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync(PAGE('Compressed', '<h1>Small</h1>')));
    case '/nonce':
      return html(PAGE('Nonce').replace('<script', '<script nonce="abc"'), { 'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'nonce-abc' 'strict-dynamic'" });
    case '/strict':
      return html('<!doctype html><html><head><title>Strict</title></head><body><h1>Strict</h1></body></html>', {
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'; upgrade-insecure-requests",
        'x-frame-options': 'DENY',
        'cross-origin-resource-policy': 'same-origin',
      });
    case '/download':
      return void response.writeHead(200, { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="report.html"' }).end('<html><head></head>report');
    case '/slow':
      await sleep(Number(url.searchParams.get('ms')));
      return json({ slow: true });
    case '/missing':
      return void response.writeHead(404, { 'content-type': 'text/html' }).end(PAGE('Not found'));
    case '/redirect':
      return go(url.searchParams.get('to')!);
    case '/absolute':
      return html(PAGE('Links', `<a id="own" href="http://localhost:8080/second">own</a>
        <a id="other" href="http://localhost:3000/hello">other port</a>
        <a id="tab" href="http://127.0.0.1:8080/second" target="_blank">new tab</a>
        <a id="outside" href="http://localhost:9999/">somewhere else</a>
        <img id="image" src="http://localhost:3000/dot.svg"><form action="http://localhost:8080/login" method="post"><input name="user" value="yaga"><button>go</button></form>`));
    default:
      return void response.writeHead(404).end();
  }
};

/** The API at localhost:3000. Pages of other apps may use `/api`, but not `/private`. */
export const otherApp: Handler = async (request, response) => {
  const allow = { 'access-control-allow-origin': request.headers.origin ?? '*', 'access-control-allow-credentials': 'true' };
  if (request.url === '/private') return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"secret":true}');
  if (request.url === '/api' && request.method === 'OPTIONS') {
    return void response.writeHead(204, { ...allow, 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': 'content-type' }).end();
  }
  if (request.url === '/dot.svg') return void response.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="17" height="19"/>');
  if (request.url === '/api') {
    return void response.writeHead(200, { ...allow, 'content-type': 'application/json' })
      .end(JSON.stringify({ origin: request.headers.origin, site: request.headers['sec-fetch-site'], cookies: cookiesOf(request), body: (await read(request)).toString() }));
  }
  response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE('Other app', '<h1>Port 3000</h1>'));
};

/** Another website, with a link and a form to `?to=`. At `/silent`, it does not say where they come from. */
export const website: Handler = (request, response) => {
  const { pathname, searchParams } = new URL(request.url!, 'http://localhost');
  const to = searchParams.get('to') ?? '';
  const policy = pathname === '/silent' ? { 'referrer-policy': 'no-referrer' } : {};
  response.writeHead(200, { 'content-type': 'text/html', ...policy }).end(`<!doctype html><title>Website</title>
    <a href="${to}">link</a><form method="post" action="${to}"><button>form</button></form>`);
};
