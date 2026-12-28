/**
 * Runs a command in this folder with the project's own tools, for example
 * `node scripts/tools.ts cargo test`. `tools/env.sh` finds them.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));

export function run(command: string, ...args: string[]): void {
  const { status } = spawnSync("sh", ["-c", '. ../tools/env.sh && exec "$@"', "sh", command, ...args], {
    cwd: root,
    stdio: "inherit",
    // Other work runs on this PC at the same time.
    env: { CARGO_BUILD_JOBS: "3", ...process.env },
  });
  if (status !== 0) process.exit(1); // The command has already said what is wrong.
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  run(command, ...args);
}
