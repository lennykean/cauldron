// Builds the rows of the Images tree, including the built-in shell but hiding support images.

import { isBuiltInTerminal, TERMINAL } from '@cauldron/shared';
import type { ImageSummary, KeptThing } from '@cauldron/api-client';

/** Label naming the repository of an image that Cauldron itself brings (`cauldron/terminal`, `cauldron/tools`). */
export const OWN_IMAGE = 'cauldron.own';

export interface ImageNode {
  builtIn?: boolean;
  kind: 'image';
  image: ImageSummary;
  /** Repo tag such as `alpine:3.20.5`, or the image id if untagged. */
  ref: string;
  label: string;
}

/** Repository part of a tag such as `cauldron/terminal:latest` or `localhost:5000/app:1`. */
function repositoryOf(tag: string): string {
  const colon = tag.lastIndexOf(':');
  const repository = colon > tag.lastIndexOf('/') ? tag.slice(0, colon) : tag;
  return repository.replace(/^docker\.io\//, '');
}

export function imageNodes(images: readonly ImageSummary[]): ImageNode[] {
  const nodes: ImageNode[] = [];
  for (const image of images) {
    const own = image.Labels?.[OWN_IMAGE];
    const tags = (image.RepoTags ?? []).filter((tag) => tag && tag !== '<none>:<none>');
    if (tags.length === 0) {
      const shortId = image.Id.startsWith('sha256:') ? image.Id.slice(7, 19) : image.Id.slice(0, 12);
      nodes.push({ kind: 'image', image, ref: image.Id, label: shortId });
    } else {
      for (const tag of tags) {
        if (own === 'cauldron/tools' && repositoryOf(tag) === own) continue;
        if (isBuiltInTerminal(tag, image.Labels)) {
          nodes.push({ kind: 'image', image, ref: tag, label: TERMINAL, builtIn: true });
        } else {
          nodes.push({ kind: 'image', image, ref: tag, label: tag });
        }
      }
    }
  }
  return nodes;
}

type ImageChoice = Pick<ImageNode, 'ref' | 'label'>;

/** A built-in selection is not a target. Only an implicit selection can fall back to the picker. */
export function removalTarget(images: readonly ImageSummary[], arg?: ImageNode | string, active?: ImageNode): ImageChoice | ImageChoice[] | undefined {
  if (typeof arg === 'string') {
    const name = arg.replace(/^docker\.io\//, '');
    const protectedTag = imageNodes(images).some(({ builtIn, image }) => builtIn && (arg === image.Id || name === TERMINAL || name === `${TERMINAL}:latest`));
    return protectedTag ? undefined : { ref: arg, label: arg };
  }
  if (arg) return arg.builtIn ? undefined : arg;
  if (active && !active.builtIn) return active;
  return imageNodes(images).filter((node) => !node.builtIn).map(({ label, ref }) => ({ label, ref }));
}

/** Aliases share an image, and different images can share layers. The list can be newer than the sizes. */
export function imageBytes(nodes: readonly ImageNode[], images: ReadonlyMap<string, Pick<KeptThing, 'size' | 'layers'>>, layers: ReadonlyMap<string, number>): number | undefined {
  let bytes = 0;
  const used = new Set<string>();
  for (const id of new Set(nodes.map(({ image }) => image.Id))) {
    const image = images.get(id);
    if (!image) return undefined;
    // When the image's own bytes are unknown, the engine still reports each layer using its archive size.
    bytes += image.size ?? 0;
    for (const digest of image.layers) used.add(digest);
  }
  for (const digest of used) {
    const size = layers.get(digest);
    if (size === undefined) return undefined;
    bytes += size;
  }
  return bytes;
}
