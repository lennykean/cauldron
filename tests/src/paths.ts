// Where things are. Results and everything that is built go to the main worktree,
// so that all worktrees share them.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The folder `tests`. */
export const testsFolder = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The worktree that this file is in. */
export const tree = resolve(testsFolder, '..');

/** The main worktree, which has `.cache` and `.work`. */
export const mainTree = resolve(
  execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: tree, encoding: 'utf8' }).trim(),
  '..',
);

function folder(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

/** Root file systems of images: `NAME.tar`, and the image's configuration in `NAME.json`. */
export const rootfsFolder = folder(resolve(mainTree, '.cache/rootfs'));
/** For what the tests build and download. */
export const cacheFolder = folder(resolve(mainTree, '.cache/tests'));
/** One JSON file for each run. */
export const resultsFolder = folder(resolve(mainTree, '.work/results'));
