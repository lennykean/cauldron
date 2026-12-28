/**
 * Mounts volumes and containers in a real Linux through FUSE, and runs pjdfstest and fsx on them:
 * `npm run linux`, or only one of them: `npm run linux -- volume`.
 *
 * The container gets /dev/fuse and the right to mount, but never --privileged. The first run
 * builds its image, which takes several minutes.
 */

import { cpSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mirror, openStore, pull, root, storeFolder } from "./lib/images.ts";

const image = "cauldron-images-linux";
const environment = { ...process.env, DOCKER_CONTEXT: "colima-cauldron" };

function run(...args: string[]): void {
  const { status } = spawnSync("docker", args, { cwd: root, stdio: "inherit", env: environment });
  if (status !== 0) process.exit(status ?? 1);
}

const wanted = process.argv.slice(2);
const store = await openStore();
const { id, layers } = await pull(store, "alpine");
store.close();
const folder = `${root}/cache/linux`;
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
for (const name of [`image-${id.slice(7)}.index`, ...layers.map(({ digest }) => `layer-${digest.slice(7)}.tar`)]) {
  cpSync(`${storeFolder}/${name}`, `${folder}/${name}`);
}

run("build", "--quiet", "--build-arg", `MIRROR=${mirror}`, "--tag", image, "test/linux");
for (const mode of ["volume", "container", "worker"]) {
  if (wanted.length > 0 && !wanted.includes(mode)) continue;
  console.log(`\n${mode}`);
  run(
    ...["run", "--rm", "--name", `cauldron-images-linux-${process.pid}`, "--memory", "4g"],
    ...["--device", "/dev/fuse", "--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined"],
    ...["--volume", `${root}:/work:ro`, "--volume", `${folder}:/image:ro`, "--volume", "cauldron-images-target:/target"],
    ...[image, "bash", "/work/test/linux/run.sh", mode, id],
  );
}
