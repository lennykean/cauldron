// Gets the programs for Linux that come with the page, such as language servers and debuggers. Each is one static file, so
// it runs in every image, and a container needs nothing for it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { cacheDir } from '../../tools/cache.ts';

const cache = join(cacheDir, 'languages');

/** Builds programs for Linux on every computer. */
const go = {
  version: 'go1.27.5',
  checksums: {
    'darwin-arm64': 'fc3e42ad253316ca380b8c79650e5949a2070035240bcba14020400eef19d2b0',
    'darwin-x64': '830cfc7aa9cac957f03908131bee2a0e0e5d5b22f1596e2b5dcdd8740e1ee597',
    'linux-arm64': '6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb',
    'linux-x64': '174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91',
  } as Record<string, string>,
};

export interface GoSource {
  /** On the command line, it is this. */
  name: string;
  /** With the licence. */
  module: string;
  version: string;
  /** Of the program in the module, if it is not the module itself. */
  folder?: string;
}

/** Returns the folder with `NAME.gz` and `LICENSE`. Go itself checks that it is the right source. */
export const buildGo = ({ name, module, version, folder = '' }: GoSource) =>
  once(`${name}-${version}-${go.version}`, async (target) => {
    console.error(`Building ${name}`);
    const path = join(cache, 'go-path');
    const env = { ...process.env, GOPATH: path, GOTOOLCHAIN: 'local', GOFLAGS: '-trimpath', CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'arm64' };
    execFileSync(join(await getGo(), 'go/bin/go'), ['install', '-ldflags=-s -w', `${module}${folder}@${version}`], { env, stdio: ['ignore', 2, 2] });
    // Go puts programs for its own system into the folder above.
    const program = [join(path, `bin/linux_arm64/${name}`), join(path, 'bin', name)].find(existsSync)!;
    pack(program, join(target, `${name}.gz`));
    writeFileSync(join(target, 'LICENSE'), readFileSync(join(path, 'pkg/mod', `${module}@${version}`, 'LICENSE')));
  });

const getGo = () =>
  once(go.version, async (folder) => {
    const system = `${process.platform}-${process.arch}`;
    const checksum = go.checksums[system];
    if (!checksum) throw new Error(`There is no Go for ${system} in linux-programs.ts`);
    unpack(await download(`https://go.dev/dl/${go.version}.${system.replace('x64', 'amd64')}.tar.gz`, checksum), folder);
  });

/** Makes a folder in the cache, if it is not there. */
export async function once(name: string, make: (folder: string) => Promise<void>): Promise<string> {
  const folder = join(cache, 'servers', name);
  if (existsSync(folder)) return folder;
  const unfinished = `${folder}.${process.pid}`;
  mkdirSync(unfinished, { recursive: true });
  try {
    await make(unfinished);
    // Another build can have been faster.
    if (!existsSync(folder)) renameSync(unfinished, folder);
  } finally {
    rmSync(unfinished, { recursive: true, force: true });
  }
  return folder;
}

export async function download(address: string, checksum: string): Promise<string> {
  const path = join(cache, 'downloads', basename(address));
  if (!existsSync(path)) {
    const response = await fetch(address);
    if (!response.ok) throw new Error(`${response.status} ${response.url}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.${process.pid}`, new Uint8Array(await response.arrayBuffer()));
    renameSync(`${path}.${process.pid}`, path);
  }
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== checksum) throw new Error(`${path} does not have the right checksum`);
  return path;
}

export function unpack(archive: string, folder: string): void {
  mkdirSync(folder, { recursive: true });
  // A wheel is a zip file. The `tar` of Linux does not know those.
  if (archive.endsWith('.whl') && process.platform === 'linux') execFileSync('unzip', ['-q', archive, '-d', folder]);
  else execFileSync('tar', ['-xf', archive, '-C', folder]);
}

export const pack = (program: string, file: string) => writeFileSync(file, gzipSync(readFileSync(program), { level: 9 }));
