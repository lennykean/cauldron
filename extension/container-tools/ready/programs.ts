// Programs for Linux that come with the page, such as language servers and debuggers. Nobody has to install or download
// them, and the page loads one when somebody needs it for the first time.
//
// Installed extensions look for some of them by their names, and build one that they do not find. In a browser this
// takes many minutes on all cores. So the container has them before such an extension starts, at the end of `PATH`: a
// program that the container has itself always comes first.

import type { CauldronClient } from '@cauldron/api-client';
import { checksum } from '../../debugging/src/checksum.ts';
import { randomText } from '../src/random.ts';

/** In a container. The container's own `/opt/cauldron` cannot be written to. */
export const READY = '/run/cauldron/bin';

/** What extensions look for, by what a container has if it is of use there. The files are in the extension for languages. */
const LOOKED_FOR: Readonly<Record<string, readonly string[]>> = { go: ['gopls', 'dlv'] };

export class Programs {
  readonly #files: CauldronClient['files'];
  readonly #load: (name: string) => Promise<Uint8Array>;

  /** `load` returns a file that comes with the page. */
  constructor({ files }: Pick<CauldronClient, 'files'>, load: (name: string) => Promise<Uint8Array>) {
    this.#files = files;
    this.#load = load;
  }

  /** Where the program is in this container. This needs nothing in there, because some images only have their program. */
  async in(container: string, name: string): Promise<string> {
    const packed = await this.#load(`${name}.gz`);
    const file = `${READY}/${name}`;
    // Another version of Cauldron has another file, and the name does not say so.
    const mark = `${READY}/.${name}-${checksum(packed)}`;
    if ((await this.#has(container, mark)) && (await this.#has(container, file))) return file;
    const place = { container };
    const program = new Uint8Array(await new Response(new Blob([packed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    // Under another name until it is complete, because another window can begin at the same time.
    const unfinished = `${READY}/.${name}.${randomText().slice(0, 8)}`;
    await this.#files.createFolder(place, READY);
    await this.#files.write(place, unfinished, program, { mode: 0o755 });
    await this.#files.move(place, unfinished, file);
    await this.#files.write(place, mark, new Uint8Array());
    return file;
  }

  /** Brings what extensions could look for in this container and would not find. `path` is the `PATH` of its programs. */
  async prepare(container: string, path: string): Promise<void> {
    const folders = path.split(':').filter((folder) => folder.startsWith('/') && folder !== READY);
    const has = async (name: string) => (await Promise.all(folders.map((folder) => this.#has(container, `${folder}/${name}`)))).includes(true);
    for (const [tool, names] of Object.entries(LOOKED_FOR)) {
      if (await has(tool)) await Promise.all(names.map(async (name) => (await has(name)) || this.in(container, name)));
    }
  }

  #has = (container: string, path: string): Promise<boolean> => this.#files.stat({ container }, path, { follow: true }).then(() => true, () => false);
}
