// Runs guest/net-pair.c in two containers that share a Docker network, and compares what
// they print with what is stored.
//
//   . tools/env.sh
//   node tests/pair.ts             compares real Docker with the stored output
//   node tests/pair.ts --record    runs it three times and stores the output
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { difference } from './src/difference.ts';
import { build, hash } from './src/images.ts';
import { cacheFolder, testsFolder } from './src/paths.ts';
import { mustRun, run } from './src/processes.ts';

// Addresses that nobody else uses in the VM. The server is in both networks.
const front = { subnet: '10.213.77.0/24', gateway: '10.213.77.1', server: '10.213.77.2', client: '10.213.77.3', missing: '10.213.77.99' };
const back = { subnet: '10.213.78.0/24', gateway: '10.213.78.1', server: '10.213.78.2' };

const folder = join(testsFolder, 'guest');
const stored = (role: string): string => join(folder, 'expected', `net-pair.${role}.txt`);
const docker = (...args: string[]): Promise<string> => mustRun('docker', args, { limitSeconds: 120 });

/** Compiles the program with musl. Returns the image of the compiler, which can run it, and the path of the program. */
async function compile(): Promise<{ image: string; program: string }> {
  const image = `cauldron-tests/guest-musl-arm64:${hash(readFileSync(join(folder, 'Dockerfile'), 'utf8'))}`;
  await build(image, 'arm64', ['--target', 'musl-arm64', folder]);
  const sources = readdirSync(folder).filter((name) => name.endsWith('.h') || name === 'net-pair.c').sort();
  const name = `net-pair-${hash(...sources.map((source) => readFileSync(join(folder, source), 'utf8')))}`;
  const binaries = join(cacheFolder, 'guest');
  mkdirSync(binaries, { recursive: true });
  if (!existsSync(join(binaries, name))) {
    const command = `gcc -std=gnu23 -O2 -Wall -Wextra -Wno-unused-result -Wno-nonnull -static -o /out/${name}.new /src/net-pair.c && mv /out/${name}.new /out/${name}`;
    await docker('run', '--rm', '--network', 'none', '-v', `${folder}:/src:ro`, '-v', `${binaries}:/out`, image, 'sh', '-c', command);
  }
  return { image, program: join(binaries, name) };
}

async function runPair({ image, program }: { image: string; program: string }): Promise<{ server: string; client: string }> {
  const prefix = `cauldron-net-pair-${randomBytes(4).toString('hex')}`;
  const names = { front: `${prefix}-a-front`, back: `${prefix}-b-back`, server: `${prefix}-server`, client: `${prefix}-client` };
  const common = ['--pull', 'never', '-v', `${program}:/net-pair:ro`, '--network', names.front];
  try {
    await docker('network', 'create', '--subnet', front.subnet, '--gateway', front.gateway, names.front);
    await docker('network', 'create', '--subnet', back.subnet, '--gateway', back.gateway, names.back);
    await docker('create', '--name', names.server, '--hostname', 'server', '--ip', front.server, ...common, image, '/net-pair', '@server', front.server);
    await docker('start', names.server);
    // Docker numbers the interfaces by chance if a container has several networks from the start.
    await docker('network', 'connect', '--ip', back.server, names.back, names.server);
    const args = ['run', '--rm', '--name', names.client, '--hostname', 'client', '--ip', front.client, ...common, image,
      '/net-pair', '@client', front.client, front.server, front.missing, names.server];
    const client = await run('docker', args, { limitSeconds: 90 });
    if (client.code !== 0) throw new Error(`The client ended with ${client.code}.\n${client.stdout}${client.stderr}`);
    const code = (await docker('wait', names.server)).trim();
    const server = await run('docker', ['logs', names.server], { limitSeconds: 60 });
    if (code !== '0') throw new Error(`The server ended with ${code}.\n${server.stdout}${server.stderr}`);
    return { server: server.stdout.toString(), client: client.stdout.toString() };
  } finally {
    // Only what this run has made. Some of it may not exist.
    await run('docker', ['rm', '-f', names.client, names.server], { limitSeconds: 60 });
    await run('docker', ['network', 'rm', names.front, names.back], { limitSeconds: 60 });
  }
}

const compiled = await compile();
const first = await runPair(compiled);
if (process.argv.includes('--record')) {
  for (let i = 0; i < 2; i++) {
    const again = await runPair(compiled);
    for (const role of ['server', 'client'] as const) {
      const different = difference(first[role], again[role]);
      if (different) throw new Error(`The ${role} does not always print the same:\n${different}`);
    }
  }
  for (const role of ['server', 'client'] as const) writeFileSync(stored(role), first[role]);
  console.log('Stored what the server and the client print.');
} else {
  for (const role of ['server', 'client'] as const) {
    const different = difference(readFileSync(stored(role), 'utf8'), first[role]);
    console.log(`${different ? 'DIFFERS' : 'PASS   '} net-pair/${role}`);
    if (different) {
      console.log(different);
      process.exitCode = 1;
    }
  }
}
