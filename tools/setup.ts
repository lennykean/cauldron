// Downloads the compilers that the builds need, unless they are there already: Rust, Binaryen, wasm-bindgen,
// and clang for wasm. They go into .cache of the main folder, and nothing else on the PC changes.
//
//   node tools/setup.ts
//
// tools/env.sh puts them in PATH. tools/build.sh runs this first.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cacheDir } from './cache.ts';

/** An archive with a single folder in it. */
interface Archive {
  address: string;
  sha256: string;
}

interface Tool {
  /** Its folder in .cache/tools. The programs are in `bin` there. */
  name: string;
  /** One of its programs, and what that says about its version. */
  check: [program: string, version: string];
  /** Only these programs of the archive, as links. The others have the names of programs that the PC has too. */
  only?: string[];
  /** This does the same, if the PC has it. */
  instead?: string;
  archives: Record<string, Archive>;
}

/** As in tools/env.sh. */
const RUST = '1.100.1';
const RUSTUP = '1.29.4';
const GITHUB = 'https://github.com';
const binaryen = (system: string) => `${GITHUB}/WebAssembly/binaryen/releases/download/version_134.a/binaryen-version_134.a-${system}.tar.gz`;
const bindgen = (system: string) => `${GITHUB}/wasm-bindgen/wasm-bindgen/releases/download/0.2.130/wasm-bindgen-0.2.130-${system}.tar.gz`;
const wasiSdk = (system: string) => `${GITHUB}/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/wasi-sdk-35.0-${system}.tar.gz`;

// The checksums are those that GitHub shows for each file.
const tools: Tool[] = [
  {
    name: 'binaryen',
    check: ['wasm-opt', 'version 134'],
    archives: {
      'darwin-arm64': { address: binaryen('arm64-macos'), sha256: '59b85a599916ea2956cf2cd83d7daf26911b3aa695c2102bb1daf39b818d732c' },
      'darwin-x64': { address: binaryen('x86_64-macos'), sha256: 'd79456af91d338282f04bce729445c84da569442b91fb1f0eab2c94175ed99ac' },
      'linux-arm64': { address: binaryen('aarch64-linux'), sha256: '9dee1c7735f4aaff2a18bd62b6087147f49dff66e709de436ffa7560a208c4df' },
      'linux-x64': { address: binaryen('x86_64-linux'), sha256: '1d36402f83ccef82f7d53ed5cc4a1f55b73b4e9e141e469397cdcdc33d46f6dd' },
    },
  },
  {
    // The crate `wasm-bindgen` has to have the same version, see core/Cargo.toml and images/Cargo.toml.
    name: 'wasm-bindgen',
    check: ['wasm-bindgen', '0.2.130'],
    archives: {
      'darwin-arm64': { address: bindgen('aarch64-apple-darwin'), sha256: 'b90ddb9357f584b1af897d58ad77e4cce2b48fc17e2a967bc249a87f72809444' },
      'darwin-x64': { address: bindgen('x86_64-apple-darwin'), sha256: 'eb209c115b7cb95832423c1aa3f4d06d6c53f63ef74fc4b6fb79ef0b2eea5f10' },
      'linux-arm64': { address: bindgen('aarch64-unknown-linux-musl'), sha256: '99ffc93ce80081b91632e2b539b782821a8f3439ab0fddc645287462b2f55d3d' },
      'linux-x64': { address: bindgen('x86_64-unknown-linux-musl'), sha256: '9687f3bb551b9f66f37ed32a40d7913a00f7962db653054e56857bc306c3227f' },
    },
  },
  {
    // The clang of macOS knows no wasm.
    name: 'clang',
    check: ['clang', 'clang version'],
    only: ['clang', 'llvm-ar', 'llvm-nm', 'llvm-ranlib'],
    instead: '/opt/homebrew/opt/llvm/bin/clang',
    archives: {
      'darwin-arm64': { address: wasiSdk('arm64-macos'), sha256: '257b6c4cf1fa06006418c59e7c53a5ccf7d7020a8f18698ddef5550c17db3109' },
      'darwin-x64': { address: wasiSdk('x86_64-macos'), sha256: '6499bc021cfe4d9130505ea54e3fa2334c994db8839051fb400eefbbe55f3b52' },
      'linux-arm64': { address: wasiSdk('arm64-linux'), sha256: '9f80f1cf1a9fcbcd205a9ac1f0a73b3e979b1f21a91838969429a4fd6401c76d' },
      'linux-x64': { address: wasiSdk('x86_64-linux'), sha256: '92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72' },
    },
  },
];

/** The programs that install Rust. */
const rustup: Record<string, { triple: string; sha256: string }> = {
  'darwin-arm64': { triple: 'aarch64-apple-darwin', sha256: '217d1f3386b158fa54c14e234bf59b060abfb955d511e2603e94ace0467796f8' },
  'darwin-x64': { triple: 'x86_64-apple-darwin', sha256: 'f97e49b1b02ec47930267463c8f1167971e1cef8b664ef98eabb891cdd420d40' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-gnu', sha256: '62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125' },
  'linux-x64': { triple: 'x86_64-unknown-linux-gnu', sha256: 'dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13' },
};

const system = `${process.platform}-${process.arch}`;
const folder = path.join(cacheDir, 'tools');

async function download({ address, sha256 }: Archive, file: string): Promise<void> {
  console.log(`Downloading ${path.basename(address)}`);
  const response = await fetch(address);
  if (!response.ok) throw new Error(`${address} answers ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const sum = createHash('sha256').update(content).digest('hex');
  if (sum !== sha256) throw new Error(`${address} has changed. Its SHA-256 should be ${sha256}, and it is ${sum}`);
  writeFileSync(file, content);
}

/** What a program says about its version, or nothing if it is not there. */
function versionOf(program: string): string {
  const { stdout } = spawnSync(program, ['--version'], { encoding: 'utf8' });
  return stdout ?? '';
}

async function getTool({ name, check: [program, version], only, instead, archives }: Tool, work: string): Promise<void> {
  const home = path.join(folder, name);
  if (instead && existsSync(instead)) return;
  if (versionOf(path.join(home, 'bin', program)).includes(version)) return;
  const archive = archives[system]!;
  const [file, unpacked, bin] = [path.join(work, `${name}.tar.gz`), path.join(work, name), path.join(work, name, 'bin')];
  await download(archive, file);
  mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', file, '-C', unpacked, '--strip-components=1']);
  if (only) {
    renameSync(bin, path.join(unpacked, 'all'));
    mkdirSync(bin);
    for (const one of only) symlinkSync(`../all/${one}`, path.join(bin, one));
  } else if (!existsSync(bin)) {
    mkdirSync(bin);
    renameSync(path.join(unpacked, program), path.join(bin, program));
  }
  rmSync(home, { recursive: true, force: true });
  renameSync(unpacked, home);
}

async function getRust(work: string): Promise<void> {
  const env = { ...process.env, RUSTUP_HOME: path.join(cacheDir, 'rustup'), CARGO_HOME: path.join(cacheDir, 'cargo') };
  const program = path.join(env.CARGO_HOME, 'bin', 'rustup');
  if (!existsSync(program)) {
    const { triple, sha256 } = rustup[system]!;
    const installer = path.join(work, 'rustup-init');
    await download({ address: `https://static.rust-lang.org/rustup/archive/${RUSTUP}/${triple}/rustup-init`, sha256 }, installer);
    chmodSync(installer, 0o755);
    execFileSync(installer, ['-y', '--no-modify-path', '--profile', 'minimal', '--default-toolchain', 'none'], { env, stdio: 'inherit' });
  }
  const installed = spawnSync(program, ['+' + RUST, 'target', 'list', '--installed'], { env, encoding: 'utf8' }).stdout ?? '';
  if (installed.includes('wasm32-unknown-unknown') && installed.includes('wasm32-wasip1')) return;
  // Shared memory needs a standard library of its own, which is built from its source.
  execFileSync(program, ['toolchain', 'install', RUST, '--profile', 'minimal', '--component', 'rust-src', '--target', 'wasm32-unknown-unknown,wasm32-wasip1'], { env, stdio: 'inherit' });
  // Of the Rust in .cache. Without that, its `cargo` asks which version to run.
  execFileSync(program, ['default', RUST], { env, stdio: 'inherit' });
}

if (!rustup[system]) throw new Error(`Nobody has built Cauldron on ${system} yet. The tools that it needs are listed in tools/setup.ts`);
mkdirSync(folder, { recursive: true });
// Everything gets its name when it is complete.
const work = mkdtempSync(path.join(folder, 'setup-'));
try {
  await getRust(work);
  for (const tool of tools) await getTool(tool, work);
} finally {
  rmSync(work, { recursive: true, force: true });
}
