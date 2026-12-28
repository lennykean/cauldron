/** Docker's own view of an image: `docker create` and `docker export`, in the project's virtual machine. */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { Readable } from "node:stream";
import * as tar from "tar-stream";
import { type Item, type Listing, root } from "./images.ts";

export const environment = { ...process.env, DOCKER_CONTEXT: "colima-cauldron" };

export function docker(...args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 28, env: environment });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

/** Starts a command whose output is an archive. */
export function streamFromDocker(...args: string[]): { archive: Readable; done: Promise<void> } {
  const child = spawn("docker", args, { stdio: ["ignore", "pipe", "inherit"], env: environment });
  const done = new Promise<void>((resolve, reject) =>
    child.on("close", (status) => (status === 0 ? resolve() : reject(new Error(`docker ${args.join(" ")} has failed`)))),
  );
  done.catch(() => {});
  return { archive: child.stdout, done };
}

/** Returns Docker's error message, or nothing if it accepts the archive. */
export function load(archive: Buffer): string | undefined {
  const { status, stdout, stderr } = spawnSync("docker", ["load"], { input: archive, encoding: "utf8", env: environment });
  if (status !== 0) return stderr;
  // Docker keeps an image that it cannot unpack, and only mentions it.
  return /^Error unpacking image.*/m.exec(stdout)?.[0];
}

/** Creates a container from an image, exports its files, and reads the result. The container never runs. */
export async function exportWithDocker(image: string, platform = "linux/arm64"): Promise<Listing> {
  const container = `cauldron-images-export-${process.pid}`;
  docker("create", "--name", container, "--platform", platform, image, "true");
  try {
    const { archive, done } = streamFromDocker("export", container);
    const listing = await readArchive(archive);
    await done;
    return listing;
  } finally {
    docker("rm", container);
  }
}

// tar-stream reads extended records as UTF-8. Names and attributes can be any bytes, so this reads
// them one byte per character, like the rest.
const headers = createRequire(import.meta.url)(`${root}/node_modules/tar-stream/headers.js`);
headers.decodePax = (data: Buffer): Record<string, string> => {
  const records: Record<string, string> = {};
  for (let at = 0; at < data.length; ) {
    const length = parseInt(data.toString("latin1", at, at + 20), 10);
    const record = data.toString("latin1", data.indexOf(" ", at) + 1, at + length - 1);
    records[record.slice(0, record.indexOf("="))] = record.slice(record.indexOf("=") + 1);
    at += length;
  }
  return records;
};

const types: Record<string, string> = {
  "file": "file",
  "directory": "directory",
  "symlink": "symlink",
  "character-device": "character device",
  "block-device": "block device",
  "fifo": "pipe",
};

/** Reads a tar archive with a library that has nothing to do with our own reader. */
export async function readArchive(archive: Readable): Promise<Listing> {
  const listing: Listing = new Map();
  // The library's types do not mention this option.
  const extract = tar.extract({ filenameEncoding: "latin1" } as object);
  archive.on("error", (error) => extract.destroy(error)).pipe(extract);
  for await (const entry of extract) {
    const header = entry.header;
    const pax = (header.pax ?? {}) as Record<string, string>;
    const path = `/${header.name.replace(/^\.?\/+|\/+$/g, "")}`;
    if (header.type === "link") {
      const target = `/${header.linkname!.replace(/^\/+/, "")}`;
      listing.set(path, { ...listing.get(target)!, path, sameFileAs: target });
      entry.resume();
      continue;
    }
    const type = types[header.type!];
    if (!type) throw new Error(`${path} has the unknown type ${header.type}`);
    const item: Item = {
      path,
      type,
      mode: header.mode!,
      owner: Number(pax.uid ?? header.uid),
      group: Number(pax.gid ?? header.gid),
      modified: Math.floor(Number(pax.mtime ?? header.mtime!.getTime() / 1000)),
    };
    if (type === "file") {
      const hash = createHash("sha256");
      let size = 0;
      for await (const data of entry as AsyncIterable<Buffer>) {
        hash.update(data);
        size += data.length;
      }
      item.size = size;
      item.sha256 = hash.digest("hex");
    } else {
      entry.resume();
    }
    if (type === "symlink") item.target = header.linkname!;
    if (type.endsWith("device")) item.device = `${header.devmajor}:${header.devminor}`;
    const xattrs = Object.entries(pax)
      .filter(([key]) => key.startsWith("SCHILY.xattr."))
      .map(([key, value]) => [key.slice("SCHILY.xattr.".length), value] as const);
    if (xattrs.length) item.xattrs = Object.fromEntries(xattrs.sort());
    listing.set(path, item);
  }
  return listing;
}
