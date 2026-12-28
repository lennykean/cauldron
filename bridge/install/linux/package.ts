import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { writeTar } from '../../../cli/tools/archive.ts';

const [work, out] = process.argv.slice(2);
const template = readFileSync(new URL('install.sh', import.meta.url), 'utf8');
for (const [arch, cpu] of [['x64', 'x86_64'], ['arm64', 'aarch64']]) {
  const binary = readFileSync(join(work, `${cpu}-unknown-linux-musl/release/cauldron-bridge`));
  if (binary.includes(process.env.CAULDRON_MAIN ?? process.cwd()) || binary.includes(work)) {
    throw new Error(`Local build path in Linux ${arch} binary`);
  }
  const digest = createHash('sha256').update(binary).digest('hex');
  const installer = template.replace('@ARCH@', arch).replace('@SHA256@', digest);
  const name = `cauldron-bridge-linux-${arch}`;
  const tar = writeTar([
    { path: name, mode: 0o755 },
    { path: `${name}/cauldron-bridge`, mode: 0o755, content: binary },
    { path: `${name}/install.sh`, mode: 0o755, content: Buffer.from(installer) },
  ]);
  const file = `${name}.tar.gz`;
  writeFileSync(join(work, file), gzipSync(tar));
  renameSync(join(work, file), join(out, file));
  console.log(join(out, file));
}
