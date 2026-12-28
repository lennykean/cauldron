// Makes the images that come with the page: files, a config, and archives for the engine and for
// `docker load`. The same input makes the same bytes.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Entry, TIME, writeTar } from './archive.ts';

/** The files of a layer, by their path. Folders above a file are added by themselves. */
export class Files {
  readonly entries = new Map<string, Entry>();

  /** An archive that does not depend on the order in which they were added. */
  layer(): Buffer {
    return writeTar([...this.entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1)));
  }

  add(path: string, rest: Omit<Entry, 'path' | 'mode'> = {}, mode = 0o755): void {
    const folder = dirname(path);
    if (folder !== '.' && !this.entries.has(folder)) this.add(folder);
    this.entries.set(path, { path, mode, ...rest });
  }

  /** Adds everything in a folder of this PC. What may run there may run in the image. */
  addFolder(source: string, target = ''): void {
    for (const file of readdirSync(source, { withFileTypes: true })) {
      if (file.name === '.DS_Store') continue;
      const from = join(source, file.name);
      const path = join(target, file.name);
      if (file.isDirectory()) {
        if (!this.entries.has(path)) this.add(path);
        this.addFolder(from, path);
      } else if (file.isSymbolicLink()) {
        this.add(path, { link: readlinkSync(from) });
      } else {
        this.add(path, { content: readFileSync(from) }, statSync(from).mode & 0o111 ? 0o755 : 0o644);
      }
    }
  }
}

export interface Image {
  /** The digest of the config. */
  id: string;
  config: Buffer;
  /** In both formats that `docker save` writes: the one of the OCI, and Docker's older one. */
  archive: Buffer;
}

/** `config` is what a Dockerfile can set, as in the API. */
export function buildImage(name: string, layers: Buffer[], config: object, createdBy: string): Image {
  const blobs = new Map<string, Entry>();
  const add = (mediaType: string, content: Buffer) => {
    const hex = createHash('sha256').update(content).digest('hex');
    blobs.set(hex, { path: `blobs/sha256/${hex}`, content, mode: 0o644 });
    return { mediaType, digest: `sha256:${hex}`, size: content.length };
  };
  const json = (value: object) => Buffer.from(JSON.stringify(value));

  const type = 'application/vnd.oci.image';
  const created = new Date(TIME * 1000).toISOString().replace('.000', '');
  const parts = layers.map((layer) => add(`${type}.layer.v1.tar`, layer));
  const description = json({
    // wosix is the interface to the kernel, and wasm is what the programs are made of.
    os: 'wosix',
    architecture: 'wasm',
    created,
    config,
    rootfs: { type: 'layers', diff_ids: parts.map(({ digest }) => digest) },
    history: parts.map(() => ({ created, created_by: createdBy })),
  });
  const configPart = add(`${type}.config.v1+json`, description);
  const manifestType = `${type}.manifest.v1+json`;
  const manifest = add(manifestType, json({ schemaVersion: 2, mediaType: manifestType, config: configPart, layers: parts }));
  const [, tag] = name.split(':');
  const index = {
    schemaVersion: 2,
    mediaType: `${type}.index.v1+json`,
    manifests: [
      {
        ...manifest,
        platform: { os: 'wosix', architecture: 'wasm' },
        annotations: { 'io.containerd.image.name': `docker.io/${name}`, 'org.opencontainers.image.ref.name': tag },
      },
    ],
  };
  const path = ({ digest }: { digest: string }) => `blobs/${digest.replace(':', '/')}`;
  const text = (path: string, value: object) => ({ path, content: json(value), mode: 0o644 });
  const archive = writeTar([
    text('oci-layout', { imageLayoutVersion: '1.0.0' }),
    text('index.json', index),
    text('manifest.json', [{ Config: path(configPart), RepoTags: [name], Layers: parts.map(path) }]),
    { path: 'blobs', mode: 0o755 },
    { path: 'blobs/sha256', mode: 0o755 },
    ...[...blobs.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
  ]);
  return { id: configPart.digest, config: description, archive };
}
