// The images that the tests use. Docker in the VM runs them, and our machine gets
// their files from `.cache/rootfs`.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheFolder, rootfsFolder, testsFolder } from './paths.ts';
import { mustRun } from './processes.ts';
import type { Architecture } from './types.ts';

// The project's own virtual machine, as in tools/env.sh. Never the user's containers.
process.env.DOCKER_CONTEXT = 'colima-cauldron';
const mirror = process.env.CAULDRON_MIRROR ?? '127.0.0.1:5001';

/** Images from Docker Hub, by the names of their files. For amd64, add `-amd64` to the name. */
const fromHub: Record<string, string> = {
  alpine: 'library/alpine:latest',
  busybox: 'library/busybox:latest',
  caddy: 'library/caddy:alpine',
  debian: 'library/debian:stable-slim',
  'docker-cli': 'library/docker:cli',
  golang: 'library/golang:alpine',
  'hello-world': 'library/hello-world:latest',
  httpd: 'library/httpd:alpine',
  mariadb: 'library/mariadb:latest',
  memcached: 'library/memcached:alpine',
  mongo: 'library/mongo:latest',
  nginx: 'library/nginx:alpine',
  node: 'library/node:24-alpine',
  'node-debian': 'library/node:24-slim',
  perl: 'library/perl:slim',
  php: 'library/php:cli-alpine',
  postgres: 'library/postgres:17-alpine',
  python: 'library/python:3.13-alpine',
  'python-debian': 'library/python:3.13-slim',
  redis: 'library/redis:alpine',
  ruby: 'library/ruby:alpine',
  'traefik-whoami': 'traefik/whoami:latest',
  ubuntu: 'library/ubuntu:latest',
};

export interface Image {
  platform: Architecture;
  /** How Docker knows it. */
  reference: string;
  /** Its files are `FILE.tar` and `FILE.json` in `.cache/rootfs`. */
  file: string;
  /** Makes sure that Docker has it. */
  make(): Promise<void>;
}

/** Images that a suite makes in its own way. */
const special = new Map<string, () => Image>();

export function addImage(name: string, describe: () => Image): void {
  special.set(name, describe);
}

export const hash = (...parts: string[]): string =>
  createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 12);

/** Images that we build from `tests/images/NAME.Dockerfile`, for what no ready image has. */
const dockerfile = (name: string): string => join(testsFolder, 'images', `${name}.Dockerfile`);

/** Everything that such an image is made from: the Dockerfile, and the folders that it copies. */
function ingredients(name: string): string[] {
  const text = readFileSync(dockerfile(name), 'utf8');
  const folders = [...text.matchAll(/^COPY (?!--)(\S+) /gm)].map((line) => join(testsFolder, 'images', line[1]));
  const files = folders.flatMap((folder) =>
    readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort().map((file) => join(folder, file)),
  );
  return [text, ...files.filter((file) => statSync(file).isFile()).map((file) => `${file.slice(testsFolder.length)} ${readFileSync(file, 'utf8')}`)];
}

function describe(image: string): Image {
  const known = special.get(image);
  if (known) return known();
  const platform = image.endsWith('-amd64') ? 'amd64' : 'arm64';
  const name = image.replace(/-amd64$/, '');
  if (fromHub[name]) {
    const reference = `${mirror}/${fromHub[name]}`;
    return { platform, reference, file: image, make: () => pull(reference, platform) };
  }
  if (!existsSync(dockerfile(name))) throw new Error(`There is no image "${image}". See tests/src/images.ts.`);
  // The names contain what the image is made from, so that worktrees with different
  // versions do not get into each other's way.
  const version = hash(...ingredients(name));
  const reference = `cauldron-tests/${image}:${version}`;
  const context = join(testsFolder, 'images');
  return {
    platform,
    reference,
    file: `${image}-${version}`,
    make: () => build(reference, platform, ['-f', dockerfile(name), context]),
  };
}

async function exists(reference: string): Promise<boolean> {
  const args = ['image', 'ls', '-q', '--filter', `reference=${reference}`];
  return (await mustRun('docker', args, { limitSeconds: 60 })).trim() !== '';
}

async function pull(reference: string, platform: Architecture): Promise<void> {
  // A name can be there with the files for the other architecture only.
  if (platform === 'arm64' && (await exists(reference))) return;
  await mustRun('docker', ['pull', '-q', '--platform', `linux/${platform}`, reference], { limitSeconds: 900 });
}

/** Builds an image in the VM, unless it is there. */
export async function build(reference: string, platform: Architecture, args: string[]): Promise<void> {
  if (await exists(reference)) return;
  console.error(`Building ${reference}`);
  const all = ['build', '-q', '--platform', `linux/${platform}`, '-t', reference, ...args];
  await mustRun('docker', all, { limitSeconds: 1800 });
}

const made = new Map<string, Promise<Image>>();

/** The image, after making sure that Docker has it. */
export function getImage(name: string): Promise<Image> {
  let promise = made.get(name);
  if (!promise) {
    const image = describe(name);
    promise = image.make().then(() => image);
    made.set(name, promise);
  }
  return promise;
}

const exported = new Map<string, Promise<string>>();

/** Makes sure that the image's files are in `.cache/rootfs`. Returns the name of the files, without `.tar`. */
export function getRoot(name: string): Promise<string> {
  let promise = exported.get(name);
  if (!promise) exported.set(name, (promise = exportRoot(name)));
  return promise;
}

async function exportRoot(name: string): Promise<string> {
  const { file } = describe(name);
  if (existsSync(join(rootfsFolder, `${file}.json`))) return file;
  const { reference, platform } = await getImage(name);
  const temporary = join(cacheFolder, `${file}.${process.pid}.tar`);
  const create = ['create', '--pull', 'never', '--platform', `linux/${platform}`, reference, 'x'];
  const container = (await mustRun('docker', create, { limitSeconds: 60 })).trim();
  try {
    await mustRun('docker', ['export', '-o', temporary, container], { limitSeconds: 600 });
  } finally {
    await mustRun('docker', ['rm', container], { limitSeconds: 60 });
  }
  const inspect = ['image', 'inspect', '--platform', `linux/${platform}`, '--format', '{{json .Config}}', reference];
  const configuration = await mustRun('docker', inspect, { limitSeconds: 60 });
  renameSync(temporary, join(rootfsFolder, `${file}.tar`));
  writeFileSync(join(rootfsFolder, `${file}.json`), configuration);
  if (file !== name) linkLatest(name, file);
  return file;
}

/** Lets people use the short name: `guest-arm64` for `guest-arm64-1a2b3c`. */
function linkLatest(name: string, file: string): void {
  for (const extension of ['tar', 'json']) {
    const link = join(rootfsFolder, `${name}.${extension}`);
    rmSync(link, { force: true });
    symlinkSync(`${file}.${extension}`, link);
  }
}
