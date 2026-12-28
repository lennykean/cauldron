/** Layers that Docker's own builder never writes, but that other tools could. */

import * as tar from "tar-stream";
import type { FakeRegistry } from "../../../machine/test/images/registry.ts";
import { docker, exportWithDocker, load } from "./docker.ts";
import type { Listing } from "./images.ts";

const name = "cauldron-images-handmade";

/** A path, what is special about it, and its contents. */
type Entry = [path: string, header?: Partial<tar.Header>, data?: string];

const directory = (mode = 0o755, uid = 0): Partial<tar.Header> => ({ type: "directory", mode, uid });
const symlink = (linkname: string): Partial<tar.Header> => ({ type: "symlink", linkname });
const link = (linkname: string): Partial<tar.Header> => ({ type: "link", linkname, mode: 0o755, uid: 7 });

/** Two layers for each case. Everything is in a directory with the name of the case. */
const cases: Record<string, [bottom: Entry[], top: Entry[]]> = {
  "deleted-and-new": [
    [["d", directory()], ["d/old"]],
    [[".wh.d"], ["d", directory(0o700)], ["d/new"]],
  ],
  "deleted-nothing": [[["a"]], [[".wh.nope"], ["b"]]],
  "implied": [[["d", directory(0o700, 5)]], [["d/e/new"]]],
  "implied-over-symlink": [[["real", directory()], ["real/f"], ["d", symlink("real")]], [["d/new"]]],
  "opaque-only": [[["d", directory(0o700)], ["d/old"]], [["d/.wh..wh..opq"], ["d/new"]]],
  "opaque-last": [[["d", directory()], ["d/old"]], [["d", directory()], ["d/new"], ["d/.wh..wh..opq"]]],
  "through-symlink": [
    [["real", directory()], ["one", symlink("real")], ["one/f"], ["two", symlink("/through-symlink/real")]],
    [["real", directory()], ["three", symlink("real")], ["three/g"]],
  ],
  // A hard link can have other attributes than its target. The last ones count.
  "hard-link": [[["a", {}, "data"], ["b", link("hard-link/a")], ["s", symlink("a")], ["t", link("hard-link/s")]], []],
  "times": [[["before-1970", { mtime: new Date(-5000) }], ["future", { mtime: new Date(9e12) }]], []],
  "names": [[["./a"], ["c/../b"], ["//c"], ["../../above-the-top"]], []],
};

/** Directories that a layer above has files in, without describing them. */
export const implied = ["/implied/d", "/implied/d/e", "/implied-over-symlink/d", "/opaque-only/d"];

/** Docker does not accept these layers, and neither do we. */
const refused: Record<string, Entry[][]> = {
  "a hard link to a file in a lower layer": [[["a"]], [["b", { type: "link", linkname: "a" }]]],
  "a hard link in front of its target": [[["b", { type: "link", linkname: "a" }], ["a"]]],
};

/** Loads the layers into Docker and into a registry. Returns what Docker makes of them. */
export async function loadHandmadeImage(registry: FakeRegistry): Promise<{ image: string; docker: Listing }> {
  const layers = ([0, 1] as const).map((layer) =>
    Object.entries(cases).flatMap(([name, both]): Entry[] => [
      [name, directory()],
      ...both[layer].map(([path, ...rest]): Entry => [`${name}/${path}`, ...rest]),
    ]),
  );
  const { image, error } = await put(registry, layers);
  if (error) throw new Error(`Docker does not accept the handmade layers: ${error}`);
  try {
    return { image, docker: await exportWithDocker(name) };
  } finally {
    docker("rmi", name);
  }
}

/** Checks that Docker and `pull` both refuse the layers above. */
export async function checkRefused(registry: FakeRegistry, pull: (image: string) => Promise<unknown>): Promise<void> {
  for (const [what, layers] of Object.entries(refused)) {
    const { image, error } = await put(registry, layers);
    // It can be there even so. See `load`.
    if (docker("images", "--quiet", name)) docker("rmi", name);
    const ours = await pull(image).then(() => undefined, (error: Error) => error.message);
    if (!error !== !ours) {
      throw new Error(`${what}: Docker ${error ? `says ${error}` : "accepts it"}, and we ${ours ? `say ${ours}` : "accept it"}`);
    }
  }
}

/** Returns the name in the registry, and Docker's error message if it does not accept the image. */
async function put(registry: FakeRegistry, entries: Entry[][]): Promise<{ image: string; error?: string }> {
  const layers = await Promise.all(entries.map(pack));
  const { id } = registry.add("handmade:1", { layers });
  const names = layers.map((_, index) => `${index}.tar`);
  const manifest = [{ Config: "config.json", RepoTags: [`${name}:latest`], Layers: names }];
  const archive = await pack([
    ["manifest.json", {}, JSON.stringify(manifest)],
    ["config.json", {}, registry.blobs.get(id)!.toString()],
    ...layers.map((data, index): Entry => [names[index], {}, data.toString("latin1")]),
  ]);
  return { image: `${registry.host}/handmade:1`, error: load(archive) };
}

async function pack(entries: Entry[]): Promise<Buffer> {
  const archive = tar.pack();
  for (const [name, header, data = ""] of entries) {
    const usual = { mode: 0o644, uid: 0, gid: 0, mtime: new Date(1.6e12) };
    archive.entry({ name, ...usual, ...header }, Buffer.from(data, "latin1"));
  }
  archive.finalize();
  const parts: Buffer[] = [];
  for await (const part of archive as AsyncIterable<Buffer>) parts.push(part);
  return Buffer.concat(parts);
}
