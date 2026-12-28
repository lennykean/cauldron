// Prepares everything from scratch: downloads Blink and the images, builds the
// programs and the wasm files. Needs Docker and Node, installs nothing.
// Takes about 10 minutes. Steps that are done already are skipped.
//
// usage: node setup.mjs [--rebuild]
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './server.mjs';

const BLINK = '5d4016be77e8b9284dbf0e73e46b07d3a0484624';
const SHA256 = '0fb510861ba8eba56ebe88cd61f63b38747148787d285fe960d3595c82f16fda';
const VARIANTS = ['stock', 'single', 'direct', 'fork', 'threads', 'proxied', 'stats'];
const IMAGES = { emsdk: 'cauldron-cpu-emsdk:7.0.5', alpine: 'cauldron-cpu-alpine:3.25.1', python: 'cauldron-cpu-python:3.13', node: 'cauldron-cpu-node:24', cc: 'cauldron-cpu-cc:latest' };
const rebuild = process.argv.includes('--rebuild');

function docker(...args) {
  const r = spawnSync('docker', args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`docker ${args.join(' ')} failed\n${r.stdout}`);
  return r.stdout.trim();
}
// Every container gets the same limits and a name that shows whose it is.
const run = (image, script) => docker('run', '--rm', '--name', 'cauldron-cpu-build', '--cpus', '4', '--memory', '4g', '-v', `${ROOT}:/work`, IMAGES[image], 'sh', '-c', script);
const step = (text) => console.log(`- ${text}`);

const tarball = join(ROOT, 'third_party', 'blink-src.tar.gz');
if (!existsSync(tarball)) {
  step('downloading Blink');
  mkdirSync(join(ROOT, 'third_party'), { recursive: true });
  const r = await fetch(`https://codeload.github.com/jart/blink/tar.gz/${BLINK}`);
  if (!r.ok) throw new Error(`download failed: ${r.status}`);
  writeFileSync(tarball, Buffer.from(await r.arrayBuffer()));
}
if (createHash('sha256').update(readFileSync(tarball)).digest('hex') !== SHA256) throw new Error(`${tarball} is not the expected file`);

for (const [name, tag] of Object.entries(IMAGES)) {
  if (spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status === 0) continue;
  step(`getting the ${name} image`);
  docker('build', '-q', '-t', tag, '-f', join(ROOT, 'docker', `${name}.Dockerfile`), join(ROOT, 'docker'));
}

mkdirSync(join(ROOT, 'web', 'rootfs'), { recursive: true });
for (const name of ['alpine', 'python', 'node']) {
  const file = join(ROOT, 'web', 'rootfs', `${name}.tar`);
  if (existsSync(file)) continue;
  step(`exporting the files of the ${name} image`);
  docker('create', '--name', 'cauldron-cpu-export', IMAGES[name]);
  try { docker('export', 'cauldron-cpu-export', '-o', file); } finally { docker('rm', 'cauldron-cpu-export'); }
}

if (rebuild || !existsSync(join(ROOT, 'bench', 'bin', 'blink'))) {
  step('building the programs, the tests and native Blink');
  console.log(run('cc', 'sh /work/scripts/build-programs.sh'));
}

const missing = VARIANTS.filter((v) => rebuild || !existsSync(join(ROOT, 'web', 'dist', `${v}.wasm`)));
if (missing.length) {
  step(`building Blink for the browser: ${missing.join(', ')}`);
  console.log(run('emsdk', `for v in ${missing.join(' ')}; do bash /work/scripts/build.sh $v 2>&1 | grep -v GROWABLE; done`));
}
console.log('Ready. Try: node scripts/serve.mjs, node scripts/bench.mjs, node scripts/check.mjs');
