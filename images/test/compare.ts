/**
 * Pulls images, and compares their files with Docker's: `npm run compare`. With names, only those:
 * `npm run compare -- alpine`. `own` stands for the two images that are made here.
 */

import { finish } from "../../tools/finish.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { FakeRegistry } from "../../machine/test/images/registry.ts";
import { checkThatDamageIsFound, compare } from "./lib/compare.ts";
import { docker, exportWithDocker } from "./lib/docker.ts";
import { checkRefused, implied, loadHandmadeImage } from "./lib/handmade.ts";
import { describe, images, type Listing, mirror, openStore, platformOf, platforms, pull, storeFolder } from "./lib/images.ts";
import { buildOddImage, odd } from "./lib/odd.ts";

limitThisScript({ megabytes: 4000, seconds: 1800 });

const explain = process.argv.includes("--explain");
const wanted = process.argv.slice(2).filter((word) => !word.startsWith("--"));
const store = await openStore();
let failed = false;

/** Compares an image in our store with what Docker says about it. */
function check(name: string, id: string, docker: Listing, implied: string[] = []): void {
  const ours = describe(storeFolder, id);
  const { same, explained, unexplained } = compare(ours, docker, implied);
  checkThatDamageIsFound(ours, docker);
  const megabytes = [...ours.values()].reduce((sum, { sameFileAs, size = 0 }) => sum + (sameFileAs ? 0 : size), 0) / 1e6;
  console.log(
    `${unexplained.length ? "DIFFERENT" : "same"}  ${name}: ${same} paths and ${megabytes.toFixed(1)} MB are identical, ` +
      `${explained.length} differences are explained`,
  );
  if (explain) for (const line of explained) console.log(`        ${line}`);
  for (const line of unexplained.slice(0, 20)) console.log(`  ${line}`);
  if (unexplained.length > 20) console.log(`  and ${unexplained.length - 20} more`);
  failed ||= unexplained.length > 0;
}

for (const name of (wanted.length > 0 ? wanted : images).filter((name) => name !== "own")) {
  for (const wanted of name === "alpine" ? [platforms, ["linux/amd64"]] : [platforms]) {
    const image = await pull(store, name, wanted);
    const platform = platformOf(image);
    // With the digest, Docker uses exactly the same one.
    const inDocker = image.digests[0].replace(/^docker\.io\//, `${mirror}/`);
    docker("pull", "--quiet", "--platform", platform, inDocker);
    check(`${name} ${platform}`, image.id, await exportWithDocker(inDocker, platform));
  }
}

if (wanted.length === 0 || wanted.includes("own")) {
  const registry = await FakeRegistry.start({ after() {} });
  const names = await buildOddImage(registry);
  const expected = await exportWithDocker(odd);
  for (const name of names) check(name, (await pull(store, name)).id, expected);

  const handmade = await loadHandmadeImage(registry);
  check(handmade.image, (await pull(store, handmade.image)).id, handmade.docker, implied);
  await checkRefused(registry, (name) => pull(store, name));

  // The next run has a registry with another port.
  for (const { id, names } of await store.list()) if (names[0]?.startsWith(registry.host)) await store.remove(id);
}
store.close();
await finish(failed ? 1 : 0);
