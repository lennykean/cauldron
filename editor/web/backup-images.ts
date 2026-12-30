import type { Item } from '../../desktop/src/model/folder/folder.ts';
import { type DownloadRecord, hex, latestList } from '../../machine/src/images/catalog.ts';
import { readConfig } from '../../machine/src/images/documents.ts';
import { storeNames } from '../../machine/src/images/host.ts';
import { DIGEST, parseReference } from '../../machine/src/images/reference.ts';
import { digestOf, isLocal } from '../../machine/src/images/registry.ts';

/**
 * Keep each image config, index and catalog entry. When an archive is short the image store
 * fetches its exact layers by digest at startup and retries when a container starts.
 * Only change the files going into the tar, never the original disk.
 */
export async function prepareImages(files: Item[], includeImages: boolean): Promise<number> {
  const disk = new Map(files.map(item => [item.path, item]));
  const list = await latestList(async name => {
    const file = disk.get('machine/' + name)?.file;
    return file ? new Uint8Array(await file.arrayBuffer()) : null;
  });
  if (!list) {
    if (files.some(({ path }) => /^machine\/(?:images-[01]$|image-|layer-)/.test(path))) {
      throw new Error('Cannot verify the image catalog. Open Cauldron and repair or pull the images again before backing up.');
    }
    return 0;
  }
  // A missing config or layer file makes Catalog.open drop every image that needs it.
  // Only a short archive with a known source can be filled back in. Indexes must stay.
  const builtIn = new Set<string>();
  const wanted = new Map<string, string>();
  for (const image of list.images) {
    const label = image.names[0] ?? image.digests[0] ?? image.id;
    const config = DIGEST.test(image.id) && disk.get('machine/' + storeNames.config(hex(image.id)))?.file;
    const bytes = config && new Uint8Array(await config.arrayBuffer());
    if (!bytes || await digestOf(bytes) !== image.id) {
      throw new Error(`The image config for ${label} is missing or damaged. Restore or pull the image again before backing up.`);
    }
    const { layers } = readConfig(label, bytes);
    if (layers.length !== image.layers.length || layers.some((digest, i) => image.layers[i] !== digest)) {
      throw new Error(`The layers for ${label} do not match its config. Restore or pull the image again before backing up.`);
    }
    const own = image.names.some(name => /^docker\.io\/cauldron\/(terminal|tools):latest$/.test(name));
    for (const digest of layers) {
      if (own) builtIn.add(digest);
      wanted.set(digest, label);
    }
  }
  let omitted = 0;
  for (const [digest, label] of wanted) {
    const layer = list.layers[digest];
    const name = hex(digest);
    const archive = disk.get('machine/' + storeNames.archive(name));
    const index = disk.get('machine/' + storeNames.layerIndex(name));
    if (!layer || !archive?.file || !index?.file?.size) {
      throw new Error(`A layer or its index is missing for ${label}. Restore or pull the image again before backing up.`);
    }
    if (!includeImages && !builtIn.has(digest) && layer.downloads.some(canRecover) && archive.file.size <= layer.size) {
      archive.file = new File([], archive.file.name);
      omitted++;
    } else if (archive.file.size !== layer.size) {
      const help = layer.downloads.some(download => download.repositories.length)
        ? 'Reconnect to the registry and let the image finish downloading or pull it again.'
        : 'Restore the image from an earlier backup or rebuild it.';
      throw new Error(`Cannot include the full image ${label}. ${help} Then retry the backup.`);
    }
  }
  if (!includeImages) {
    // An interrupted pull keeps completed layers for its next attempt. Without an image
    // referencing them, neither their data nor their indexes are needed at restore.
    for (const [digest, layer] of Object.entries(list.layers)) {
      if (wanted.has(digest) || !DIGEST.test(digest) || !(layer.keepUntil > 0)
        || !layer.downloads.some(download => download.repositories.length)) continue;
      disk.delete('machine/' + storeNames.archive(hex(digest)));
      disk.delete('machine/' + storeNames.layerIndex(hex(digest)));
    }
    if (disk.size !== files.length) {
      files.length = 0;
      for (const item of disk.values()) files.push(item);
    }
  }
  return omitted;
}

function canRecover(download: DownloadRecord): boolean {
  if (!DIGEST.test(download.digest)) return false;
  const source = download.anonymousSource;
  // Older catalogs did not record logins. Keep ambiguous layers except for Docker Official Images.
  if (source === undefined) return download.repositories.some(name => /^docker\.io\/library\/[a-z0-9_.-]+$/.test(name));
  return !!source && download.repositories.includes(source) && !isLocal(parseReference(source).registry);
}
