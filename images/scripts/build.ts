/**
 * Builds into `dist`: `npm run build`, or only some of the parts, for example
 * `npm run build -- wasm`. Everybody else only needs `wasm`.
 */

import { copyFileSync, mkdirSync } from "node:fs";
import { root, run } from "./tools.ts";

const wasm = `${root}/target/wasm32-unknown-unknown/release`;

const parts: Record<string, () => void | Promise<void>> = {
  /** `dist/images.wasm`, for machine/src/images. Takes the result of another worktree if there is one. */
  wasm() {
    if (process.env.REUSE !== "no") {
      const sources = ["crates", "scripts", ".cargo", "Cargo.toml", "Cargo.lock"].map((path) => `images/${path}`);
      const command = [process.execPath, "images/scripts/build.ts", "wasm"];
      return run("node", "../tools/reuse.ts", "images", "--from", ...sources, "--to", "images/dist/images.wasm", "--", ...command);
    }
    run("cargo", "build", "--release", "--package", "wci-images-web", "--target", "wasm32-unknown-unknown");
    // `all-features`, because the module uses what .cargo/config.toml turns on.
    run("wasm-opt", "-O3", "--all-features", `${wasm}/wci_images_web.wasm`, "-o", "dist/images.wasm");
  },

  /** `dist/wci-images`, the test command for this PC. */
  command() {
    run("cargo", "build", "--release", "--package", "wci-images-command");
    copyFileSync(`${root}/target/release/wci-images`, `${root}/dist/wci-images`);
  },

  /** `dist/site`, a page with the image store. */
  async site() {
    await bundle("site", {
      "page": "test/browser/page.ts",
      "worker": "test/browser/worker.ts",
      // The names under which the platform looks for them.
      "images/worker": "../machine/src/images/worker.ts",
    });
    copyFileSync(`${root}/test/browser/index.html`, `${root}/dist/site/index.html`);
    copyFileSync(`${root}/dist/images.wasm`, `${root}/dist/site/images.wasm`);
  },

  /** `dist/volumes`, a page with volumes. */
  async volumes() {
    const name = "wci_images_web_tests";
    run("cargo", "build", "--release", "--package", "wci-images-web-tests", "--target", "wasm32-unknown-unknown");
    run("wasm-bindgen", "--target", "web", "--out-dir", "dist/bindings", `${wasm}/${name}.wasm`);
    await bundle("volumes", { page: "test/volumes/page.ts", worker: "test/volumes/worker.ts" });
    copyFileSync(`${root}/test/volumes/index.html`, `${root}/dist/volumes/index.html`);
    copyFileSync(`${root}/dist/bindings/${name}_bg.wasm`, `${root}/dist/volumes/${name}_bg.wasm`);
  },
};

async function bundle(folder: string, entryPoints: Record<string, string>): Promise<void> {
  const { build } = await import("esbuild");
  await build({
    absWorkingDir: root,
    entryPoints,
    bundle: true,
    format: "esm",
    conditions: ["browser"],
    target: "chrome137",
    outdir: `dist/${folder}`,
    logLevel: "warning",
  });
}

mkdirSync(`${root}/dist`, { recursive: true });
const wanted = process.argv.slice(2);
for (const [name, build] of Object.entries(parts)) {
  if (wanted.length === 0 || wanted.includes(name)) await build();
}
