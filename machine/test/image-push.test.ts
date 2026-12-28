// `docker push`: node --test machine/test/image-push.test.ts
// images/test/push.ts does it with a real registry, and Docker pulls the result.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Image, PushProgress } from '../src/types.ts';
import { FakeRegistry, sha256 } from './images/registry.ts';
import { ARM, layer, setUp, stream } from './images/store.ts';

/** A store with an image that no registry knows. */
async function setUpImage(t: TestContext) {
  const setting = await setUp(t);
  const { store, registry } = setting;
  registry.isStrict = true;
  const layers = [layer('base', 3_000_000), layer('change')];
  const image = await makeImage(store, layers);
  return {
    ...setting,
    layers,
    image,
    async push(name: string, { id = image.id, login = null, signal }: { id?: string; login?: object | null; signal?: AbortSignal } = {}) {
      const news: PushProgress[] = [];
      const header = login && Buffer.from(JSON.stringify(login)).toString('base64url');
      const result = await store.push({ id, name: `${registry.host}/${name}`, login: header }, (piece) => news.push(piece), signal);
      const steps = (layer: Buffer) => [...new Set(news.filter((piece) => piece.layer === sha256(layer)).map(({ step }) => step))];
      return { ...result, news, steps: layers.map(steps) };
    },
  };
}

async function makeImage(store: Awaited<ReturnType<typeof setUp>>['store'], layers: Buffer[]): Promise<Image> {
  for (const layer of layers) await store.addLayer(stream(layer));
  return store.addImage(JSON.stringify({ os: 'linux', architecture: 'arm64', rootfs: { type: 'layers', diff_ids: layers.map(sha256) } }));
}

const uploads = (registry: FakeRegistry) => registry.requests.filter(({ method, path }) => method === 'PUT' && path.includes('/blobs/'));

test('others can pull what was pushed', async (t) => {
  const { registry, store, stores, image, push } = await setUpImage(t);
  const before = await stores();
  const { digest, size, news, steps } = await push('mine/app:1');
  assert.equal(registry.tags.get('mine/app:1'), digest);
  assert.equal(registry.blobs.get(digest)!.length, size);
  assert.deepEqual(news.slice(0, 2), image.layers.map(({ digest: layer }) => ({ layer, step: 'found' })));
  assert.deepEqual(steps, [['found', 'uploading', 'finished'], ['found', 'uploading', 'finished']]);
  const { mediaType, layers } = JSON.parse(registry.blobs.get(digest)!.toString());
  assert.equal(mediaType, 'application/vnd.oci.image.manifest.v1+json');
  for (const { mediaType, digest, size } of layers) {
    assert.equal(mediaType, 'application/vnd.oci.image.layer.v1.tar+gzip');
    assert.equal(registry.blobs.get(digest)!.length, size);
  }
  // The compressed layers are gone again, and the image knows where it can be pulled.
  assert.deepEqual(await stores(), before);
  assert.deepEqual((await store.list())[0].digests, [`${registry.host}/mine/app@${digest}`]);

  const other = await setUp(t);
  const pulled = await other.store.pull({ name: `${registry.host}/mine/app:1`, platforms: ARM, login: null }, () => {});
  assert.deepEqual([pulled.id, pulled.layers], [image.id, image.layers]);
});

test('uploads nothing that the registry has already', async (t) => {
  const { registry, push, reopen } = await setUpImage(t);
  const first = await push('mine/app:1');
  registry.requests.length = 0;
  const second = await push('mine/app:2');
  assert.equal(second.digest, first.digest);
  assert.deepEqual(second.steps, [['found', 'exists'], ['found', 'exists']]);
  // The config is small, so nobody asks for it first.
  assert.equal(uploads(registry).length, 1);
  assert.equal((await (await reopen()).list())[0].digests.length, 1);
});

test('takes over the layers of the base image', async (t) => {
  const { registry, pull, store, push, layers } = await setUpImage(t);
  const base = layer('from the registry', 2_000_000);
  const added = registry.add('library/base:1', { layers: [base], compression: 'zstd' });
  await pull('library/base:1');
  const built = await makeImage(store, [base, layers[1]]);
  registry.requests.length = 0;
  const { digest, news } = await push('mine/app:1', { id: built.id });
  assert.deepEqual(news.filter((piece) => piece.layer === sha256(base)), [
    { layer: sha256(base), step: 'found' },
    { layer: sha256(base), step: 'mounted', from: `${registry.host}/library/base` },
  ]);
  const manifest = JSON.parse(registry.blobs.get(digest)!.toString());
  assert.deepEqual(manifest.layers[0], {
    mediaType: 'application/vnd.oci.image.layer.v1.tar+zstd',
    digest: added.layers[0],
    size: registry.blobs.get(added.layers[0])!.length,
  });
  assert.equal(uploads(registry).length, 2);

  // The same registry has it in two places now, and another one in none.
  const other = await FakeRegistry.start(t);
  other.isStrict = true;
  const to = async (name: string) => {
    const news: PushProgress[] = [];
    await store.push({ id: built.id, name: `${other.host}/${name}`, login: null }, (piece) => news.push(piece));
    return news.filter((piece) => piece.layer === sha256(base)).at(-1);
  };
  assert.deepEqual(await to('first:1'), { layer: sha256(base), step: 'finished' });
  assert.deepEqual(await to('second:1'), { layer: sha256(base), step: 'mounted', from: `${other.host}/first` });

  // Not every registry can do this.
  registry.canMount = false;
  const again = await push('mine/other:1', { id: built.id });
  assert.deepEqual(again.steps[1], ['found', 'uploading', 'finished']);
  assert.ok(again.news.some((piece) => piece.layer === sha256(base) && piece.step === 'finished'));
});

test('signs in to push', async (t) => {
  const { registry, push } = await setUpImage(t);
  registry.user = { name: 'me', password: 'secret' };
  for (const access of ['token', 'basic'] as const) {
    registry.access = access;
    await assert.rejects(push(`${access}:1`), { name: 'ImageError', message: /^push access denied, repository does not exist or may require authorization/ });
    const { digest } = await push(`${access}:1`, { login: { username: 'me', password: 'secret' } });
    assert.equal(registry.tags.get(`${access}:1`), digest);
  }
  assert.ok(registry.requests.some(({ path }) => path.startsWith('/token') && path.includes('push')));
});

test('a login does not go along with an upload to another server', async (t) => {
  const { registry, push } = await setUpImage(t);
  const storage = await FakeRegistry.start(t);
  registry.user = { name: 'me', password: 'secret' };
  registry.access = 'basic';
  registry.uploadTo = `http://localhost:${storage.host.split(':')[1]}`;
  // The storage does not tell the registry about it, so the push fails in the end.
  await assert.rejects(push('app:1', { login: { username: 'me', password: 'secret' } }), /blob unknown to registry/);
  assert.equal(uploads(storage).length, 3);
  assert.ok(storage.requests.every(({ authorization }) => authorization === undefined));
});

test('begins again when an upload breaks', async (t) => {
  const { registry, push, stores } = await setUpImage(t);
  const before = await stores();
  let broken = 0;
  registry.misbehave = (request) => {
    if (request.method !== 'PUT' || !request.url!.includes('/blobs/') || broken === 2) return false;
    broken++;
    request.once('data', () => request.destroy());
    return true;
  };
  const { digest } = await push('app:1');
  assert.equal(broken, 2);
  assert.equal(registry.tags.get('app:1'), digest);
  assert.deepEqual(await stores(), before);
});

test('an image can be removed while it is pushed', async (t) => {
  const { registry, store, push, image, stores } = await setUpImage(t);
  let removed: Promise<string[]> | undefined;
  registry.misbehave = ({ method }) => {
    if (method === 'PUT') removed ??= store.remove(image.id);
    return false;
  };
  const { digest } = await push('app:1');
  assert.equal(registry.tags.get('app:1'), digest);
  await removed;
  assert.deepEqual(await stores(), []);
});

test('a push can be stopped, and says what it cannot do', async (t) => {
  const { registry, push, stores } = await setUpImage(t);
  const before = await stores();
  const stop = new AbortController();
  registry.misbehave = ({ method }) => {
    if (method !== 'PUT') return false;
    setTimeout(() => stop.abort(new Error('stopped')), 50);
    return true;
  };
  await assert.rejects(push('app:1', { signal: stop.signal }), /stopped/);
  registry.misbehave = () => false;
  await assert.rejects(push(`app@sha256:${'0'.repeat(64)}`), /cannot push a digest reference/);
  await assert.rejects(push('app:1', { id: 'sha256:no' }), { kind: 'notFound' });
  assert.deepEqual(await stores(), before);
  assert.equal(registry.tags.size, 0);
});
