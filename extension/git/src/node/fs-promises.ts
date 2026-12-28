// Node's `fs/promises`.

import { promises } from './fs.ts';

export const { readFile, writeFile, stat, lstat, access, readdir, realpath, mkdir, mkdtemp, rm, unlink, rmdir, symlink } = promises;
