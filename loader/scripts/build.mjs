// Builds the tool and the test programs. Needs Docker, but installs nothing.
//   node scripts/build.mjs [tool] [programs]
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from './lib/docker.mjs';

const root = resolve(import.meta.dirname, '..');
const wanted = process.argv.slice(2);
const want = (part) => wanted.length === 0 || wanted.includes(part);

const SOURCES = [
  {
    file: 'sqlite-autoconf-3550000.tar.gz',
    url: 'https://www.sqlite.org/2026/sqlite-autoconf-3550000.tar.gz',
    sha256: '1d9c4569215c99f8e8e1c4a8aa405a89105de45bb1ce010a6bfba9dfa74049e8',
  },
  {
    file: 'zlib-1.4.tar.gz',
    url: 'https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.gz',
    sha256: '02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584',
  },
  {
    file: 'lua-5.4.9.tar.gz',
    url: 'https://www.lua.org/ftp/lua-5.4.9.tar.gz',
    sha256: '2335b6c582a52654f94612bf10d2f4672805d05329aa6568b1d8cd9e5c6fb8e6',
  },
];

async function download() {
  const dir = join(root, 'third_party');
  mkdirSync(dir, { recursive: true });
  for (const { file, url, sha256 } of SOURCES) {
    const path = join(dir, file);
    if (!existsSync(path)) {
      console.log(`downloading ${file}`);
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      writeFileSync(path, Buffer.from(await response.arrayBuffer()));
    }
    const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
    if (actual !== sha256) throw new Error(`${file} has checksum ${actual}, expected ${sha256}`);
  }
}

mkdirSync(join(root, 'build', 'programs'), { recursive: true });

if (want('tool')) {
  console.log('== loader library: tests and build');
  const options = {
    mounts: {
      '/work': root,
      '/usr/local/cargo/registry': 'cauldron-loader-cargo-registry',
      '/target': 'cauldron-loader-cargo-target',
    },
    env: { CARGO_TARGET_DIR: '/target' },
    cwd: '/work',
  };
  run('rust', 'build-tool', ['sh', '-c', `set -e
    cargo test --quiet
    cargo build --quiet --release --target wasm32-unknown-unknown
    cp /target/wasm32-unknown-unknown/release/cauldron_loader.wasm /work/build/loader.wasm`], options);
}

if (want('programs')) {
  console.log('== test programs');
  await download();
  run('wasi', 'build-programs', ['sh', '/work/programs/build.sh'], { mounts: { '/work': root } });
}

for (const dir of ['build', 'build/programs']) {
  for (const name of readdirSync(join(root, dir))) {
    const info = statSync(join(root, dir, name));
    if (info.isFile()) console.log(`${String(info.size).padStart(9)}  ${dir}/${name}`);
  }
}
