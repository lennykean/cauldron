/**
 * A real Docker of our own, inside a container of the Docker that `tools/env.sh` selects. The
 * comparison uses two, so that Docker Compose and ours can use the same names and ports.
 */

import { execFile } from 'node:child_process';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MIRROR = process.env.CAULDRON_MIRROR ?? '127.0.0.1:5001';
/** What every test needs. */
const BASE = 'alpine:3.20';

/** Programs that health checks in the examples start. In the image that stands in for others, they do nothing. */
const CHECKS = ['curl', 'mariadb-admin', 'mongo', 'mongosh', 'mysql', 'mysqladmin', 'pg_isready', 'psql', 'rabbitmq-diagnostics', 'redis-cli'];

export class Docker {
  /** Like `DOCKER_HOST`. */
  readonly host: string;

  constructor(host: string) {
    this.host = host;
  }

  /** The JSON of an answer. Undefined if there is no such thing. */
  async get<T>(path: string): Promise<T | undefined> {
    const { status, body } = await this.#send('GET', path);
    if (status === 404) return undefined;
    if (status >= 400) throw new Error(`GET ${path}: ${body.toString()}`);
    return JSON.parse(body.toString()) as T;
  }

  async change(method: string, path: string, body?: unknown): Promise<string> {
    const answer = await this.#send(method, path, body);
    if (answer.status >= 400) throw new Error(`${method} ${path}: ${answer.body.toString()}`);
    return answer.body.toString();
  }

  /** The same, without a word if it fails. */
  async tryTo(method: string, path: string): Promise<void> {
    await this.#send(method, path);
  }

  #send(method: string, path: string, body?: unknown): Promise<{ status: number; body: Buffer }> {
    return new Promise((done, fail) => {
      const isArchive = body instanceof Uint8Array;
      const headers = { 'content-type': isArchive ? 'application/x-tar' : 'application/json' };
      const request = http.request(`${this.host.replace('tcp:', 'http:')}${path}`, { method, headers, agent: false });
      request.on('error', fail);
      request.on('response', (response) => {
        const pieces: Buffer[] = [];
        response.on('data', (piece: Buffer) => pieces.push(piece));
        response.on('error', fail);
        response.on('end', () => done({ status: response.statusCode!, body: Buffer.concat(pieces) }));
      });
      request.end(isArchive ? body : JSON.stringify(body));
    });
  }

  async hasImage(name: string): Promise<boolean> {
    return (await this.get(`/images/${name}/json`)) !== undefined;
  }

  async pull(name: string): Promise<void> {
    if (await this.hasImage(name)) return;
    const answer = await this.change('POST', `/images/create?fromImage=${encodeURIComponent(name)}`);
    const error = /"error":"[^"]*"/.exec(answer);
    if (error) throw new Error(`${name}: ${error[0]}`);
  }

  /** Removes what somebody has left of a project who was stopped in the middle. */
  async clear(project: string): Promise<void> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));
    for (const { Id } of (await this.get<{ Id: string }[]>(`/containers/json?all=1&filters=${filters}`))!) await this.tryTo('DELETE', `/containers/${Id}?force=1&v=1`);
    for (const { Id } of (await this.get<{ Id: string }[]>(`/networks?filters=${filters}`))!) await this.tryTo('DELETE', `/networks/${Id}`);
    const { Volumes } = (await this.get<{ Volumes: { Name: string }[] | null }>(`/volumes?filters=${filters}`))!;
    for (const { Name } of Volumes ?? []) await this.tryTo('DELETE', `/volumes/${Name}`);
  }

  /** Gives `name` to the image that stands in for others, unless there is a real one. */
  async pretend(name: string): Promise<void> {
    if (await this.hasImage(name)) return;
    const [, repository, tag] = /^(.*?)(?::([^:/]*))?$/.exec(name)!;
    await this.change('POST', `/images/${STAND_IN}/tag?repo=${encodeURIComponent(repository!)}&tag=${tag ?? 'latest'}`);
  }
}

/** Has a shell, does nothing until somebody stops it, and says that it is healthy. */
export const STAND_IN = 'stand-in';

/** Its ID has to be the same in both, because it is in a label. So only one of them makes it. */
async function makeStandIn(docker: Docker, others: Docker[]): Promise<void> {
  if ((await Promise.all([docker, ...others].map((docker) => docker.hasImage(STAND_IN)))).every(Boolean)) return;
  const links = CHECKS.map((name) => `ln -sf /bin/true /usr/bin/${name}`).join(' && ');
  const { Id } = JSON.parse(await docker.change('POST', '/containers/create', { Image: BASE, Cmd: ['sh', '-c', links] })) as { Id: string };
  await docker.change('POST', `/containers/${Id}/start`);
  await docker.change('POST', `/containers/${Id}/wait`);
  const entry = encodeURIComponent('ENTRYPOINT ["/bin/sh", "-c", "trap exit TERM; sleep 1000 & wait"]');
  await docker.change('POST', `/commit?container=${Id}&repo=${STAND_IN}&changes=${entry}`);
  await docker.change('DELETE', `/containers/${Id}`);
  const file = await fetch(`${docker.host.replace('tcp:', 'http:')}/images/${STAND_IN}/get`);
  const image = new Uint8Array(await file.arrayBuffer());
  await Promise.all(others.map((docker) => docker.change('POST', '/images/load', image)));
}

/**
 * Starts the Dockers with these names, or uses those that are still there. They see `folder` under
 * its own path, because projects mount files from it.
 */
export async function startDockers(names: string[], folder: string): Promise<Docker[]> {
  const mirror = (await run('docker', ['inspect', 'cauldron-mirror', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}'])).stdout.trim();
  const dockers = await Promise.all(names.map((name) => startDocker(name, folder, mirror)));
  await Promise.all(dockers.map((docker) => docker.pull(BASE)));
  await makeStandIn(dockers[0]!, dockers.slice(1));
  return dockers;
}

async function startDocker(name: string, folder: string, mirror: string): Promise<Docker> {
  const port = async () => (await run('docker', ['port', name, '2375/tcp'])).stdout.trim().split('\n')[0]!;
  let address = await port().catch(() => '');
  if (!address) {
    const container = ['--detach', '--rm', '--privileged', '--name', name, '--env', 'DOCKER_TLS_CERTDIR=', '--publish', '127.0.0.1::2375', '--volume', `${folder}:${folder}`];
    const daemon = [`--registry-mirror=http://${mirror}:5000`, `--insecure-registry=${mirror}:5000`];
    await run('docker', ['run', ...container, `${MIRROR}/library/docker:29-dind`, ...daemon]);
    address = await port();
  }
  const docker = new Docker(`tcp://${address}`);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await docker.get('/version').catch(() => undefined)) return docker;
    await sleep(500);
  }
  throw new Error(`The Docker in ${name} does not answer`);
}

export async function stopDockers(names: string[]): Promise<void> {
  await run('docker', ['rm', '--force', '--volumes', ...names]);
}
