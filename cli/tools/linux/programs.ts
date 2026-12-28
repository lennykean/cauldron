// Programs for /opt/cauldron that stay ordinary Linux programs: OpenSSH, sqlite3 and Vim. wosix does
// not have everything that they need. sqlite3, for example, shares memory with an app that writes to
// the same database. They bring their own C library, so they run in every image.
//
//   node cli/tools/linux/programs.ts
//
// prints a folder in the shape of /opt/cauldron. If something here has changed, this builds it first,
// in a container with Alpine. That needs Docker and takes about ten minutes.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { cacheDir } from '../../../tools/cache.ts';
import { writeTar } from '../archive.ts';

const ALPINE = 'library/alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e';

/** The digests are SHA-256. */
const SOURCES = {
  'https://cdn.openbsd.org/pub/OpenBSD/OpenSSH/portable/openssh-10.6p2.tar.gz': '9ae44872090cf2f06b3cf9ff147e7f16f309671340763ed2f99248398ae29d5b',
  'https://sqlite.org/2026/sqlite-amalgamation-3550000.zip': 'c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782',
  'https://github.com/vim/vim/archive/refs/tags/v9.2.1547.tar.gz': '020bc4c247fdda82c47ac18d533576b192acf126f9ed732c2fc0be59ccf7fc43',
};
const OWN = ['in-alpine.sh', 'languages.txt', 'terminfo.c'];

const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

export async function download(url: string, sha256: string): Promise<Buffer> {
  const path = join(cacheDir, 'downloads', basename(url));
  if (!existsSync(path)) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.${process.pid}`, Buffer.from(await response.arrayBuffer()));
    renameSync(`${path}.${process.pid}`, path);
  }
  const data = readFileSync(path);
  if (digest(data) !== sha256) throw new Error(`${path} is not what it was when we chose it`);
  return data;
}

/** Runs a script in Alpine. An archive goes in, and another one comes out. */
export function inAlpine(script: string, input: Buffer): Buffer {
  const context = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];
  const host = execFileSync('docker', context, { encoding: 'utf8' }).trim();
  // Docker's client starts helpers for the logins of the user, unless it has settings of its own.
  const home = mkdtempSync(join(tmpdir(), 'cauldron-docker-'));
  const env = { PATH: process.env.PATH, HOME: home, DOCKER_CONFIG: home, DOCKER_HOST: host };
  const image = `${process.env.CAULDRON_MIRROR ?? 'docker.io'}/${ALPINE}`;
  try {
    const command = ['run', '--rm', '-i', '--name', `cauldron-linux-programs-${process.pid}`, image, 'sh', '-c', script];
    return execFileSync('docker', command, { env, input, stdio: ['pipe', 'pipe', 2], maxBuffer: 1 << 28 });
  } finally {
    rmSync(home, { recursive: true });
  }
}

async function build(folder: string): Promise<void> {
  console.error('Building OpenSSH, sqlite3 and Vim in a container with Alpine');
  const downloads = await Promise.all(Object.entries(SOURCES).map(async ([url, sha256]) => ({ path: basename(url), content: await download(url, sha256) })));
  const own = OWN.map((path) => ({ path, content: readFileSync(join(import.meta.dirname, path)) }));
  const script = readFileSync(join(import.meta.dirname, 'in-alpine.sh'), 'utf8');
  const archive = inAlpine(script, writeTar([...downloads, ...own].map((file) => ({ ...file, mode: 0o644 }))));
  const unfinished = `${folder}.${process.pid}`;
  mkdirSync(unfinished, { recursive: true });
  execFileSync('tar', ['-xf', '-', '-C', unfinished], { input: archive });
  // Somebody else may have been faster.
  if (existsSync(folder)) rmSync(unfinished, { recursive: true });
  else renameSync(unfinished, folder);
}

if (import.meta.main) {
  const contents = OWN.map((file) => digest(readFileSync(join(import.meta.dirname, file))));
  const key = digest(JSON.stringify([ALPINE, SOURCES, contents])).slice(0, 16);
  const folder = join(cacheDir, 'linux-programs', key);
  if (!existsSync(folder)) await build(folder);
  console.log(folder);
}
