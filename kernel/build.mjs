// Builds everything that also runs on Linux in Docker, together with the C library
// and the other test programs. What did not change is not built again. The kernel does
// not need this, and neither do most tests: see build-kernel.sh and build-programs.sh.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '');
const IMAGE = 'cauldron-kernel-toolchain:3';
const docker = (...args) => execFileSync('docker', args, { stdio: 'inherit' });

/** Downloads the source that a VERSION file names, unless it is there already. */
async function download(versionFile) {
  const { url, sha256 } = Object.fromEntries(
    readFileSync(`${root}/${versionFile}`, 'utf8').matchAll(/^(\w+)=(.*)$/gm).map(([, key, value]) => [key, value]));
  const path = `${root}/build/downloads/${basename(url)}`;
  const isRight = (bytes) => createHash('sha256').update(bytes).digest('hex') === sha256;
  try {
    if (isRight(readFileSync(path))) return;
  } catch {
    // Not there yet.
  }
  console.log(`downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!isRight(bytes)) throw new Error(`${url} is not the file that ${versionFile} describes`);
  writeFileSync(path, bytes);
}

execFileSync(process.execPath, ['wosix/generate.mjs'], { cwd: root, stdio: 'inherit' });
mkdirSync(`${root}/build/downloads`, { recursive: true });
await download('libc/VERSION');

if (spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status !== 0) {
  docker('build', '--resource', 'memory=4g', '--resource', 'cpu-quota=400000', '-t', IMAGE, `${root}/toolchain`);
}
try {
  docker('run', '--rm', '--name', 'cauldron-kernel-build', '--cpus', '4', '--memory', '4g',
    // The kernel uses crates of images/, and looks for them in ../../images.
    '-v', `${root}:/work`, '-v', `${dirname(root)}/images:/images:ro`, IMAGE, 'sh', '/work/toolchain/build.sh');
} catch {
  process.exit(1);
}
