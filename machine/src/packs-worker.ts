// The worker behind translations.ts. It is outside of all programs, and what it gets was read from files. It
// keeps every new translation on disk, and brings back those of earlier visits (packs.ts). The translating
// happens in a worker of its own (translator.ts), which needs a lot of memory and goes when there is no work.
//
// This one stays as long as the machine. Browsers keep the machine code of a module for the next visit, but
// only some time after programs have used it, and only if the thread is still there that has loaded it.

import { host } from '#images-host';
import { platform } from '#platform';
import { type Folder, storeNames } from './images/host.ts';
import { Packs } from './packs.ts';
import type { WorkerHandle } from './platform.ts';
import { Caller, serve, tell } from './rpc.ts';
import type { SharedRoom } from './shared-room.ts';
import type { Job, Translated } from './translations.ts';
import type { TranslatedBytes } from './translator.ts';

/** The first message. */
export interface PacksStart {
  /** Where our files are. */
  base: string;
  /** Keeps translations for the next visit. `images` is the folder with the stores of the images. */
  packs?: { images: Folder; place?: string; room?: SharedRoom };
}

/** The worker that translates, while there is something to do. */
class Translator {
  readonly #base: string;
  #worker: { handle: WorkerHandle; caller: Caller } | undefined;

  constructor(base: string) {
    this.#base = base;
  }

  translate(job: Job): Promise<TranslatedBytes | null> {
    return this.#start().call('translate', job);
  }

  /** Has the browser compile a module before the first program needs it. */
  compile(module: WebAssembly.Module): void {
    // If there is no time for that, the program does it.
    this.#start().call('compile', module).catch(() => {});
  }

  stop(): void {
    this.#worker?.caller.fail(new Error('The translator was stopped'));
    this.#worker?.handle.terminate();
    this.#worker = undefined;
  }

  #start(): Caller {
    if (!this.#worker) {
      const handle = platform.startWorker('translator', { base: this.#base });
      const caller = new Caller(handle);
      handle.onError((error) => {
        caller.fail(error);
        this.stop();
      });
      handle.post(this.#base);
      this.#worker = { handle, caller };
    }
    return this.#worker.caller;
  }
}

/** The layers of an image, as in its config. */
async function layersOf(image: string, folder: Folder): Promise<string[]> {
  const config = await host.openStores(folder).read(storeNames.config(image));
  if (!config) return [];
  const { rootfs } = JSON.parse(new TextDecoder().decode(config)) as { rootfs: { diff_ids: string[] } };
  return rootfs.diff_ids.map((digest) => digest.replace(/^sha256:/, ''));
}

platform.parent?.listen(({ base, packs: options }: PacksStart) => {
  const { parent } = platform;
  platform.takeAlong(['translator.js', 'translator.wasm'], base);
  const translator = new Translator(base);
  const opening = options && platform.read(platform.wasmFile('translator', base)).then((bytes) => Packs.open(bytes, options.place, options.room));
  opening?.catch(() => {}); // `load` says it.
  serve(parent, {
    translate: async (job: Job): Promise<Translated | null> => {
      const translated = await translator.translate(job);
      if (!translated) return null;
      const { bytes, regions } = translated;
      const packs = await opening?.catch(() => undefined);
      const { module, pack } = (await packs?.keep(job.file, bytes, job.seen)) ?? { module: new WebAssembly.Module(bytes) };
      translator.compile(module);
      return { module, regions, bytes: bytes.length, pack };
    },
    /** Tells about each pack for the files of an image as soon as it is there. */
    load: async (container: number, image: string, known: string[]): Promise<void> => {
      if (!opening) return;
      const [packs, layers] = await Promise.all([opening, layersOf(image, options.images)]);
      await packs.load(layers, new Set(known), (pack) => tell(parent, 'pack', { container, pack }));
    },
    size: async (): Promise<number> => (await opening)?.size ?? 0,
    clear: async (): Promise<void> => (await opening)?.clear(),
    /** There was nothing to translate for a while. */
    rest: () => {
      translator.stop();
      platform.freeMemories();
    },
  });
});
