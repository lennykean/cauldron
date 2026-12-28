// The folder for downloads. All worktrees of the repository share it, and Git ignores it.

import { execFileSync } from 'node:child_process';
import path from 'node:path';

function mainFolder(): string {
  if (process.env.CAULDRON_MAIN) return process.env.CAULDRON_MAIN;
  try {
    const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    return path.dirname(execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return path.dirname(import.meta.dirname); // A copy without Git
  }
}

export const cacheDir = path.join(mainFolder(), '.cache');
