// The JSON documents that describe an image. Those of Docker and OCI have the same
// fields. They come from outside, so nothing about them can be taken for granted.

import { DIGEST } from './reference.ts';
import { ImageError } from '../types.ts';

export interface Platform {
  os: string;
  architecture: string;
  variant?: string;
}

/** Something in a registry. This is what the specification calls it. */
export interface Descriptor {
  digest: string;
  /** In bytes. */
  size: number;
  /** What it says that it is. */
  type: string;
}

export interface Manifest {
  config: Descriptor;
  /** The lowest one comes first. */
  layers: Descriptor[];
}

/** Either an image, or a list with an image for each architecture. */
export type Document = Manifest | { list: (Descriptor & { platform?: Platform })[] };

/** All types that `readDocument` knows. Without them, a registry answers with an ancient format. */
export const DOCUMENT_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

function parse(what: string, bytes: Uint8Array): Fields {
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (isObject(value)) return value;
  } catch {}
  throw new ImageError('failed', `${what} is not valid`);
}

export function readDocument(what: string, bytes: Uint8Array): Document {
  const { manifests, config, layers, schemaVersion } = parse(what, bytes);
  // Something that is both would look different to different programs. That has been used to hide
  // the real contents of an image from the program that checks it.
  if (Array.isArray(manifests) && !config && !layers) {
    return { list: manifests.map((entry) => ({ ...readDescriptor(what, entry), platform: readPlatform(entry.platform) })) };
  }
  if (Array.isArray(layers) && config && !manifests) {
    return { config: readDescriptor(what, config), layers: layers.map((layer) => readDescriptor(what, layer)) };
  }
  if (schemaVersion === 1) throw new ImageError('failed', `${what} has the format of 2015, which Docker does not support any more either`);
  throw new ImageError('failed', `${what} is neither an image nor a list of images`);
}

function readDescriptor(what: string, value: unknown): Descriptor {
  const { digest, size, mediaType: type = '' } = isObject(value) ? value : {};
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw new ImageError('failed', `${what} has a digest that is not SHA-256`);
  if (!Number.isSafeInteger(size) || (size as number) < 0) throw new ImageError('failed', `${what} does not say how large something is`);
  return { digest, size: size as number, type: String(type) };
}

function readPlatform(value: unknown): Platform | undefined {
  if (!isObject(value) || typeof value.os !== 'string' || typeof value.architecture !== 'string') return undefined;
  const { os, architecture, variant } = value;
  return { os, architecture, ...(typeof variant === 'string' && variant ? { variant } : {}) };
}

export interface Config {
  platform: Platform;
  /** The digests of the layers' archives, not compressed. */
  layers: string[];
}

/** Reads what the image store needs from the config of an image. */
export function readConfig(what: string, bytes: Uint8Array): Config {
  const fields = parse(what, bytes);
  const layers = isObject(fields.rootfs) ? fields.rootfs.diff_ids : undefined;
  // Other things are in registries too, such as Helm charts. They have no file system.
  if (!Array.isArray(layers)) throw new ImageError('failed', `${what} is not the one of an image`);
  if (!layers.every((digest) => typeof digest === 'string' && DIGEST.test(digest))) {
    throw new ImageError('failed', `${what} has a digest that is not SHA-256`);
  }
  return { platform: readPlatform(fields) ?? { os: 'linux', architecture: 'unknown' }, layers };
}

/** Other names for the same architectures, for example those of `uname`. */
const ARCHITECTURES: Record<string, string> = { x86_64: 'amd64', 'x86-64': 'amd64', aarch64: 'arm64' };

/** Reads what a user has written behind `--platform`, such as `linux/arm64/v8`. */
export function parsePlatform(text: string): Platform {
  const [os, architecture, variant, more] = text.toLowerCase().split('/');
  if (!os || !architecture || more !== undefined) {
    throw new ImageError('failed', `${JSON.stringify(text)}: unknown operating system or architecture: invalid argument`);
  }
  return { os, architecture: ARCHITECTURES[architecture] ?? architecture, ...(variant ? { variant } : {}) };
}

export const platformName = ({ os, architecture, variant }: Platform): string => [os, architecture, variant].filter(Boolean).join('/');

/** Whether an image for `offered` can be used. If only one side names a variant, that is good enough. */
export const accepts = (wanted: Platform, offered: Platform): boolean =>
  wanted.os === offered.os &&
  wanted.architecture === offered.architecture &&
  (!wanted.variant || !offered.variant || wanted.variant === offered.variant);
