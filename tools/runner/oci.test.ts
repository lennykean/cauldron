// After staging an image, from the checkout root:
//   node tools/runner/oci.ts run alpine:3.20.5 -- node --test tools/runner/oci.test.ts
//   node tools/runner/oci.ts run node:24-slim -- node tools/runner/oci.test.ts node:24-slim
//   node tools/runner/oci.ts run node:24-alpine caddy:alpine -- node tools/runner/oci.test.ts node:24-alpine caddy:alpine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { createGunzip } from 'node:zlib';
import { download } from '../../machine/src/images/download.ts';
import { accepts, readConfig } from '../../machine/src/images/documents.ts';
import { parseReference } from '../../machine/src/images/reference.ts';
import { Repository } from '../../machine/src/images/registry.ts';
import { start, temporaryFolder } from '../../server/test/helpers.ts';

const names = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : ['alpine:3.20.5'];
const images = await Promise.all(names.map(async (image) => {
  const { repository, tag } = parseReference(image);
  const path = join('.cache/oci', repository, tag + '.json');
  const catalog = JSON.parse(await readFile(path, 'utf8'));
  return { image, path, catalog };
}));
const guest = { os: 'linux', architecture: 'arm64', variant: 'v8' };
const mirror = process.env.CAULDRON_MIRROR!;
assert.match(mirror, /^127\.0\.0\.1:\d+$/);
assert.notEqual(mirror, '127.0.0.1:5001', 'Use the runner fixture, not the staging mirror');

async function pull(address: string, { image, catalog }: typeof images[number]) {
  // A single endpoint. There is no other registry if it fails.
  const signal = AbortSignal.timeout(30_000);
  const repository = new Repository(parseReference(image), { address, isMirror: true }, null, new Map(), signal);
  const { document, digest } = await repository.document();
  assert.equal(digest, catalog.parts[0].digest);
  assert.ok('list' in document);
  const child = document.list.find(({ platform }) => platform && accepts(guest, platform));
  assert.ok(child);
  assert.equal(child.digest, catalog.parts[1].digest);
  const { document: manifest } = await repository.document(child);
  assert.ok('config' in manifest);
  const config = readConfig(image, await repository.config(manifest.config));
  assert.ok(accepts(guest, config.platform));
  assert.equal(manifest.layers.length, config.layers.length);
  assert.ok(manifest.layers.length > 0);
  // Real layers can be too large for the 16 MiB JSON reader.
  for (const [index, layer] of manifest.layers.entries()) {
    const request = { ...await repository.request(layer), size: layer.size };
    const compressed = createHash('sha256');
    const plain = createHash('sha256');
    async function* bytes() {
      for await (const chunk of download(request, async () => null, signal)) {
        compressed.update(chunk);
        yield chunk;
      }
    }
    await pipeline(bytes(), createGunzip(), plain);
    assert.equal('sha256:' + compressed.digest('hex'), layer.digest);
    assert.equal('sha256:' + plain.read().toString('hex'), config.layers[index]);
  }
}

test('the page proxy serves ' + names.join(' and ') + ' and the same bytes again', async (t) => {
  const server = await start(t, { mirrors: { 'docker.io': 'http://' + mirror } });
  const address = server.origin + '/registry/docker.io';
  for (const image of images) await pull(address, image);
  for (const image of images) await pull(address, image);
});

test('the Node client can read the same images directly from the job mirror', async () => {
  for (const image of images) await pull('http://' + mirror, image);
});

const child = (cwd: string, requested = names) => spawnSync(process.execPath, [
  resolve('tools/runner/oci.ts'), 'run', ...requested, '--', process.execPath, '-e', 'console.log("ran"); process.exit(37)',
], { cwd, encoding: 'utf8', timeout: 10_000 });

test('the launcher reports each pin and keeps the exit code and stdout', () => {
  const result = child('.');
  assert.equal(result.status, 37, result.stderr);
  assert.equal(result.stdout, 'ran\n');
  assert.ok(result.stderr.includes('exited with code 37'));
  for (const { image, path, catalog } of images) {
    assert.ok(result.stderr.includes(`Verified ${image} index ${catalog.parts[0].digest} linux/arm64 ${catalog.parts[1].digest} in ${path}`));
  }
});

function refused(result: ReturnType<typeof child>, name: string, reason: RegExp) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.includes('Test command did not start. Could not load ' + name));
  assert.match(result.stderr, reason);
}

test('the launcher refuses an unpinned image even after a valid one', () => {
  refused(child('.', ['alpine:latest']), 'alpine:latest', /No pinned image/);
  refused(child('.', [...names, 'alpine:latest']), 'alpine:latest', /No pinned image/);
});

test('every requested inventory must be present before launch', async (t) => {
  const directory = await temporaryFolder(t);
  const local = join(directory, '.cache/oci');
  await mkdir(local, { recursive: true });
  await symlink(resolve('.cache/oci/sha256'), join(local, 'sha256'));
  for (const { image, path } of images) {
    const missing = child(directory);
    refused(missing, image, /ENOENT/);
    assert.ok(missing.stderr.includes(path));
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await symlink(resolve(path), join(directory, path));
  }
});

test('a missing or changed object stops a job before its command runs', async (t) => {
  const directory = await temporaryFolder(t);
  const staged = resolve('.cache/oci/sha256');
  const local = join(directory, '.cache/oci/sha256');
  await mkdir(local, { recursive: true });
  const { image, catalog, path } = images[0]!;
  await mkdir(dirname(join(directory, path)), { recursive: true });
  await symlink(resolve(path), join(directory, path));
  const missing = catalog.parts.at(-1).digest.slice('sha256:'.length);
  for (const { digest } of catalog.parts) {
    const file = digest.slice('sha256:'.length);
    if (file !== missing) await symlink(join(staged, file), join(local, file));
  }
  refused(child(directory), image, /ENOENT/);
  const changed = await readFile(join(staged, missing));
  changed[0] = changed[0]! ^ 1;
  await writeFile(join(local, missing), changed);
  refused(child(directory), image, /Wrong digest/);
  changed[0] = changed[0]! ^ 1;
  await writeFile(join(local, missing), changed);
  const restored = child(directory, [image]);
  assert.equal(restored.status, 37, restored.stderr);
});
