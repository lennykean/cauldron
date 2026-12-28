/** The image in `test/odd`, which Docker builds here. It never leaves this computer. */

import { gunzipSync } from "node:zlib";
import * as tar from "tar-stream";
import type { FakeRegistry } from "../../../machine/test/images/registry.ts";
import { docker, streamFromDocker } from "./docker.ts";
import { mirror, root } from "./images.ts";

export const odd = "cauldron-images-odd";

/** Builds the image, and puts it into a registry with each kind of compression. Returns the names there. */
export async function buildOddImage(registry: FakeRegistry): Promise<string[]> {
  docker("build", "--quiet", "--build-arg", `BASE=${mirror}/library/alpine`, "--tag", odd, `${root}/test/odd`);
  const files = await save(odd);
  const [{ Config, Layers }] = JSON.parse(files.get("manifest.json")!.toString()) as { Config: string; Layers: string[] }[];
  const config = JSON.parse(files.get(Config)!.toString());
  const layers = Layers.map((name) => withoutCompression(files.get(name)!));
  return (["none", "gzip", "zstd"] as const).map((compression) => {
    // With another comment, each one is an image of its own.
    registry.add(`odd:${compression}`, { layers, compression, config: { ...config, comment: compression } });
    return `${registry.host}/odd:${compression}`;
  });
}

/** Docker with containerd's storage saves layers as they came from the builder. */
const withoutCompression = (layer: Buffer): Buffer => (layer.readUInt16BE() === 0x1f8b ? gunzipSync(layer) : layer);

/** Reads the output of `docker save` into memory. */
async function save(image: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const { archive, done } = streamFromDocker("save", image);
  for await (const entry of archive.pipe(tar.extract())) {
    const parts: Buffer[] = [];
    for await (const part of entry as AsyncIterable<Buffer>) parts.push(part);
    files.set(entry.header.name, Buffer.concat(parts));
  }
  await done;
  return files;
}
