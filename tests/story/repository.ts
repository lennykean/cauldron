// A server for Git on this PC, so that a story can begin with the address of a repository.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';

/** The name of this server for Git in containers, which then speaks to it as to GitHub: over HTTPS, and Cauldron signs in. Nothing on the internet has a name like this. */
export const GIT_HOST = 'git.test';

export interface Repository {
  /** As containers reach it. */
  address: string;
  /** As the server of the page reaches it, for its option `gitServers`. */
  origin: string;
  /** The subjects of the commits that the server has, the newest first. */
  log(): string[];
  close(): void;
}

export interface Login {
  name: string;
  password: string;
}

/** Serves a folder as a repository with one commit. Everybody can read it, and only `writer` can push to it. */
export async function serveRepository(folder: string, name: string, writer?: Login): Promise<Repository> {
  const place = mkdtempSync(join(tmpdir(), 'cauldron-repository-'));
  cpSync(folder, place, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: place, stdio: ['ignore', 'pipe', 'inherit'] });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Begin');
  // Nobody looks at the files here.
  git('config', 'receive.denyCurrentBranch', 'ignore');
  const authorization = writer && `Basic ${Buffer.from(`${writer.name}:${writer.password}`).toString('base64')}`;

  /** Git's own program speaks the protocol. `more` are its arguments. */
  const speak = (service: string, request: IncomingMessage, response: ServerResponse, ...more: string[]) => {
    const version = request.headers['git-protocol'];
    const program = spawn('git', [service.replace('git-', ''), '--stateless-rpc', ...more, place], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, ...(typeof version === 'string' && { GIT_PROTOCOL: version }) },
    });
    // If somebody goes away in the middle, that is their business.
    program.stdin.on('error', () => {});
    const input = request.headers['content-encoding'] === 'gzip' ? request.pipe(createGunzip()) : request;
    input.pipe(program.stdin);
    program.stdout.pipe(response);
  };
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://git.test');
    const path = pathname.replace(/^\/acme\/([^/]+?)(\.git)?\//, '$1/');
    const isQuestion = path === `${name}/info/refs`;
    const service = isQuestion ? searchParams.get('service') : path.replace(`${name}/`, '');
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack') return void response.writeHead(404).end();
    if (service === 'git-receive-pack' && (!authorization || request.headers.authorization !== authorization)) {
      return void response.writeHead(401, { 'www-authenticate': 'Basic realm="Git"' }).end();
    }
    response.writeHead(200, { 'content-type': `application/x-${service}-${isQuestion ? 'advertisement' : 'result'}`, 'cache-control': 'no-store' });
    if (!isQuestion) return speak(service, request, response);
    const line = `# service=${service}\n`;
    response.write(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`);
    speak(service, request, response, '--advertise-refs');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    address: `http://host.docker.internal:${port}/acme/${name}`,
    origin: `http://127.0.0.1:${port}`,
    log: () => git('log', '--format=%s', 'main').toString().trim().split('\n'),
    close() {
      server.close();
      rmSync(place, { recursive: true, force: true });
    },
  };
}
