// A Git server for tests, on 127.0.0.1 and in front of Git's own `git http-backend`. Like GitHub, it wants a login
// for everything, and says who has done what.
//
// Nothing of the user's own Git gets in here: no settings and no logins.

import { execFile, spawn } from 'node:child_process';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

export interface GitServer {
  /** For example `http://127.0.0.1:5123`. */
  origin: string;
  /** Such as `GET /acme/shop.git/info/refs?service=git-upload-pack ada`. */
  requests: string[];
  /** Makes an empty repository, such as `acme/shop.git`. */
  create(name: string): Promise<void>;
  /** The newest commits of a repository, one line for each. */
  log(name: string): Promise<string>;
  close(): void;
}

export interface GitServerOptions {
  /** An empty folder. */
  folder: string;
  /** Names and passwords. */
  accounts?: Record<string, string>;
  realm?: string;
  /** Everybody can read everything. */
  isPublic?: boolean;
  /** Who may see a repository. Without this, everybody with an account may do everything. */
  mayUse?(account: string, name: string): boolean;
}

/**
 * Keeps Git in this PC: tests use names such as github.com, and must never reach the real one. HTTPS and SSH
 * are off, and HTTP to anything but 127.0.0.1 ends at a closed port. A test can set `http_proxy` to its own place.
 */
const STAY_HERE = { GIT_ALLOW_PROTOCOL: 'file:http', http_proxy: 'http://127.0.0.1:1', no_proxy: '127.0.0.1' };

/** Runs Git without any settings of the user or of the PC, without asking anybody, and without the internet. */
export async function git(folder: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const own = {
    PATH: process.env.PATH!, HOME: folder, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com',
  };
  const { stdout } = await promisify(execFile)('git', args, { cwd: folder, env: { ...own, ...STAY_HERE, ...env }, maxBuffer: 1 << 24 });
  return stdout;
}

/** The program that does the work, or undefined if this PC does not have it. */
const backend = await promisify(execFile)('git', ['--exec-path']).then(({ stdout }) => path.join(stdout.trim(), 'git-http-backend'), () => undefined);
export const canServe = backend !== undefined && await promisify(execFile)(backend, { env: {} }).then(() => true, ({ code }) => typeof code === 'number');

export async function startGitServer({ folder, accounts = { ada: 'token-1' }, realm = 'GitHub', isPublic = false, mayUse = () => true }: GitServerOptions): Promise<GitServer> {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    const [account = '', password = ''] = Buffer.from(request.headers.authorization?.replace(/^Basic /i, '') ?? '', 'base64').toString().split(':');
    const isKnown = account in accounts && accounts[account] === password;
    requests.push(`${request.method} ${request.url} ${isKnown ? account : 'nobody'}`);
    const refuse = (status: number, text: string, headers = {}) => {
      request.resume();
      response.writeHead(status, { 'content-type': 'text/plain', ...headers }).end(text);
    };
    const name = /^\/(.+?)(?:\/info\/refs|\/git-(?:upload|receive)-pack)$/.exec(url.pathname)?.[1] ?? '';
    const isRead = !request.url!.includes('receive-pack');
    if (!isKnown && !(isPublic && isRead)) return refuse(401, 'Log in first\n', { 'www-authenticate': `Basic realm="${realm}"` });
    if (isKnown && !mayUse(account, name)) return refuse(404, 'Repository not found.\n');
    serve(folder, url, account, request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    create: async (name) => void (await git(folder, ['init', '--quiet', '--bare', '--initial-branch=main', name])),
    log: (name) => git(path.join(folder, name), ['log', '--format=%s', '--all']),
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Speaks CGI with Git's own program. */
function serve(folder: string, url: URL, account: string, request: IncomingMessage, response: ServerResponse): void {
  const { headers } = request;
  const env = {
    PATH: process.env.PATH!, HOME: folder, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_PROJECT_ROOT: folder, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
    REQUEST_METHOD: request.method!, REMOTE_USER: account, REMOTE_ADDR: '127.0.0.1',
    CONTENT_TYPE: headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: headers['content-encoding'] ?? '',
    GIT_PROTOCOL: String(headers['git-protocol'] ?? ''),
  };
  const program = spawn(backend!, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  request.pipe(program.stdin);
  program.stdin.on('error', () => {});
  let head = Buffer.alloc(0);
  program.stdout.on('data', (piece: Buffer) => {
    if (response.headersSent) return void response.write(piece);
    head = Buffer.concat([head, piece]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return;
    const lines = head.toString('latin1', 0, end).split('\r\n').map((line) => line.split(/: ?(.*)/s) as [string, string]);
    const status = Number(lines.find(([name]) => name === 'Status')?.[1].slice(0, 3) ?? 200);
    response.writeHead(status, Object.fromEntries(lines.filter(([name]) => name !== 'Status')));
    response.write(head.subarray(end + 4));
  });
  program.on('close', () => response.end());
}
