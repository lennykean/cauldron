/**
 * Pulls images in Chrome: `npm run browser`. What it stores there has to be the same as in Node,
 * which `npm run compare` has compared with Docker. With names, it only pulls those.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import type { Image, Layer, PullProgress } from "../../machine/src/types.ts";
import { startServer } from "../../server/serve.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { Chrome } from "./lib/chrome.ts";
import { fullName, mirror, openStore, platforms, pull, root, storeFolder } from "./lib/images.ts";

limitThisScript({ megabytes: 5000, seconds: 900 });

const wanted = process.argv.slice(2);
const names = wanted.length > 0 ? wanted : ["alpine", "python:3.13-alpine", "postgres:17-alpine", "node:24-alpine", "ghcr.io/stargz-containers/alpine:3.15.3-zstdchunked"];
const megabytes = ({ layers }: Image) => (layers.reduce((sum, { size }) => sum + size, 0) / 1e6).toFixed(1);

type Pulled = { time: number; image: Image; news: PullProgress[] };

/** The stores that the kernel and the next pull need, with the digests of their contents in Node. */
async function storesInNode({ id, layers }: Image): Promise<Record<string, string>> {
  const names = [
    `image-${id.slice(7)}.index`,
    `image-${id.slice(7)}.json`,
    ...layers.flatMap(({ digest }) => [`layer-${digest.slice(7)}.index`, `layer-${digest.slice(7)}.tar`]),
  ];
  const stores: Record<string, string> = {};
  for (const name of new Set(names.sort())) {
    const hash = createHash("sha256");
    for await (const data of createReadStream(`${storeFolder}/${name}`)) hash.update(data);
    stores[name] = hash.digest("hex");
  }
  return stores;
}

/** Without the list of images, which is not the same everywhere. */
function withoutList(stores: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(stores).filter(([name]) => !name.startsWith("images-")).sort());
}

const server = await startServer({
  folder: `${root}/dist/site`,
  port: 0,
  mirrors: { "docker.io": `http://${mirror}` },
});
const page = `${server.origin}/index.html`;
const profile = mkdtempSync(`${root}/cache/profile-`);
let chrome = await Chrome.start({ profile });
try {
  const store = await openStore();
  const inNode: Image[] = [];
  for (const name of names) inNode.push(await pull(store, name));
  store.close();

  let run = await chrome.open(page);
  for (const place of ["page", "worker"]) {
    const only = place === "page" ? names.slice(0, 1) : names;
    await run(place, "open", place);
    for (const [i, name] of only.entries()) {
      const { time, image, news }: Pulled = await run(place, "pull", fullName(name), platforms);
      assert.deepEqual(image, inNode[i]);
      assert.equal(news.filter(({ step }) => step === "found").length, new Set(image.layers.map(({ digest }) => digest)).size);
      console.log(`ok  ${name} on a ${place}: ${image.layers.length} layers, ${megabytes(image)} MB unpacked, ${time.toFixed(0)} ms`);
    }
    const expected = Object.assign({}, ...(await Promise.all(inNode.slice(0, only.length).map(storesInNode))));
    assert.deepEqual(withoutList(await run(place, "digests", place)), withoutList(expected));
    console.log(`ok  the same ${Object.keys(expected).length} stores as in Node, on a ${place}`);
  }

  for (const [place, count] of [["worker", 2], ["page", 1]] as const) {
    const some = inNode.slice(0, count);
    const ids = some.map(({ id }) => id).sort();
    const copies: Image[] = await run(place, "copy", "copy", ids);
    assert.deepEqual(copies.map(({ id }) => id).sort(), ids);
    const expected = Object.assign({}, ...(await Promise.all(some.map(storesInNode))));
    assert.deepEqual(withoutList(await run(place, "digests", "copy")), withoutList(expected));
    await run(place, "deleteFolder", "copy");
  }
  console.log("ok  the same stores again after images were copied to another folder, layer by layer");

  // What `docker build` makes: an image after every step, images without any layer, layers without
  // any file, and the same layer twice.
  const steps = 30;
  const built: { layers: number[]; images: number[]; image: Image } = await run("worker", "build", inNode[0].id, steps);
  assert.equal(built.image.layers.length, inNode[0].layers.length + steps);
  const empty: Layer = await run("worker", "addNothing");
  const large: Layer & { time: number } = await run("worker", "addFile", 300_000_000);
  for (const diff_ids of [[], [large, empty, large, empty].map(({ digest }) => digest)]) {
    const config = JSON.stringify({ architecture: "arm64", os: "linux", config: {}, rootfs: { type: "layers", diff_ids } });
    const image: Image = await run("worker", "addImage", config);
    assert.deepEqual(image.layers.map(({ digest }) => digest), diff_ids);
  }
  const most = (times: number[]) => `${Math.max(...times).toFixed(0)} ms`;
  console.log(`ok  ${steps} steps of a build on ${names[0]}: at most ${most(built.layers)} for the layer, ${most(built.images)} for the image`);
  console.log(`ok  a layer of ${(large.size / 1e6).toFixed(0)} MB that is not compressed: ${large.time.toFixed(0)} ms`);

  const list = await run("worker", "list");
  await chrome.close();
  chrome = await Chrome.start({ profile });
  run = await chrome.open(page);
  assert.deepEqual(await run("worker", "open", "worker"), list);
  console.log("ok  Chrome has them after a restart");

  for (const { id } of list) await run("worker", "remove", id);
  assert.deepEqual(withoutList(await run("worker", "digests", "worker")), {});
  console.log("ok  nothing is left after they were removed");

  // Kills Chrome in the middle of a pull, each time a bit later.
  const [name, expected] = [names.at(-2) ?? names[0], inNode.at(-2) ?? inNode[0]];
  let finished = 0;
  for (let round = 0; round < 8; round++) {
    run("worker", "pull", fullName(name), platforms).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 150 + round * 150));
    await chrome.kill();
    chrome = await Chrome.start({ profile });
    run = await chrome.open(page);
    finished += (await run("worker", "open", "worker")).length;
  }
  const { image, news }: Pulled = await run("worker", "pull", fullName(name), platforms);
  assert.deepEqual(image, expected);
  assert.deepEqual(withoutList(await run("worker", "digests", "worker")), await storesInNode(expected));
  const kept = news.filter(({ step }) => step === "exists").length;
  console.log(`ok  ${name} is complete after 8 kills (complete before the last pull: ${finished > 0 ? "yes" : `no, but ${kept} layers were`})`);

  await run("worker", "remove", image.id);
  const size = image.layers.reduce((sum, { size }) => sum + size, 0);
  await chrome.limitStorage(server.origin, (await run("worker", "usage")) + size / 2);
  await assert.rejects(run("worker", "pull", fullName(name), platforms), /no space left on device/);
  assert.deepEqual(withoutList(await run("worker", "digests", "worker")), {});
  console.log("ok  says so when there is no more room, and gives back what it has used");
} finally {
  await chrome.close();
  await server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
process.exit(0);
