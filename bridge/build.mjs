// Builds cauldron-bridge in Docker, because the PC needs no Rust for it.
//
//   node build.mjs            Linux and Windows programs, into dist/
//   node build.mjs linux      only Linux, which is enough for the tests
//   node build.mjs check      formatting, lints and unit tests. On Windows, the unit tests run twice:
//                             in Docker, and on the PC itself
//   node build.mjs native     only the program for this PC, into dist/. This needs Rust, and no Docker.
//                             Takes the result of another worktree if there is one
//
// Programs for macOS can only be built on a Mac. These two need Rust there, and no Docker:
//
//   node build.mjs macos        macOS and Linux programs, into dist/
//   node build.mjs check-macos  formatting, lints and unit tests

import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const IMAGE = 'cauldron-bridge-build';

function docker(...args) {
  const { status } = spawnSync('docker', args, { stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
}

/** Runs a command in the build container. */
function inContainer(command) {
  docker(
    'run', '--rm', '--name', 'cauldron-bridge-build', '--cpus', String(Math.min(4, availableParallelism())), '--memory', '4g',
    '--volume', `${here}:/src`,
    // Volumes keep downloads and compiled files between runs. They are much faster than a folder
    // on Windows.
    '--volume', 'cauldron-bridge-cargo:/usr/local/cargo/registry',
    '--volume', 'cauldron-bridge-target:/target',
    '--env', 'CARGO_TARGET_DIR=/target',
    IMAGE, 'sh', '-ec', command,
  );
}

/** The Linux target for programs that need no other files. Rust can link them on a Mac by itself. */
const MUSL = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-musl`;

/** Runs a command on this PC. */
function onThisPc(command) {
  const env = { ...process.env, CARGO_TARGET_DIR: 'target' };
  env[`CARGO_TARGET_${MUSL.toUpperCase().replaceAll('-', '_')}_LINKER`] = 'rust-lld';
  const { status } = spawnSync('sh', ['-ec', command], { cwd: here, env, stdio: 'inherit' });
  process.exitCode = status ?? 1;
}

const LINUX = `
  cargo build --release --locked --workspace
  mkdir -p dist/linux
  cp /target/release/cauldron-bridge /target/release/testclient dist/linux/`;
const WINDOWS = `
  cargo build --release --locked --workspace --target x86_64-pc-windows-gnu
  mkdir -p dist/windows
  cp /target/x86_64-pc-windows-gnu/release/cauldron-bridge.exe dist/windows/
  cp /target/x86_64-pc-windows-gnu/release/testclient.exe dist/windows/`;
const CHECK = `
  cargo fmt --all --check
  cargo clippy --workspace --all-targets --locked -- --deny warnings
  cargo clippy --workspace --locked --target x86_64-pc-windows-gnu -- --deny warnings
  cargo test --workspace --locked
  mkdir -p dist/windows
  cargo test --no-run --locked --package cauldron-bridge --target x86_64-pc-windows-gnu 2>&1 |
    sed -n 's/.*Executable.*(\\(.*\\))/\\1/p' | xargs -I{} cp {} dist/windows/unit-tests.exe`;

// "install" replaces a file, and "cp" would write into the old one. macOS remembers the signature of a
// program that has run, and then sometimes kills the new one.
const MACOS = `
  cargo build --release --locked --workspace
  cargo build --release --locked --workspace --target ${MUSL}
  mkdir -p dist/macos dist/linux
  install target/release/cauldron-bridge target/release/testclient dist/macos/
  install target/${MUSL}/release/cauldron-bridge target/${MUSL}/release/testclient dist/linux/`;
const CHECK_MACOS = `
  cargo fmt --all --check
  cargo clippy --workspace --all-targets --locked -- --deny warnings
  cargo clippy --workspace --all-targets --locked --target ${MUSL} -- --deny warnings
  cargo test --workspace --locked`;

// The page's server starts this one.
const SYSTEM = { darwin: 'macos', win32: 'windows' }[process.platform] ?? 'linux';
const PROGRAM = `cauldron-bridge${SYSTEM === 'windows' ? '.exe' : ''}`;
const NATIVE = `
  cargo build --release --locked --package cauldron-bridge -j3
  mkdir -p dist/${SYSTEM}
  install target/release/${PROGRAM} dist/${SYSTEM}/`;

const what = process.argv[2] ?? 'all';
const inDocker = { all: LINUX + WINDOWS, linux: LINUX, windows: WINDOWS, check: CHECK };
const native = { native: NATIVE, macos: MACOS, 'check-macos': CHECK_MACOS };
if (!(what in { ...inDocker, ...native })) {
  console.error(`Unknown target "${what}". Use one of: ${Object.keys({ ...inDocker, ...native }).join(', ')}`);
  process.exit(2);
}
if (what === 'native' && process.env.REUSE !== 'no') {
  const { status } = spawnSync(process.execPath, [
    `${here}../tools/reuse.ts`, `bridge-${SYSTEM}`,
    '--from', ...['src', 'client/src', 'client/Cargo.toml', 'testclient', 'Cargo.toml', 'Cargo.lock', 'build.mjs'].map((path) => `bridge/${path}`),
    '--to', `bridge/dist/${SYSTEM}/${PROGRAM}`, '--', process.execPath, ...process.argv.slice(1),
  ], { stdio: 'inherit' });
  process.exitCode = status ?? 1;
} else if (what in native) {
  onThisPc(native[what]);
} else {
  docker(
    'build', '--quiet', '--tag', IMAGE, '--build-arg', 'CAULDRON_MIRROR',
    '--file', `${here}docker/build.Dockerfile`, `${here}docker`,
  );
  inContainer(inDocker[what]);
}
if (what === 'check' && process.platform === 'win32') {
  console.log('\nThe unit tests on Windows:');
  const program = `${here}dist/windows/unit-tests.exe`;
  const { status } = spawnSync(program, { stdio: 'inherit' });
  rmSync(program, { force: true });
  process.exitCode = status ?? 1;
}
