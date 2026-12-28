import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { type ImageStore, openImageStore } from "../../../machine/src/images.ts";
import type { Image } from "../../../machine/src/types.ts";

/** The folder that everything in here lives in. */
export const root = fileURLToPath(new URL("../..", import.meta.url));

/** The mirror of Docker Hub that `tools/env.sh` sets up. */
export const mirror = process.env.CAULDRON_MIRROR ?? "127.0.0.1:5001";

/** The images that the tests use. */
export const images = [
  "alpine",
  "python:3.13-alpine",
  "nginx",
  "postgres:17-alpine",
  "node:24-alpine",
  "debian",
  "ubuntu",
  "golang:alpine",
  "docker:cli",
  // One small image in two forms that Docker Hub does not use: zstd, and many short gzip files.
  "ghcr.io/stargz-containers/alpine:3.15.3-zstdchunked",
  "ghcr.io/stargz-containers/alpine:3.15.3-esgz",
];

/** With everything that users can leave out, as the engine passes it to the image store. */
export function fullName(name: string): string {
  const withTag = /[:@][^/]*$/.test(name) ? name : `${name}:latest`;
  if (/^[^/]*[.:][^/]*\//.test(withTag)) return withTag;
  return withTag.includes("/") ? `docker.io/${withTag}` : `docker.io/library/${withTag}`;
}

/** The name under which Docker gets an image from the mirror. */
export const inMirror = (name: string): string => `${mirror}/library/${name.includes(":") ? name : `${name}:latest`}`;

/** The images of the tests stay here, because Docker Hub limits downloads. */
export const storeFolder = `${root}/cache/images`;

export const openStore = (folder = storeFolder): Promise<ImageStore> =>
  openImageStore({ folder, registries: { mirrors: { "docker.io": `http://${mirror}` } } });

/** What the engine asks for. */
export const platforms = ["linux/arm64", "linux/amd64"];

export const pull = (store: ImageStore, name: string, wanted = platforms): Promise<Image> =>
  store.pull({ name: fullName(name), platforms: wanted, login: null }, () => {});

export function platformOf({ config }: Image): string {
  const { os, architecture } = JSON.parse(config);
  return `${os}/${architecture}`;
}

/** What the tests compare, for one path. */
export interface Item {
  /** Each byte of the path is one character, because a path does not have to be valid text. */
  path: string;
  type: string;
  mode: number;
  owner: number;
  group: number;
  /** In seconds. Docker does not export anything more exact. */
  modified: number;
  size?: number;
  sha256?: string;
  target?: string;
  device?: string;
  xattrs?: Record<string, string>;
  /** Hard links are several paths for one file. This is the first of them. */
  sameFileAs?: string;
}

export type Listing = Map<string, Item>;

/** Everything about the files of an image, read by the crates that the kernel uses too. */
export function describe(folder: string, image: string): Listing {
  const text = execFileSync(`${root}/dist/wci-images`, ["describe", folder, image], { encoding: "utf8", maxBuffer: 1 << 28 });
  const listing: Listing = new Map();
  const firstPath = new Map<number, string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const { node, links, ...item } = JSON.parse(line);
    const first = firstPath.get(node);
    if (first === undefined) firstPath.set(node, item.path);
    else item.sameFileAs = first;
    listing.set(item.path, item);
  }
  return listing;
}
