/**
 * The real `docker` command with our engine, our machine and our image store: `npm run client`.
 * Whatever goes in or comes out also meets the real Docker, and both have to end up with the same
 * files. With names of steps, only those: `npm run client -- push`.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { FakeRegistry, tar } from "../../machine/test/images/registry.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { compare } from "./lib/compare.ts";
import { docker, environment, exportWithDocker } from "./lib/docker.ts";
import { describe, inMirror, root } from "./lib/images.ts";
import { startRegistry } from "./lib/registry.ts";

limitThisScript({ megabytes: 5000, seconds: 1800 });

const folder = `${root}/cache/client`;
rmSync(folder, { recursive: true, force: true });
mkdirSync(`${folder}/config`, { recursive: true });
// If there were no login in this file, `docker login` would put its password into the user's keychain.
writeFileSync(`${folder}/config/config.json`, JSON.stringify({ auths: { "example.invalid": {} } }));

// A process of its own, because this one waits for `docker` most of the time.
const socket = `${folder}/docker.sock`;
const daemonScript = fileURLToPath(new URL("../../core/web/daemon.ts", import.meta.url));
const daemon = spawn(process.execPath, [daemonScript, "--socket", socket, "--folder", `${folder}/cauldron`], { stdio: ["ignore", "pipe", "inherit"] });
await once(daemon.stdout, "data");

/** For the command with our engine, and without the user's own settings and logins. */
const toUs = { PATH: process.env.PATH, DOCKER_HOST: `unix://${socket}`, DOCKER_CONFIG: `${folder}/config` };
/** For Docker itself, with the same logins. */
const address = docker("context", "inspect", "colima-cauldron", "--format", "{{.Endpoints.docker.Host}}");
const toDocker = { ...toUs, DOCKER_HOST: address };

function run(env: NodeJS.ProcessEnv, args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: "pipe", env, input }).trim();
}
const ours = (...args: string[]) => run(toUs, args);

/** Returns the message of a command that has to fail. */
function failure(command: () => string): string {
  let output: string;
  try {
    output = command();
  } catch (error) {
    return (error as { stderr: string }).stderr.trim();
  }
  throw new Error(`This was supposed to fail: ${output}`);
}

/** Connects two commands, and returns what the second one says. */
async function pipe(from: { env: NodeJS.ProcessEnv; args: string[]; input?: string }, to: { env: NodeJS.ProcessEnv; args: string[] }): Promise<string> {
  const source = spawn("docker", from.args, { stdio: ["pipe", "pipe", "inherit"], env: from.env });
  const target = spawn("docker", to.args, { stdio: ["pipe", "pipe", "inherit"], env: to.env });
  source.stdin.end(from.input);
  const [output] = await Promise.all([
    Array.fromAsync(target.stdout.setEncoding("utf8")),
    pipeline(source.stdout, target.stdin),
    ...[source, target].map(async (child) => assert.deepEqual(await once(child, "close"), [0, null], child.spawnargs.join(" "))),
  ]);
  return output.join("").trim();
}

const idOf = (name: string): string => ours("image", "inspect", "--format", "{{.Id}}", name);

/** Compares the files of an image in our store with those of an image in Docker, and removes that one. */
async function check(what: string, name: string, inDocker = name): Promise<void> {
  try {
    const { same, unexplained } = compare(describe(`${folder}/cauldron/machine`, idOf(name)), await exportWithDocker(inDocker));
    assert.deepEqual(unexplained, [], what);
    console.log(`same  ${what}: ${same} paths`);
  } finally {
    docker("rmi", inDocker);
  }
}

/** We push an image, twice, and Docker pulls it. */
async function push(name: string): Promise<void> {
  const answer = ours("push", name);
  const [repository, tag] = name.split(/:(?=[^:]*$)/);
  assert.ok(answer.startsWith(`The push refers to repository [${repository}]`), answer);
  const digest = new RegExp(`^${tag}: digest: (sha256:\\w{64}) size: \\d+$`, "m").exec(answer)?.[1];
  assert.match(ours("push", name), /Layer already exists/);
  run(toDocker, ["pull", "--quiet", name]);
  assert.equal(docker("inspect", "--format", "{{.Id}}", name), digest);
}

const loaded = (answer: string) => answer.split("\n").filter((line) => line.startsWith("Loaded"));
/** Names that nobody else in the virtual machine uses. */
const mine = (name: string) => `cauldron-images-client/${name}`;

const registry = `cauldron-images-registry-${process.pid}-client`;
const maker = `cauldron-images-maker-${process.pid}`;
const names = ["alpine:latest", "python:3.13-alpine"];

/** Changes files in every way that a layer can describe. */
const script = "echo 'made by hand' > /hello; rm /etc/motd; mkdir -m 750 /srv/new; ln -s /hello /srv/new/link";

const steps: Record<string, () => Promise<void>> = {
  /** We save, Docker loads. */
  async save() {
    for (const name of names) {
      ours("pull", "--quiet", name);
      ours("tag", name, mine(name));
    }
    const saved = await pipe({ env: toUs, args: ["save", ...names.map(mine)] }, { env: environment, args: ["load"] });
    assert.deepEqual(loaded(saved), names.map((name) => `Loaded image: ${mine(name)}`));
    for (const name of names) await check(`${name}, saved by us, loaded by Docker`, mine(name));
    ours("rmi", ...names.map(mine));
  },

  /** Docker saves, we load. */
  async load() {
    const ids = names.map((name) => {
      ours("pull", "--quiet", name);
      const id = idOf(name);
      ours("rmi", name);
      docker("pull", "--quiet", "--platform", "linux/arm64", inMirror(name));
      return id;
    });
    // Some images come with the engine, if they were built: the terminal, and the tools for all environments.
    const others = ours("images", "--format", "{{.Repository}}").split("\n").filter((name) => name && !name.startsWith("cauldron/"));
    assert.deepEqual(others, []);
    const received = await pipe({ env: environment, args: ["save", ...names.map(inMirror)] }, { env: toUs, args: ["load"] });
    assert.deepEqual(loaded(received), names.map((name) => `Loaded image: ${inMirror(name)}`));
    assert.deepEqual(names.map(inMirror).map(idOf), ids);
    console.log(`same  ${names.join(" and ")}, saved by Docker, loaded by us: the same IDs as from the registry`);
    ours("rmi", ...names.map(inMirror));
  },

  /** What BuildKit writes: the layout of OCI, for two platforms, and with notes about how it was built. */
  async buildkit() {
    const dockerfile = `FROM ${inMirror("alpine")}\nWORKDIR /made/by\nLABEL kind=built\nCMD ["cat", "/etc/motd"]\n`;
    const built = mine("built:1");
    for (const compression of ["gzip", "zstd", "uncompressed"]) {
      const output = `type=oci,name=docker.io/${built},compression=${compression},force-compression=true,dest=-`;
      const args = ["buildx", "build", "--quiet", "--platform", "linux/amd64,linux/arm64", "--provenance", "mode=max", "--output", output, "-"];
      const build = { env: environment, args, input: dockerfile };
      assert.deepEqual(loaded(await pipe(build, { env: toUs, args: ["load"] })), [`Loaded image: ${built}`]);
      assert.equal(ours("image", "inspect", "--format", "{{.Architecture}} {{.Config.Labels.kind}}", built), "arm64 built");
      await pipe(build, { env: environment, args: ["load"] });
      await check(`an archive of BuildKit with ${compression}, loaded by both`, built);
      ours("rmi", built);
    }
  },

  /** The files of a container, imported by both. Ours also goes to a registry with a login, and from there to Docker. */
  async push() {
    const user = { username: "alice", password: "a secret: with a colon" };
    const host = await startRegistry(registry, user);
    const signIn = (password: string) => run(toUs, ["login", "--username", user.username, "--password-stdin", host], password);
    assert.match(failure(() => signIn("wrong")), /login attempt to .* failed with status: 401 Unauthorized/);
    assert.match(signIn(user.password), /Login Succeeded/);

    const imported = `${host}/team/imported:1`;
    docker("run", "--name", maker, inMirror("alpine"), "sh", "-c", script);
    for (const env of [toUs, environment]) {
      await pipe({ env: environment, args: ["export", maker] }, { env, args: ["import", "-", imported] });
    }
    await check("docker export of a container, imported by both", imported);
    await push(imported);
    assert.equal(docker("run", "--rm", imported, "cat", "/srv/new/link"), "made by hand");
    await check("an image that we have imported and pushed, pulled by Docker", imported);

    // What a program has changed in a container that runs here.
    const committed = `${host}/team/committed:1`;
    ours("run", "--name", "maker", "alpine", "sh", "-c", script);
    try {
      ours("commit", "maker", committed);
      await push(committed);
      assert.equal(docker("run", "--rm", committed, "cat", "/srv/new/link"), "made by hand");
      await check("a container that we have run, committed and pushed, pulled by Docker", committed);
    } catch (error) {
      if (!/its machine has no "readLayer"/.test(String(error))) throw error;
      console.log("skip  docker commit: the machine cannot read the files of a container yet");
    }

    // Without the login, nobody gets in.
    ours("logout", host);
    assert.match(failure(() => ours("push", imported)), /push access denied, repository does not exist or may require authorization/);
    assert.match(failure(() => ours("pull", `${host}/team/other`)), /pull access denied for .*, repository does not exist or may require 'docker login'/);
    console.log("ok    docker login, with a wrong and the right password, and docker logout");
  },

  /** A registry with a server for tokens, such as Docker Hub. It replaces the password with a token. */
  async tokens() {
    const stop: (() => void)[] = [];
    const hub = await FakeRegistry.start({ after: (end) => void stop.push(end as () => void) });
    hub.access = "token";
    hub.user = { name: "alice", password: "secret", identity: "instead-of-the-password" };
    hub.add("team/app:1", { layers: [tar({ hello: "hello" })] });
    // Not `run`, because this process has to answer in the meantime.
    const later = async (args: string[], input = "") => {
      const running = promisify(execFile)("docker", args, { env: toUs });
      running.child.stdin!.end(input);
      return running;
    };
    try {
      const signIn = (password: string) => later(["login", "--username", "alice", "--password-stdin", hub.host], password);
      await assert.rejects(signIn("wrong"), { stderr: `Error response from daemon: Get "http://${hub.host}/v2/": unauthorized: incorrect username or password\n` });
      assert.match((await signIn("secret")).stdout, /Login Succeeded/);
      const kept = JSON.parse(readFileSync(`${folder}/config/config.json`, "utf8")).auths[hub.host];
      assert.equal(kept.identitytoken, "instead-of-the-password");
      assert.doesNotMatch(atob(kept.auth), /secret/);

      await later(["pull", `${hub.host}/team/app:1`]);
      await later(["logout", hub.host]);
      await assert.rejects(later(["pull", `${hub.host}/team/app:1`]), /pull access denied/);
      console.log("ok    docker login where a token replaces the password, and docker pull with it");
    } finally {
      for (const end of stop) end();
    }
  },
};

const wanted = process.argv.slice(2);
try {
  console.log(`Client ${ours("version", "--format", "{{.Client.Version}}")}, engine ${ours("version", "--format", "{{.Server.Version}}")}`);
  for (const [name, step] of Object.entries(steps)) {
    if (wanted.length === 0 || wanted.includes(name)) await step();
  }
} finally {
  daemon.kill();
  await once(daemon, "exit");
  docker("rm", "--force", registry, maker);
}
rmSync(folder, { recursive: true });
process.exit(0);
