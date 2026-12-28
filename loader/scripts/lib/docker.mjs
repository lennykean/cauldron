// Runs build steps in containers. Every container is named cauldron-loader-*,
// limited to 4 CPUs and 4 GB, and removed when it finishes.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const IMAGES = {
  wasi: {
    tag: 'cauldron-loader-wasi-sdk:35',
    from: 'ghcr.io/webassembly/wasi-sdk@sha256:0a1e96c278f235f8c93ec53da49d3267c44dcea4125c956e438e56fbaf19304b',
  },
  rust: {
    tag: 'cauldron-loader-rust:1.99-wasm',
    from: 'rust@sha256:bdf548b9314415469f081d13981d641e7720fb716ca288af2006993cdf8fd819',
    setup: ['rustup', 'target', 'add', 'wasm32-unknown-unknown'],
  },
  node: {
    tag: 'cauldron-loader-node:26',
    from: 'node@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e',
  },
};
const limits = (memory, cpus = 4) => ['--cpus', String(cpus), '--memory', memory, '--memory-swap', memory];

function docker(args, options = {}) {
  const result = spawnSync('docker', args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  return result.status;
}

function image(key) {
  const { tag, from, setup } = IMAGES[key];
  if (docker(['image', 'inspect', tag], { stdio: 'ignore' }) === 0) return tag;
  // Pulling by digest does not touch tags that other people use.
  if (docker(['pull', from]) !== 0) throw new Error(`cannot pull ${from}`);
  if (!setup) {
    docker(['tag', from, tag]);
    return tag;
  }
  const name = 'cauldron-loader-setup';
  const ok = docker(['run', '--name', name, ...limits('4g'), from, ...setup]) === 0
    && docker(['commit', name, tag], { stdio: 'ignore' }) === 0;
  docker(['rm', name], { stdio: 'ignore' });
  if (!ok) throw new Error(`cannot prepare ${tag}`);
  return tag;
}

/** Runs a shell command in the Rust container, in the loader's folder. */
export function cargo(command) {
  run('rust', 'cargo', ['sh', '-c', `set -e\n${command}`], {
    mounts: {
      '/work': resolve(import.meta.dirname, '../..'),
      '/usr/local/cargo/registry': 'cauldron-loader-cargo-registry',
      '/target': 'cauldron-loader-cargo-target',
    },
    env: { CARGO_TARGET_DIR: '/target' },
    cwd: '/work',
  });
}

/**
 * Runs a Node script of this folder with a hard memory limit. Everything that
 * executes programs that nobody has looked at goes through here.
 */
export function limitedNode(script, args = []) {
  run('node', 'limited', ['node', '--expose-gc', `/work/${script}`, ...args], {
    mounts: { '/work': `${resolve(import.meta.dirname, '../..')}:ro` },
    env: { LIMITED: '1' },
    cwd: '/work',
    memory: '3g',
    cpus: 2,
  });
}

/** Runs one command in a container and throws if it fails. */
export function run(key, name, command, { mounts = {}, env = {}, cwd, memory = '4g', cpus } = {}) {
  const args = ['run', '--rm', '--init', '--name', `cauldron-loader-${name}`, ...limits(memory, cpus)];
  for (const [target, source] of Object.entries(mounts)) {
    const readOnly = source.endsWith(':ro');
    args.push('-v', `${readOnly ? source.slice(0, -3) : source}:${target}${readOnly ? ':ro' : ''}`);
  }
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  if (cwd) args.push('-w', cwd);
  const status = docker([...args, image(key), ...command]);
  if (status !== 0) throw new Error(`${name}: \`${command.join(' ')}\` failed with exit code ${status}`);
}
