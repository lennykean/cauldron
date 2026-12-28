/**
 * Pushes images to a real registry, with and without a login: `npm run push`, or only one of the
 * two with `npm run push -- login` or `open`. Docker pulls them from there and has to end up with
 * the same files. The other way round, our store pulls what Docker has pushed. Chrome does the same
 * through the page's server.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Image, PushProgress } from "../../machine/src/types.ts";
import { tar } from "../../machine/test/images/registry.ts";
import { startServer } from "../../server/serve.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { Chrome } from "./lib/chrome.ts";
import { compare } from "./lib/compare.ts";
import { docker, exportWithDocker } from "./lib/docker.ts";
import { describe, fullName, inMirror, mirror, openStore, platforms, pull, root } from "./lib/images.ts";
import { startRegistry } from "./lib/registry.ts";

limitThisScript({ megabytes: 3000, seconds: 1800 });

const registries = process.argv.length > 2 ? process.argv.slice(2) : ["open", "login"];

const user = { username: "alice", password: "a secret: with a colon" };

const folder = `${root}/cache/push`;
rmSync(folder, { recursive: true, force: true });
mkdirSync(`${folder}/docker`, { recursive: true });

/** Docker with a login that is only for these tests, and not in the user's own configuration. */
const address = docker("context", "inspect", "colima-cauldron", "--format", "{{.Endpoints.docker.Host}}");
const withLogin = (...args: string[]) =>
  execFileSync("docker", ["--config", `${folder}/docker`, "--host", address, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } }).trim();

const steps = (news: PushProgress[], layer: string) =>
  [...new Set(news.filter((piece) => piece.layer === layer).map(({ step }) => step))].join(" ");

const store = await openStore(folder);

/** Lets Docker pull what was pushed, and compares it with the image in our store. */
async function check(what: string, { id }: Image, name: string, digest: string): Promise<void> {
  withLogin("pull", "--quiet", name);
  try {
    assert.equal(docker("inspect", "--format", "{{.Id}}", name), digest);
    const { same, unexplained } = compare(describe(folder, id), await exportWithDocker(name));
    assert.deepEqual(unexplained, [], what);
    console.log(`same  ${what}: Docker has pulled ${same} paths, and the same digest`);
  } finally {
    docker("rmi", name);
  }
}

const profile = mkdtempSync(`${root}/cache/profile-`);
const containers: string[] = [];
const chrome = await Chrome.start({ profile });
const server = await startServer({ folder: `${root}/dist/site`, port: 0, mirrors: { "docker.io": `http://${mirror}` }, allow: ["127.0.0.1"] });
try {
  const alpine = await pull(store, "alpine");
  const python = await pull(store, "python:3.13-alpine");
  // The same as `docker commit`: one more layer on top of alpine.
  const layer = new Blob([new Uint8Array(tar({ "hello": "hello\n", "etc/.wh.motd": "" }))]);
  const { digest: added } = await store.addLayer(layer.stream());
  const config = JSON.parse(alpine.config);
  config.rootfs.diff_ids.push(added);
  const own = await store.addImage(JSON.stringify(config));
  const [base] = alpine.layers;

  for (const registry of registries) {
    const needsLogin = registry === "login";
    const kind = needsLogin ? "a registry with a login" : "a registry without a login";
    const container = `cauldron-images-registry-${process.pid}-${registry}`;
    containers.push(container);
    const host = await startRegistry(container, needsLogin ? user : undefined);
    const login = needsLogin ? Buffer.from(JSON.stringify({ ...user, serveraddress: host })).toString("base64url") : null;
    const auth = btoa(`${user.username}:${user.password}`);
    writeFileSync(`${folder}/docker/config.json`, JSON.stringify({ auths: needsLogin ? { [host]: { auth } } : {} }), { mode: 0o600 });
    const push = async (image: Image, name: string) => {
      const news: PushProgress[] = [];
      return { ...(await store.push({ id: image.id, name: `${host}/${name}`, login }, (piece) => news.push(piece))), news };
    };

    const first = await push(alpine, "test/alpine:1");
    assert.equal(steps(first.news, base.digest), "found uploading finished");
    await check(`alpine, pushed to ${kind}`, alpine, `${host}/test/alpine:1`, first.digest);

    const again = await push(alpine, "test/alpine:2");
    assert.equal(again.digest, first.digest);
    assert.equal(steps(again.news, base.digest), "found exists");

    const ours = await push(own, "test/own:1");
    assert.equal(steps(ours.news, base.digest), "found mounted");
    assert.equal(steps(ours.news, added), "found uploading finished");
    await check("alpine with one more layer, and its own layer taken over", own, `${host}/test/own:1`, ours.digest);

    // Docker pushes, and we pull.
    const theirs = `${host}/test/by-docker:1`;
    docker("pull", "--quiet", "--platform", "linux/arm64", inMirror("python:3.13-alpine"));
    docker("tag", inMirror("python:3.13-alpine"), theirs);
    try {
      withLogin("push", "--quiet", "--platform", "linux/arm64", theirs);
    } finally {
      docker("rmi", theirs);
    }
    const other = await openStore(`${folder}/other`);
    const wanted = { name: theirs, platforms };
    if (needsLogin) {
      await assert.rejects(other.pull({ ...wanted, login: null }, () => {}), /pull access denied for .*, repository does not exist or may require 'docker login'/);
      await assert.rejects(store.push({ id: own.id, name: `${host}/test/no:1`, login: null }, () => {}), /push access denied/);
    }
    const pulled = await other.pull({ ...wanted, login }, () => {});
    assert.deepEqual([pulled.id, pulled.layers], [python.id, python.layers]);
    other.close();
    rmSync(`${folder}/other`, { recursive: true });
    console.log(`same  python:3.13-alpine, pushed by Docker to ${kind}, pulled by us`);

    // Chrome cannot reach the registry itself.
    const run = await chrome.open(`${server.origin}/index.html`);
    await run("worker", "open", "worker");
    if (needsLogin) {
      assert.deepEqual(await run("worker", "checkLogin", host, login), { identityToken: "" });
      const wrong = Buffer.from(JSON.stringify({ ...user, password: "wrong" })).toString("base64url");
      await assert.rejects(run("worker", "checkLogin", host, wrong), /login attempt to .* failed with status: 401 Unauthorized/);
      console.log("ok    Chrome finds out whether a registry accepts a login");
    }
    await run("worker", "pull", fullName("python:3.13-alpine"), platforms);
    const fromChrome: { time: number; digest: string; news: PushProgress[] } = await run("worker", "push", python.id, `${host}/test/from-chrome:1`, login);
    const parts = fromChrome.news.filter(({ step }) => step === "uploading").length;
    assert.ok(parts > python.layers.length, "progress in between");
    const megabytes = python.layers.reduce((sum, { size }) => sum + size, 0) / 1e6;
    await check(`python:3.13-alpine, pushed from Chrome to ${kind} (${megabytes.toFixed(1)} MB in ${fromChrome.time.toFixed(0)} ms)`, python, `${host}/test/from-chrome:1`, fromChrome.digest);
  }
} finally {
  await chrome.close();
  await server.close();
  for (const container of containers) docker("rm", "--force", container);
  store.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
rmSync(folder, { recursive: true });
process.exit(0);
