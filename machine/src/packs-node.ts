// Packs in an ordinary folder. All machines on the PC use the same one, also at the same time.
import { link, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OpenPackFolder } from './packs.ts';

const FOLDER = process.env.CAULDRON_PACKS ?? fileURLToPath(new URL('../../.cache/packs', import.meta.url));

/** Worktrees have different builds of the translator. The packs of one go when nobody has used it for a day. */
const TIME_TO_KEEP = 24 * 3600 * 1000;
/** After this time, nobody writes this file any more. */
const TIME_TO_WRITE = 60_000;

/** Files that are not complete yet. */
const isUnfinished = (name: string): boolean => name.startsWith('.');

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

export const openPackFolder: OpenPackFolder = async (build, place = FOLDER) => {
  const folder = join(place, build);
  await mkdir(folder, { recursive: true });
  await utimes(folder, new Date(), new Date());
  await deleteOld(place, TIME_TO_KEEP, () => true);
  await deleteOld(folder, TIME_TO_WRITE, isUnfinished);
  return {
    async list() {
      const names = (await readdir(folder)).filter((name) => !isUnfinished(name));
      const files = await Promise.all(names.map(async (name) => ({ name, about: await statOf(join(folder, name)) })));
      return files.flatMap(({ name, about }) => (about ? [{ name, bytes: about.size, used: about.mtimeMs }] : []));
    },
    load: async (name) => WebAssembly.compile(await readFile(join(folder, name))),
    async save(name, bytes) {
      const unfinished = join(folder, `.${crypto.randomUUID()}`);
      try {
        await writeFile(unfinished, bytes);
        await link(unfinished, join(folder, name));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      } finally {
        await rm(unfinished, { force: true });
      }
    },
    async markUsed(names) {
      const now = new Date();
      // Another machine can delete a file at any moment.
      await Promise.all(names.map((name) => utimes(join(folder, name), now, now).catch(() => {})));
    },
    delete: (name) => rm(join(folder, name), { force: true }),
  };
};

/** Another machine can delete a file at any moment. */
const statOf = (path: string) => stat(path).catch((error) => {
  if (isMissing(error)) return null;
  throw error;
});

async function deleteOld(folder: string, age: number, isIt: (name: string) => boolean): Promise<void> {
  for (const name of (await readdir(folder)).filter(isIt)) {
    const about = await statOf(join(folder, name));
    if (about && about.mtimeMs < Date.now() - age) await rm(join(folder, name), { recursive: true, force: true });
  }
}
