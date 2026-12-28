/**
 * Compares the time of a first pull with Docker's: `npm run speed`. With names, only those images.
 *
 * All get the same image from the same registry on this computer, so the network does not matter.
 * Docker is in the virtual machine with the registry, and our way there is longer. The images are
 * copies with one more file in each layer, because Docker has the layers of the original already.
 */

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import type { Bytes, Image } from "../../machine/src/types.ts";
import type { ImageStore } from "../../machine/src/images.ts";
import { tar } from "../../machine/test/images/registry.ts";
import { type CauldronServer, startServer } from "../../server/serve.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { Chrome } from "./lib/chrome.ts";
import { docker } from "./lib/docker.ts";
import { openStore, platforms, pull, root } from "./lib/images.ts";
import { startRegistry } from "./lib/registry.ts";

limitThisScript({ megabytes: 4000, seconds: 1700 });

const wanted = process.argv.slice(2);
const names = wanted.length > 0 ? wanted : ["alpine", "python:3.13-alpine", "nginx", "postgres:17-alpine", "node:24-alpine"];
const rounds = 4;
const seconds = (time: number) => (time / 1000).toFixed(2);

const temporary = () => mkdtempSync(`${root}/cache/speed-`);
const drop = (folder: string) => rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

/** Puts one more file at the start of an archive. */
async function* withFile(archive: Bytes): AsyncGenerator<Uint8Array> {
  const file = tar({ [`cauldron-${randomUUID()}`]: "" });
  yield file.subarray(0, file.length - 1024); // Without the end of that archive.
  yield* archive;
}

/** Makes an image that nobody has. */
async function copy(store: ImageStore, { config, layers }: Image): Promise<Image> {
  const added: string[] = [];
  for (const { digest } of layers) {
    const archive = Readable.toWeb(Readable.from(withFile(await store.readLayer(digest)))) as unknown as Bytes;
    added.push((await store.addLayer(archive)).digest);
  }
  return store.addImage(JSON.stringify({ ...JSON.parse(config), rootfs: { type: "layers", diff_ids: added } }));
}

async function inDocker(name: string): Promise<number[]> {
  const start = performance.now();
  docker("pull", "--quiet", name);
  const time = performance.now() - start;
  docker("rmi", name);
  return [time];
}

async function inNode(name: string): Promise<number[]> {
  const folder = temporary();
  const store = await openStore(folder);
  const start = performance.now();
  await store.pull({ name, platforms, login: null }, () => {});
  const time = performance.now() - start;
  store.close();
  drop(folder);
  return [time];
}

/** Twice: the second time, the server has everything on its disk. */
async function inChrome(name: string): Promise<number[]> {
  const cache = temporary();
  const server: CauldronServer = await startServer({ folder: `${root}/dist/site`, port: 0, cache, allow: ["127.0.0.1"] });
  const chrome = await Chrome.start();
  try {
    const run = await chrome.open(`${server.origin}/index.html`);
    const times: number[] = [];
    for (const folder of ["first", "second"]) {
      await run("worker", "open", folder);
      times.push((await run("worker", "pull", name, platforms)).time);
    }
    return times;
  } finally {
    await chrome.close();
    await server.close();
    drop(cache);
  }
}

const container = `cauldron-images-registry-${process.pid}-speed`;
const folder = temporary();
const store = await openStore(folder);
try {
  const host = await startRegistry(container);
  console.log("| Image | Layers | Unpacked | Docker | Chrome | Chrome, if the server has it | Node |\n|---|---|---|---|---|---|---|");
  for (const name of names) {
    const image = await copy(store, await pull(store, name));
    const copied = `${host}/speed/${name}`;
    await store.push({ id: image.id, name: copied, login: null }, () => {});
    const times: number[][] = [[], [], [], []];
    for (let round = 0; round < rounds; round++) {
      const ways = [
        async () => times[0].push(...(await inDocker(copied))),
        async () => (await inChrome(copied)).forEach((time, i) => times[1 + i].push(time)),
        async () => times[3].push(...(await inNode(copied))),
      ];
      // In another order each time. The registry may be faster if it has just read the same.
      for (let i = 0; i < ways.length; i++) await ways[(i + round) % ways.length]();
    }
    const size = image.layers.reduce((sum, { size }) => sum + size, 0) / 1e6;
    // Others use this computer too, and the best time has the least of them in it.
    const shown = times.map((all) => `${seconds(Math.min(...all))} s (up to ${seconds(Math.max(...all))})`);
    console.log(`| \`${name}\` | ${image.layers.length} | ${size.toFixed(0)} MB | ${shown.join(" | ")} |`);
  }
} finally {
  docker("rm", "--force", container);
  store.close();
  drop(folder);
}
process.exit(0);
