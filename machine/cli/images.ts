// The images that the CLI knows: tar files with all files of a container, as
// `docker export` writes them, in .cache/rootfs of the main folder.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError } from './options.ts';

/** What Docker calls the config of an image. All of it can be missing. */
export interface ImageConfig {
  Env?: string[] | null;
  Entrypoint?: string[] | null;
  Cmd?: string[] | null;
  WorkingDir?: string;
  User?: string;
}

export interface Image {
  /** The path of the tar file. */
  archive: string;
  config: ImageConfig;
}

/** Finds the folder with the images. Worktrees are inside of the main folder. */
export function imagesFolder(): string | null {
  for (let folder = dirname(fileURLToPath(import.meta.url)); ; folder = dirname(folder)) {
    const images = join(folder, '.cache/rootfs');
    if (existsSync(images)) return images;
    if (folder === dirname(folder)) return null;
  }
}

export function listImages(): { name: string; megabytes: number }[] {
  const folder = imagesFolder();
  if (!folder) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith('.tar'))
    .sort()
    .map((name) => ({ name: name.slice(0, -4), megabytes: statSync(join(folder, name)).size / 1e6 }));
}

export async function openImage(name: string): Promise<Image> {
  const folder = imagesFolder();
  // `python:3.14-alpine` is `python` here: there is only one version of each.
  const short = basename(name).split(/[:@]/)[0];
  const candidates = [resolve(name), ...(folder ? [join(folder, `${name}.tar`), join(folder, `${short}.tar`)] : [])];
  const path = candidates.find((path) => existsSync(path) && statSync(path).isFile());
  if (!path) {
    throw new UsageError(`There is no image ${name}. \`node machine/cli.ts images\` shows the ones that are here.`);
  }
  const settings = path.replace(/\.tar$/, '.json');
  const config = settings !== path && existsSync(settings) ? JSON.parse(await readFile(settings, 'utf8')) : {};
  return { archive: path, config: config.config ?? config };
}
