// From the checkout root, stage on the Mac once. Give the runner just .cache/oci.
//   node tools/runner/oci.ts stage alpine:3.20.5
//   node tools/runner/oci.ts run alpine:3.20.5 -- node --test --test-name-pattern='pulls an image and runs it' editor/tests/machine.test.mjs
// To serve several staged images to one command, list them before -- (for instance node:24-alpine caddy:alpine).
// Use tests that read CAULDRON_MIRROR.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { accepts, DOCUMENT_TYPES, readConfig, readDocument } from '../../machine/src/images/documents.ts';
import { parseReference } from '../../machine/src/images/reference.ts';

// Alpine's index is pinned in core/crates/stand-ins/src/images.rs and core/crates/wci-core/tests/build.rs.
// The library images and their Linux ARM64 manifests below are from the Docker Official Images records.
// Where a revision is given below, use it in place of this one.
// https://github.com/docker-library/repo-info/tree/353994f3bf69c63654c1542efa470d912fa2ade0/repos/<name>/remote/<tag>.md
const pins = new Map([
  ['alpine:3.20.5', {
    root: 'sha256:31687a2fdd021f85955bf2d0c2682e9c0949827560e1db546358ea094f740f12',
    arm64: 'sha256:f398c8d5c6b54212a0d71bd3d9c6e08b2c2df51210f837187a6eb1280a284fdb',
  }],
  // https://hub.docker.com/layers/alpine/git/v2.47.1/images/sha256-73dde9519ff8e1542e2aa7b1582f1012743d66fffbe7ead318f537b13f5da7d4
  ['alpine/git:v2.47.1', {
    root: 'sha256:29f979569a32c8ec5df5f3150c266154061f2a7abcf2911f9ac8bb15fb3bc5e7',
    arm64: 'sha256:d12d7b5c3398ce6689f85f6724daa17bcfebeaac1ae362f2b41a827d8f6a8446',
  }],
  ['nginx:alpine', {
    root: 'sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8',
    arm64: 'sha256:a8fb18930226142341addf4d27fec1a9960d21391d1240e3ece1a2b694624ec8',
  }],
  ['redis:alpine', {
    root: 'sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2',
    arm64: 'sha256:7477cffdefe5e4f27fc5ed5856e1a67c0e8748c31b0913c91d5012184c7acbb6',
  }],
  ['nginx:alpine-slim', {
    root: 'sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865',
    arm64: 'sha256:5b4629e2c32dfdd9adb46331d0e33917c1645fd8ddac0ff9c970901dcbd6bf1d',
  }],
  ['nginx:1.27.5-alpine-slim', { // 8e321371d95f8c70a59767d4030f57356262174a
    root: 'sha256:b947b2630c97622793113555e13332eec85bdc7a0ac6ab697159af78942bb856',
    arm64: 'sha256:81c453ddf0370ef54dc7ee207c334df7efa3c452138212eebfe3717f494adc4e',
  }],
  ['redis:7-alpine', {
    root: 'sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe',
    arm64: 'sha256:52d1ea8a654b10f06af3ecda4e9dbcd035c7868b5c49ee7975de917f81de13db',
  }],
  ['node:22-alpine', {
    root: 'sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400',
    arm64: 'sha256:f07ae5cb45e7dbdbeca2aaf75785dc05ca94df420a3ad73d62801574e673e962',
  }],
  ['node:24-alpine', {
    root: 'sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f',
    arm64: 'sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c',
  }],
  ['node:22-slim', {
    root: 'sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e',
    arm64: 'sha256:7711aab0bb9feb387d3485569ee37afd3be7f3570d4d861566dded8a5a75b574',
  }],
  ['node:24-slim', {
    root: 'sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202',
    arm64: 'sha256:d7c0d0e26a08caae4633b9be54935402065f0fa12746fbeabc4ce59a2e19c365',
  }],
  // loader/scripts/lib/docker.mjs and desktop/src/simulation/catalog.json (lts-slim, Node 26.15.1).
  ['node:26-slim', {
    root: 'sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e',
    arm64: 'sha256:e96c75d449f9f8678d342bba53dd979883e60d0a9bcf317d1e53af5d55ac78fc',
  }],
  ['perl:slim', {
    root: 'sha256:0b631838cb022354bd2409f1a655323d83386bbc5200f32d6f9da806e22d5c52',
    arm64: 'sha256:ac0d8c5f55040d613502fea5ec918666966acc79c77d3d8d4443a45db7944dcb',
  }],
  ['debian:bookworm-slim', {
    root: 'sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c',
    arm64: 'sha256:898b9f95fe67a02cfcc6bf94ad4876c4294e434edc9052e858cb430c2af40ec5',
  }],
  ['r-base:latest', {
    root: 'sha256:f5160a355151f6970a71a8c21a86fce16ad01330b95e64a7b1e60b5c0f44560f',
    arm64: 'sha256:58df8bf0e4701345e2d2dfdf9bf60b40bfb2b95a804d24b6974c4ae5beffe2ef',
  }],
  ['eclipse-temurin:21', {
    root: 'sha256:a23dfdaf46f0fed2a5332565fe504fc02cfe0149ca68f6a58722ab96020cf68d',
    arm64: 'sha256:d0f10a14974ebf2f1902a4d1930a30e88f852a41766fbe8468e18b4b4f346dec',
  }],
  ['julia:latest', {
    root: 'sha256:5bf17f4ddabeb003c4b0405137052fe203daac400cf7b8591f3a4a700936343e',
    arm64: 'sha256:65db70e667283d89a34de873fec6493f9a6edf273248ed2dc326b298c306cf6b',
  }],
  ['elixir:slim', {
    root: 'sha256:ab1405bf5e3d6402d2bb76e60ebb923118f00538fcb3570320d0743f3bc4ec90',
    arm64: 'sha256:7da705e4ff8d1a9de1eafa13e15e69f550557d2361c30ae9e907e1c9b762c2a1',
  }],
  // 865c606fe7c1ab9e996b0f3519393a9241ad2d9b
  ['caddy:alpine', {
    root: 'sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0',
    arm64: 'sha256:9ee998103a2bc0d4392bbe9738b4069da1562d6920b3cd8088cfd098a8270120',
  }],
  // 6af49088db5bcb5acadab136fd791e7a99851789
  ['debian:stable-slim', {
    root: 'sha256:09afc6087a444deec19abd798c3329eb75ced50e45e37455e4fe638ef4bc84db',
    arm64: 'sha256:62a4fb28fc9bc437cc9642057c5f606f05fecfba09fcce275076de0cdf5412af',
  }],
  ['python:3.13-alpine', {
    root: 'sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e',
    arm64: 'sha256:0619c4b7628cc1256bd4ba1e8a66b54f9aee37649c722911e49700c9c6133e21',
  }],
  // ed6aafd8384e1254fb9cdbb9aad35b423d3229e7
  ['python:3.13-slim', {
    root: 'sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f',
    arm64: 'sha256:fef1bf0551bb3484ded65b80d46c43ac63aad610c92c162baccf0350554ece72',
  }],
  // df8425cbbb6d5148feac08bb684917a35d737758
  ['postgres:17-alpine', {
    root: 'sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325',
    arm64: 'sha256:9124959a4a853dcfc415b43f7f57ba1b40cb44358498014d61bcc5dfc44e0767',
  }],
]);
const guest = { os: 'linux', architecture: 'arm64', variant: 'v8' };
const limit = 500_000_000;
const store = '.cache/oci';
const file = (digest: string) => join(store, 'sha256', digest.slice('sha256:'.length));

/** Ask only the project's mirror, by digest. A redirect or challenge stops staging. */
async function download(path: string, max: number): Promise<Buffer> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({
      host: '127.0.0.1', port: 5001, path, agent: false, signal: AbortSignal.timeout(60_000),
      headers: { accept: DOCUMENT_TYPES.join(', ') },
    }, resolve).on('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`Mirror answered ${response.statusCode} for ${path}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > max) throw new Error(`Too many bytes for ${path}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Publish a whole file at once. Another image can use the same layer. */
async function keep(name: string, bytes: Buffer) {
  await mkdir(dirname(name), { recursive: true });
  const folder = await mkdtemp(join(dirname(name), '.stage-'));
  const temporary = join(folder, 'bytes');
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o444 });
    try {
      await link(temporary, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await readFile(name)).equals(bytes)) throw new Error(`Different contents in ${name}`);
    }
  } finally {
    await rm(folder, { recursive: true });
  }
}

function batch() {
  return {
    objects: new Map<string, Buffer>(),
    routes: new Map<string, { digest: string; bytes: Buffer; type: string }>(),
    size: 0,
  };
}

/** Reconstruct the inventory from the pinned bytes even on the runner. Never follow a path from the inventory. */
async function image(name: string, stage: boolean, job = batch()) {
  const pin = pins.get(name);
  if (!pin) throw new Error(`No pinned image for ${name}`);
  if (stage && (process.platform !== 'darwin' || process.env.CAULDRON_MIRROR !== '127.0.0.1:5001')) throw new Error('Stage only on the Mac with the project mirror');
  const { repository, tag } = parseReference(name);
  const base = '/v2/' + repository + '/';
  const { objects, routes } = job;
  const included = new Set<string>();
  const parts: { role: string; digest: string; size: number }[] = [];
  let total = 0;

  async function part(role: 'index' | 'manifest' | 'config' | 'layer', digest: string, size?: number) {
    const document = role === 'index' || role === 'manifest';
    const path = base + (document ? 'manifests/' : 'blobs/') + digest;
    let bytes = objects.get(digest);
    if (!bytes) {
      const max = size ?? 16 * 1024 ** 2;
      const expected = stage ? max : (await stat(file(digest))).size;
      if (expected > max) throw new Error(`Too many bytes for ${digest}`);
      if (job.size + expected > limit) throw new Error('Images exceed the 500 MB limit');
      bytes = stage ? await download(path, max) : await readFile(file(digest));
      if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error(`Wrong digest for ${path}`);
      job.size += bytes.length;
      objects.set(digest, bytes);
    }
    if (!included.has(digest)) {
      total += bytes.length;
      included.add(digest);
    }
    if (size !== undefined && bytes.length !== size) throw new Error(`Wrong size for ${path}`);
    parts.push({ role, digest, size: bytes.length });
    const type = document ? JSON.parse(bytes.toString()).mediaType ?? 'application/json' : 'application/octet-stream';
    const entry = { digest, bytes, type };
    routes.set(path, entry);
    if (role === 'index') routes.set(base + 'manifests/' + tag, entry);
    return bytes;
  }

  const index = readDocument(name, await part('index', pin.root));
  const child = 'list' in index && index.list.find(({ platform }) => platform && accepts(guest, platform));
  if (!child) throw new Error(`No Linux ARM64 image in ${name}`);
  if (child.digest !== pin.arm64) throw new Error(`Unexpected Linux ARM64 manifest for ${name}`);
  const manifest = readDocument(name, await part('manifest', child.digest, child.size));
  if ('list' in manifest) throw new Error(`Expected the image manifest for ${name}`);
  const { config, layers } = manifest;
  const details = readConfig(name, await part('config', config.digest, config.size));
  if (!accepts(guest, details.platform) || details.layers.length !== layers.length) throw new Error(`Unexpected config for ${name}`);
  for (const layer of layers) await part('layer', layer.digest, layer.size);

  const catalog = join(store, repository, tag + '.json');
  const inventory = { image: 'docker.io/' + repository + ':' + tag, platform: child.platform, parts, total };
  const record = Buffer.from(JSON.stringify(inventory, null, 2) + '\n');
  if (stage) {
    for (const [digest, bytes] of objects) await keep(file(digest), bytes);
    await keep(catalog, record);
    console.log(record.toString());
  } else {
    if (!(await readFile(catalog)).equals(record)) throw new Error(`Wrong inventory in ${catalog}`);
    console.error(`Verified ${name} index ${pin.root} linux/arm64 ${pin.arm64} in ${catalog}`);
  }
}

/** The runner reads only, on a private port for the lifetime of one test command. */
async function run(names: string[], command: string, args: string[]) {
  const job = batch();
  for (const name of new Set(names)) {
    try {
      await image(name, false, job);
    } catch (cause) {
      throw new Error(`Test command did not start. Could not load ${name}`, { cause });
    }
  }
  const server = createServer((request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return void response.writeHead(405).end();
    if (request.url === '/v2/') return void response.end('{}');
    const part = job.routes.get(request.url!);
    if (!part) return void response.writeHead(404).end();
    response.writeHead(200, { 'docker-content-digest': part.digest, 'content-type': part.type, 'content-length': part.bytes.length });
    response.end(request.method === 'HEAD' ? undefined : part.bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const mirror = '127.0.0.1:' + (server.address() as AddressInfo).port;
    const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, CAULDRON_MIRROR: mirror } });
    const [code, signal] = await once(child, 'exit');
    if (signal) throw new Error(`Test ended with ${signal}`);
    if (code !== 0) console.error(`Test command ${command} exited with code ${code}`);
    process.exitCode = code;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

const [action, ...args] = process.argv.slice(2);
const separator = args.indexOf('--');
if (action === 'stage' && args.length === 1) await image(args[0]!, true);
else if (action === 'run' && separator > 0 && args[separator + 1]) {
  await run(args.slice(0, separator), args[separator + 1]!, args.slice(separator + 2));
} else throw new Error('Expected stage IMAGE or run IMAGE [IMAGE...] -- COMMAND [ARGS...]');
