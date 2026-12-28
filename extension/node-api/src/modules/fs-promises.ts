import { promises } from './fs.ts';

export const {
  constants, stat, lstat, access, realpath, readlink, readFile, writeFile, appendFile, readdir, mkdir, mkdtemp, unlink, rm, rmdir, rename, copyFile, open, chmod, utimes,
} = promises;
export default promises;
