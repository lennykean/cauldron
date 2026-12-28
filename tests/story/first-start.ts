// Time to the first response from Python's HTTP server, nginx, Redis and PostgreSQL.
//
// - in a new container, where nothing is translated yet,
// - after `docker restart`, where everything that ran before is still there,
// - after `docker stop` and `docker start`. That costs more than a restart.
//
//   . tools/env.sh
//   node tests/story/first-start.ts                       all four
//   node tests/story/first-start.ts app --containers 2    Python's HTTP server, twice
//   node tests/story/first-start.ts --times 3             restarts three times
//   node tests/story/first-start.ts --folder PATH         keeps the images there for the next time
//
// The engine runs in this process, and nothing else. Its CPU time says more than the clock, but on a busy PC it
// grows too, up to twice as much for the same work. So only compare runs that took turns.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { Cauldron } from '../../core/web/cauldron.ts';
import { serve } from '../../core/web/daemon.ts';

interface Server {
  image: string;
  /** What comes after the image in `docker run`. */
  command?: string[];
  options?: string[];
  port: number;
  /** It is ready as soon as it answers to this. */
  question: string;
}

const http = (request: string): string => `${request} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;

const servers: Record<string, Server> = {
  app: {
    image: 'python:3.13-alpine',
    command: ['python', '-m', 'http.server', '8000', '--directory', '/tmp'],
    port: 8000,
    question: http('GET /'),
  },
  web: { image: 'nginx:alpine-slim', port: 80, question: http('GET /') },
  redis: { image: 'redis:7-alpine', command: ['redis-server', '--save', ''], port: 6379, question: 'PING\r\n' },
  // The question is whether it speaks TLS. While initdb runs, the port is closed.
  db: { image: 'postgres:17-alpine', options: ['-e', 'POSTGRES_HOST_AUTH_METHOD=trust'], port: 5432, question: '\0\0\0\x08\x04\xd2\x16\x2f' },
};

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    containers: { type: 'string', default: '1' },
    times: { type: 'string', default: '2' },
    folder: { type: 'string' },
    /** Seconds until it gives up. */
    patience: { type: 'string', default: '180' },
  },
});
const chosen = positionals.length ? positionals : Object.keys(servers);
for (const name of chosen) {
  if (!Object.hasOwn(servers, name)) throw new Error(`There is no "${name}", only ${Object.keys(servers).join(', ')}`);
}
const own = mkdtempSync(join(tmpdir(), 'first-start-'));
const cauldron = await Cauldron.start({ folder: options.folder ?? join(own, 'files'), parts: 'machine' });
const daemon = await serve(cauldron, { socket: join(own, 'socket') });
const environment = { ...process.env, DOCKER_HOST: daemon.url, DOCKER_CONTEXT: '' };

try {
  console.log(`load ${loadavg()[0]?.toFixed(0)}`);
  for (const name of chosen) {
    const server = servers[name];
    await docker('pull', '-q', server.image);
    console.log(`\n${name}: ${[server.image, ...(server.command ?? [])].join(' ')}`);
    for (let number = 1; number <= Number(options.containers); number++) await measureContainer(`${name}-${number}`, server);
  }
} finally {
  await daemon.close();
  cauldron.stop();
  rmSync(own, { recursive: true, force: true });
}
process.exit();

async function measureContainer(name: string, { image, command = [], options: more = [], port, question }: Server): Promise<void> {
  const outer = await freePort();
  const remove = () => docker('rm', '-f', '-v', name).catch(() => {});
  // One from a run that did not end well.
  await remove();
  try {
    await measure('new container', async () => {
      await docker('run', '-d', '--name', name, '-p', `127.0.0.1:${outer}:${port}`, ...more, image, ...command);
      await untilItAnswers(outer, question);
    });
    for (let time = 1; time <= Number(options.times); time++) {
      await measure('  restart', async () => {
        await docker('restart', '-t', '5', name);
        await untilItAnswers(outer, question);
      });
    }
    for (let time = 1; time <= Number(options.times); time++) {
      await docker('stop', '-t', '5', name);
      await measure('  stop, start', async () => {
        await docker('start', name);
        await untilItAnswers(outer, question);
      });
    }
  } catch (error) {
    process.exitCode = 1;
    const log = await docker('logs', '--tail', '5', name).catch(() => '');
    console.log(`  FAILED: ${(error as Error).message}\n${log.replace(/^/gm, '    ')}`);
  } finally {
    await remove();
  }
}

async function measure(what: string, work: () => Promise<void>): Promise<void> {
  const start = performance.now();
  const before = process.cpuUsage();
  await work();
  const { user, system } = process.cpuUsage(before);
  console.log(`  ${what.padEnd(16)}${((performance.now() - start) / 1000).toFixed(1).padStart(6)} s   CPU ${((user + system) / 1e6).toFixed(1).padStart(5)} s`);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

async function untilItAnswers(port: number, question: string): Promise<void> {
  const end = performance.now() + Number(options.patience) * 1000;
  while (!(await hasAnswer(port, question))) {
    if (performance.now() > end) throw new Error(`No answer within ${options.patience} s`);
    await sleep(50);
  }
}

function hasAnswer(port: number, question: string): Promise<boolean> {
  const socket = connect(port, '127.0.0.1');
  const answer = Promise.withResolvers<boolean>();
  socket.setTimeout(2000, () => answer.resolve(false));
  socket.once('connect', () => socket.write(question, 'latin1'));
  socket.once('data', () => answer.resolve(true));
  socket.once('close', () => answer.resolve(false));
  socket.on('error', () => answer.resolve(false));
  return answer.promise.finally(() => socket.destroy());
}

async function docker(...args: string[]): Promise<string> {
  const { stdout, stderr } = await promisify(execFile)('docker', args, { env: environment });
  // The log of a container has both.
  return (args[0] === 'logs' ? stdout + stderr : stdout).trim();
}
