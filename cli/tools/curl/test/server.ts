// A web server on this PC for the tests of curl and git, with and without TLS. It has a few
// addresses that show what a client sent, and git repositories behind `git http-backend`.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { SITE } from './bridge-off.ts';

/** What containers call this PC. */
export const HOST = 'host.docker.internal';
export const USER = 'somebody';
export const PASSWORD = 'pass word:ü';

export interface TestServer {
  http: number;
  https: number;
  /** A server whose certificate is from somebody that nobody trusts. */
  untrusted: number;
  /** The certificate that signed the one of the server. */
  authority: string;
  /** Where the repositories are. */
  repositories: string;
  /** Each request, such as `GET /hello`, or `POST /upload in pieces`. */
  requests: string[];
  close(): void;
}

/** Makes a certificate for this PC, and the one that signed it. */
function makeCertificate(folder: string, name: string): { key: string; cert: string; authority: string } {
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'] });
  const file = (kind: string) => join(folder, `${name}-${kind}`);
  writeFileSync(file('extensions'), `subjectAltName=DNS:${HOST},DNS:${SITE}\nbasicConstraints=CA:FALSE\n`);
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=Test authority ${name}`, '-keyout', file('ca.key'), '-out', file('ca.pem'));
  openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', file('key.pem'));
  openssl('req', '-new', '-key', file('key.pem'), '-subj', `/CN=${HOST}`, '-out', file('request'));
  openssl('x509', '-req', '-in', file('request'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'), '-CAcreateserial', '-days', '2',
    '-extfile', file('extensions'), '-out', file('cert.pem'));
  const read = (kind: string) => readFileSync(file(kind), 'utf8');
  return { key: read('key.pem'), cert: read('cert.pem'), authority: read('ca.pem') };
}

const isAllowed = ({ headers }: IncomingMessage) =>
  headers.authorization === `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

function refuse(response: ServerResponse): void {
  response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }).end('Who are you?\n');
}

/** Passes a request on to `git http-backend`. */
function runGit(repositories: string, request: IncomingMessage, response: ServerResponse, path: string, query: string): void {
  const { headers, method } = request;
  const child = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH, HOME: repositories, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROJECT_ROOT: repositories, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: method,
      CONTENT_TYPE: headers['content-type'] ?? '', CONTENT_LENGTH: headers['content-length'] ?? '',
      HTTP_CONTENT_ENCODING: headers['content-encoding'] ?? '', GIT_PROTOCOL: String(headers['git-protocol'] ?? ''),
      ...(isAllowed(request) && { REMOTE_USER: USER }),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  request.pipe(child.stdin);
  child.stdin.on('error', () => {}); // It does not always read everything.
  let head: Buffer | null = Buffer.alloc(0);
  child.stdout.on('data', (data: Buffer) => {
    if (!head) return void response.write(data);
    head = Buffer.concat([head, data]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return;
    const fields = head.subarray(0, end).toString('latin1').split('\r\n').map((line) => line.split(/: (.*)/s).slice(0, 2) as [string, string]);
    const status = fields.find(([name]) => name.toLowerCase() === 'status');
    response.writeHead(status ? parseInt(status[1], 10) : 200, fields.filter((field) => field !== status).flat());
    response.write(head.subarray(end + 4));
    head = null;
  });
  child.stdout.on('end', () => response.end());
}

export async function startServer(): Promise<TestServer> {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-git-server-'));
  const repositories = join(folder, 'repositories');
  mkdirSync(repositories);
  const requests: string[] = [];
  const ports = { http: 0, https: 0, untrusted: 0 };

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url!, `http://${HOST}`);
    const path = decodeURIComponent(url.pathname);
    const [name] = request.headers.host!.split(':'); // As the client calls us.
    requests.push(`${request.method} ${request.url}${request.headers['transfer-encoding'] ? ' in pieces' : ''}`);
    if (path.startsWith('/git/')) return runGit(repositories, request, response, path.slice(4), url.search.slice(1));
    if (path.startsWith('/files/')) {
      const file = join(repositories, path.slice(7));
      return void (existsSync(file) && statSync(file).isFile() ? response.end(readFileSync(file)) : response.writeHead(404).end());
    }
    if (path.startsWith('/moved/')) {
      const target = `https://${name}:${ports.https}/git/${path.slice(7)}${url.search}`;
      return void response.writeHead(301, { Location: target }).end();
    }
    if (path.startsWith('/private/')) {
      return isAllowed(request) ? runGit(repositories, request, response, path.slice(8), url.search.slice(1)) : refuse(response);
    }
    switch (path) {
      case '/hello':
        return void response.end('Hello\n');
      case '/headers':
        return void response.end(`${JSON.stringify(request.headers, null, 1)}\n`);
      case '/redirect':
        return void response.writeHead(302, { Location: '/hello' }).end();
      case '/elsewhere':
        return void response.writeHead(302, { Location: `https://${name}:${ports.https}/headers` }).end();
      case '/loop':
        return void response.writeHead(302, { Location: '/loop' }).end();
      case '/auth':
        return isAllowed(request) ? void response.end('Welcome\n') : refuse(response);
      case '/gzip':
        return void response.writeHead(200, { 'Content-Encoding': 'gzip' }).end(gzipSync('Hello, packed\n'));
      case '/cookie':
        return void response.writeHead(200, { 'Set-Cookie': 'taste=good; Path=/' }).end(`${request.headers.cookie ?? 'no cookie'}\n`);
      case '/upload': {
        const data = await buffer(request);
        const digest = createHash('sha256').update(data).digest('hex');
        const way = request.headers['transfer-encoding'] ?? 'known length';
        return void response.end(`${request.method} ${data.length} bytes, ${way}, ${request.headers['content-type'] ?? 'no type'}, ${digest}\n`);
      }
      case '/large': {
        // 20 MB that nobody can guess, but that are always the same.
        const block = createHash('sha512').update('large').digest();
        for (let sent = 0; sent < 20e6; sent += 64 * 1024) {
          if (!response.write(Buffer.alloc(64 * 1024, block))) await new Promise((resolve) => response.once('drain', resolve));
        }
        return void response.end();
      }
      default:
        return void response.writeHead(404).end('Not here\n');
    }
  };

  const listener = (request: IncomingMessage, response: ServerResponse) => {
    answer(request, response).catch((error) => response.destroy(error));
  };
  const trusted = makeCertificate(folder, 'trusted');
  const servers = {
    http: http.createServer(listener),
    https: https.createServer(trusted, listener),
    untrusted: https.createServer(makeCertificate(folder, 'untrusted'), listener),
  };
  for (const [name, server] of Object.entries(servers)) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    ports[name as keyof typeof ports] = (server.address() as AddressInfo).port;
  }
  return {
    ...ports,
    authority: trusted.authority,
    repositories,
    requests,
    close() {
      for (const server of Object.values(servers)) {
        server.close();
        server.closeAllConnections();
      }
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
