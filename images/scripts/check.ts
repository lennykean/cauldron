/** Checks types, formatting and common mistakes: `npm run check`. With `--rust` only what is in Rust. */

import { run } from "./tools.ts";

if (!process.argv.includes("--rust")) {
  // The tests of volumes use the types that wasm-bindgen makes.
  run("node", "scripts/build.ts", "volumes");
  run("node", "node_modules/typescript/bin/tsc");
}
run("cargo", "fmt", "--all", "--check");
const onlyWasm = ["wci-images-web", "wci-images-web-tests"];
run("cargo", "clippy", "--workspace", ...onlyWasm.flatMap((name) => ["--exclude", name]), "--all-targets", "--", "--deny", "warnings");
run("cargo", "clippy", ...onlyWasm.flatMap((name) => ["--package", name]), "--target", "wasm32-unknown-unknown", "--", "--deny", "warnings");
