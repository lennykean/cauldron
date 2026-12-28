// Reads real images from the project's registry mirror, and writes what the
// stand-in needs of them to catalog.json: node src/simulation/fetch-catalog.ts
//
// That is everything about an image except the contents of its files: the config
// with its exact bytes, all digests and sizes, and a list of the files in each
// layer. Only short text files that people look at are kept with their contents.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { Catalog, CatalogImage, CatalogLayer } from './catalog.ts';
import { readTar, type TarEntry } from './tar.ts';

const REGISTRY = process.env.CAULDRON_REGISTRY ?? 'http://127.0.0.1:5001';

/** Tags in one group are only kept if they are the same image as the first one. */
const IMAGES: Record<string, string[][]> = {
  'library/alpine': [['latest', '3', '3.25']],
  'library/busybox': [['latest', 'stable', 'musl']],
  'library/nginx': [['alpine', '1-alpine', 'mainline-alpine'], ['latest', 'mainline', '1'], ['alpine-slim']],
  'library/httpd': [['alpine', '2.4-alpine', '2-alpine']],
  'library/caddy': [['alpine', '2-alpine'], ['latest', '2']],
  'library/redis': [['alpine', '8-alpine'], ['latest', '8'], ['7-alpine']],
  'library/memcached': [['alpine', '1-alpine']],
  'library/postgres': [['17-alpine'], ['alpine', '18-alpine']],
  'library/mariadb': [['latest']],
  'library/node': [['24-alpine', 'lts-alpine'], ['lts-slim', '24-slim']],
  'library/python': [['3.13-alpine'], ['alpine', '3-alpine']],
  'library/ubuntu': [['latest', '24.04', '26.04']],
  'library/debian': [['stable-slim'], ['latest', 'stable']],
  'library/hello-world': [['latest']],
  'traefik/whoami': [['latest']],
  'alpine/git': [['latest']],
};

/** Folders of which only the first level is kept. They have thousands of files. */
const SHALLOW =
  /^(etc\/(ssl\/certs|alternatives)|usr\/(share|include|libexec)\/[^/]+|usr\/lib\/(?!systemd)[^/]+|usr\/local\/(lib|share|include)\/[^/]+|usr\/local\/apache2\/(manual|modules|icons|include|build|error)|var\/lib\/(dpkg|apt)\/[^/]+|var\/cache\/[^/]+|usr\/src|root\/\.[^/]+)\/.+/;
const NOT_SHALLOW = /^(usr\/share\/(nginx|caddy)(\/|$)|usr\/local\/share\/postgresql\/(postgresql|pg_hba)\.conf\.sample$)/;

/** Text files with their contents. The number is the largest size. */
const WITH_CONTENTS: [RegExp, number][] = [
  [/^etc\/(passwd|group|shells|hosts|hostname|issue|motd|fstab|inittab|profile|profile\.d\/.+|bash\.bashrc|[^/]*(release|version)|nsswitch\.conf|apk\/(repositories|world|arch)|apt\/sources\.list.*)$/, 6_000],
  [/^etc\/(nginx|caddy|mysql|redis)\/(?!mime\.types).+/, 6_000],
  [/^usr\/lib\/os-release$/, 1_000],
  [/^(docker-entrypoint\.(sh|d\/.+)|usr\/local\/bin\/.*entrypoint.*|usr\/local\/bin\/docker-.*)$/, 24_000],
  [/^usr\/share\/(nginx\/html|caddy)\/.+/, 24_000],
  [/^usr\/local\/apache2\/(conf\/httpd\.conf|htdocs\/.+)$/, 24_000],
  [/^usr\/local\/share\/postgresql\/(postgresql|pg_hba)\.conf\.sample$/, 40_000],
];

const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const sha256 = (data: Uint8Array | string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

async function get(path: string): Promise<Buffer | null> {
  const response = await fetch(`${REGISTRY}/v2/${path}`, { headers: { accept: MANIFESTS } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${path}: status ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** What is only named by its digest must have that digest. */
async function getBlob(name: string, kind: 'manifests' | 'blobs', digest: string): Promise<Buffer> {
  const data = await get(`${name}/${kind}/${digest}`);
  if (!data || sha256(data) !== digest) throw new Error(`${name}: ${digest} is missing or damaged`);
  return data;
}

function isText(data: Uint8Array): boolean {
  if (data.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

function readLayer(compressed: Uint8Array): CatalogLayer {
  const tar = gunzipSync(compressed);
  const entries = [...readTar(tar)].filter(({ path }) => path !== '' && (!SHALLOW.test(path) || NOT_SHALLOW.test(path)));
  const counts = new Map<number, number>();
  for (const { modified } of entries) counts.set(modified, (counts.get(modified) ?? 0) + 1);
  const usual = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;

  const folders: CatalogLayer['folders'] = {};
  const contents: Record<string, string> = {};
  for (const entry of entries.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const slash = entry.path.lastIndexOf('/');
    (folders[entry.path.slice(0, Math.max(slash, 0))] ??= []).push(describe(entry, entry.path.slice(slash + 1), usual));
    const { data, path } = entry;
    if (!data || data.length === 0 || !WITH_CONTENTS.some(([pattern, size]) => pattern.test(path) && data.length <= size)) continue;
    if (isText(data)) contents[path] = new TextDecoder().decode(data);
  }
  return { digest: sha256(tar), compressed: compressed.length, size: tar.length, time: usual / 1000, folders, ...(Object.keys(contents).length > 0 && { contents }) };
}

function describe({ type, mode, uid, gid, modified, target, data }: TarEntry, name: string, usual: number): string {
  const what =
    type === 'directory' ? '/' : type === 'symlink' ? `>${target}` : type === 'hardlink' ? `=${target}` : type === 'file' ? String(data!.length) : '!';
  const time = modified === usual ? '' : String(Math.round((modified - usual) / 1000));
  const owner = uid || gid ? `${uid}:${gid}` : '';
  return [name, what, type === 'symlink' ? '' : mode.toString(8), time, owner].join('|').replace(/\|+$/, '');
}

const catalog: Catalog = { images: [], layers: {} };

for (const [name, groups] of Object.entries(IMAGES)) {
  for (const tags of groups) {
    let image: CatalogImage | null = null;
    for (const tag of tags) {
      const indexData = await get(`${name}/manifests/${tag}`);
      if (!indexData) continue;
      const digest = sha256(indexData);
      const complete = `docker.io/${name}:${tag}`;
      if (image) {
        if (digest === image.digest) image.names.push(complete);
        continue;
      }
      const index = JSON.parse(indexData.toString());
      const platform = index.manifests.find((manifest: any) => manifest.platform.os === 'linux' && manifest.platform.architecture === 'arm64');
      const manifest = JSON.parse((await getBlob(name, 'manifests', platform.digest)).toString());
      const config = (await getBlob(name, 'blobs', manifest.config.digest)).toString();
      const layers: string[] = manifest.layers.map((layer: any) => layer.digest);
      for (const layer of layers) catalog.layers[layer] ??= readLayer(await getBlob(name, 'blobs', layer));
      const wanted = JSON.parse(config).rootfs.diff_ids;
      if (layers.some((layer, i) => catalog.layers[layer]!.digest !== wanted[i])) throw new Error(`${complete}: a layer is not the one in the config`);
      image = { names: [complete], digest, config, layers };
      catalog.images.push(image);
    }
    console.log(image?.names.join(' ') ?? `${name}: nothing`);
  }
}

const file = new URL('catalog.json', import.meta.url);
writeFileSync(file, `${JSON.stringify(catalog, null, 1).replace(/\n {5,}/g, ' ')}\n`);
