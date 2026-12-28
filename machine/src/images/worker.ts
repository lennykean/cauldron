// A worker of the image store. It downloads and unpacks layers, computes digests for
// other workers, and merges the indexes of layers. See workers.ts for who asks.

import { host } from '#images-host';
import { platform } from '#platform';
import type { Compressed } from './catalog.ts';
import { type Download, download } from './download.ts';
import type { Folder, Hasher, Stores } from './host.ts';
import { NO_SPACE, storeNames } from './host.ts';
import type { Headers } from './registry.ts';
import { patiently } from '../patience.ts';
import { Tools } from './tools.ts';
import { type Port, wrapPort } from '../platform.ts';
import { GrowingFile, type SharedRoom } from '../shared-room.ts';
import { ImageError } from '../types.ts';

/** What a worker is asked to do. `job` says which job a message belongs to. */
export type Order =
  | { do: 'start'; folder: Folder; tools: WebAssembly.Module; room?: SharedRoom }
  | {
      do: 'unpack';
      job: number;
      /** The new layer is in the stores `STORE.tar` and `STORE.index`. */
      store: string;
      /** Null if the layer comes in `piece` messages. */
      download: Download | null;
      /** Ports to workers who compute the digest of the archive, and of what was downloaded. */
      hashers: [MessagePort, MessagePort] | null;
    }
  /** Null after the last one. */
  | { do: 'piece'; job: number; data: Uint8Array<ArrayBuffer> | null }
  /** The answer to `refused`. */
  | { do: 'authorize'; job: number; headers: Headers | null }
  | { do: 'stop'; job: number }
  | { do: 'hash'; port: MessagePort }
  /** Layers are named by the digests of their archives. The lowest one comes first. */
  | { do: 'merge'; job: number; layers: string[]; store: string }
  /** From one store to another. */
  | { do: 'compress'; job: number; from: string; to: string };

export type Answer = { job: number } & (
  /** So many bytes of the layer are unpacked. */
  | { is: 'progress'; done: number }
  /** The registry wants other headers. */
  | { is: 'refused'; headers: Headers; challenge: string }
  | { is: 'done'; result?: Result }
  | { is: 'failed'; kind: ImageError['kind']; message: string }
);

/** What comes out of `unpack` and `compress`. */
export interface Result {
  /** The layer in its compressed form. */
  download: Compressed;
}

export interface Unpacked extends Result {
  /** The digest of the archive, without `sha256:`. */
  digest: string;
  size: number;
}

/** How often to say how far a download is, in milliseconds. */
const NEWS = 100;

class ImageWorker {
  readonly #parent: Port;
  readonly #stores: Stores;
  readonly #tools: Tools;
  readonly #room: SharedRoom | undefined;
  readonly #jobs = new Map<number, Job>();

  constructor(parent: Port, folder: Folder, tools: Tools, room: SharedRoom | undefined) {
    this.#parent = parent;
    this.#room = room;
    this.#stores = host.openStores(folder);
    this.#tools = tools;
  }

  handle(order: Exclude<Order, { do: 'start' }>): void {
    switch (order.do) {
      case 'unpack':
        return this.#run(order.job, (job) => this.#unpack(order, job));
      case 'merge':
        return this.#run(order.job, () => this.#merge(order.layers, order.store));
      case 'compress':
        return this.#run(order.job, (job) => this.#compress(order.from, order.to, job));
      case 'hash':
        return serveHasher(wrapPort(order.port), this.#newHasher());
      case 'piece':
        return this.#jobs.get(order.job)?.pieces.put(order.data);
      case 'authorize':
        return this.#jobs.get(order.job)?.headers.put(order.headers);
      case 'stop':
        return this.#jobs.get(order.job)?.stop.abort();
    }
  }

  #newHasher(): Hasher {
    return host.newHasher?.() ?? this.#tools.hasher();
  }

  #run(number: number, work: (job: Job) => Promise<Result | void>): void {
    const job: Job = { number, pieces: new Mailbox(), headers: new Mailbox(), stop: new AbortController() };
    this.#jobs.set(number, job);
    work(job)
      .then(
        (result) => this.#tell({ job: number, is: 'done', ...(result ? { result } : {}) }),
        (error) => {
          // Only the message goes on from here, which is not enough to find a mistake of ours.
          if (!(error instanceof ImageError) && !job.stop.signal.aborted) console.error(error);
          this.#tell({ job: number, is: 'failed', ...describe(error) });
        },
      )
      .finally(() => this.#jobs.delete(number));
  }

  #tell(answer: Answer): void {
    this.#parent.post(answer);
  }

  async #unpack({ store, download, hashers }: Order & { do: 'unpack' }, job: Job): Promise<Unpacked> {
    const archive = `${store}.tar`;
    const index = `${store}.index`;
    const [archiveDigest, layerDigest] = hashers
      ? hashers.map((port) => new DistantHasher(wrapPort(port)))
      : [new NearHasher(this.#newHasher()), new NearHasher(this.#newHasher())];
    const unpacker = this.#tools.unpacker(!download);
    const output = await this.#stores.create(archive);
    const file = new GrowingFile(this.#room);
    let size = 0;
    let compressedSize = 0;
    let lastNews = 0;
    const drain = async (last: boolean) => {
      for (let piece; (piece = unpacker.next(last)); ) {
        if (!file.take(piece.length)) throw new ImageError('failed', NO_SPACE);
        output.append(piece);
        size += piece.length;
        await archiveDigest.add(piece, false);
      }
    };
    try {
      for await (const piece of download ? this.#download(download, job) : receive(job)) {
        compressedSize += piece.length;
        unpacker.add(piece);
        await layerDigest.add(piece, true);
        await drain(false);
        job.stop.signal.throwIfAborted();
        // Whoever sends pieces waits for each one of these.
        if (!download || performance.now() - lastNews > NEWS) {
          lastNews = performance.now();
          this.#tell({ job: job.number, is: 'progress', done: compressedSize });
        }
      }
      await drain(true);
      const compression = unpacker.compression();
      this.#tell({ job: job.number, is: 'progress', done: compressedSize });
      output.flush();
      const [digest, compressedDigest] = await Promise.all([archiveDigest.finish(), layerDigest.finish()]);
      await this.#save(index, unpacker.finish(digest));
      output.close();
      return { digest, size, download: { digest: `sha256:${compressedDigest}`, size: compressedSize, compression } };
    } catch (error) {
      output.close();
      await Promise.all([this.#stores.delete(archive), this.#stores.delete(index)]);
      file.drop();
      throw error;
    } finally {
      unpacker.close();
      archiveDigest.close();
      layerDigest.close();
    }
  }

  #download(order: Download, job: Job): AsyncIterable<Uint8Array<ArrayBuffer>> {
    const authorize = (headers: Headers, challenge: string) => {
      this.#tell({ job: job.number, is: 'refused', headers, challenge });
      return job.headers.take(job.stop.signal);
    };
    return download(order, authorize, job.stop.signal);
  }

  async #merge(layers: string[], store: string): Promise<void> {
    const indexes = await Promise.all(layers.map((digest) => this.#stores.read(storeNames.layerIndex(digest))));
    const missing = layers.find((_, i) => !indexes[i]);
    if (missing) throw new Error(`the layer sha256:${missing} is missing`);
    await this.#save(store, this.#tools.merge(indexes as Uint8Array[]));
  }

  /** The browser's own code does this, so it is as fast as anywhere. */
  async #compress(from: string, to: string, { stop }: Job): Promise<Result> {
    const hasher = this.#newHasher();
    const output = await this.#stores.create(to);
    let size = 0;
    try {
      const archive = await this.#stores.stream(from);
      for await (const piece of archive.pipeThrough(new CompressionStream('gzip'), { signal: stop.signal })) {
        output.append(piece);
        hasher.add(piece);
        size += piece.length;
      }
    } finally {
      output.close();
    }
    return { download: { digest: `sha256:${hasher.finish()}`, size, compression: 'gzip' } };
  }

  async #save(name: string, data: Uint8Array): Promise<void> {
    const store = await this.#stores.create(name);
    try {
      store.append(data);
      store.flush();
    } finally {
      store.close();
    }
  }
}

interface Job {
  number: number;
  pieces: Mailbox<Uint8Array<ArrayBuffer> | null>;
  headers: Mailbox<Headers | null>;
  stop: AbortController;
}

/** Messages wait here until somebody takes them. */
class Mailbox<T> {
  readonly #waiting: T[] = [];
  #taker: PromiseWithResolvers<T> | null = null;

  put(value: T): void {
    if (this.#taker) this.#taker.resolve(value);
    else this.#waiting.push(value);
    this.#taker = null;
  }

  async take(signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    if (this.#waiting.length > 0) return this.#waiting.shift()!;
    const taker = (this.#taker = Promise.withResolvers<T>());
    const stop = () => taker.reject(signal.reason);
    signal.addEventListener('abort', stop);
    try {
      return await taker.promise;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
}

async function* receive({ pieces, stop }: Job): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (let piece; (piece = await pieces.take(stop.signal)); ) yield piece;
}

function describe(error: unknown): { kind: ImageError['kind']; message: string } {
  if (error instanceof ImageError) return { kind: error.kind, message: error.message };
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  const isFull = name === 'QuotaExceededError' || (error as { code?: string }).code === 'ENOSPC';
  return { kind: 'failed', message: isFull ? NO_SPACE : message };
}

// --- Digests ---------------------------------------------------------------------

/** Computes a digest here or in another worker. */
interface Digester {
  /** `isFree` means that nobody else needs the bytes any more. Resolves when there is room for more. */
  add(data: Uint8Array<ArrayBuffer>, isFree: boolean): Promise<void> | void;
  finish(): Promise<string> | string;
  close(): void;
}

class NearHasher implements Digester {
  readonly #hasher: Hasher;

  constructor(hasher: Hasher) {
    this.#hasher = hasher;
  }

  add(data: Uint8Array): void {
    this.#hasher.add(data);
  }

  finish(): string {
    return this.#hasher.finish();
  }

  close(): void {}
}

/** How many bytes can be on their way to another worker, before the one who sends them has to wait. */
const LARGEST_BACKLOG = 16 << 20;

interface HashOrder {
  data: Uint8Array<ArrayBuffer>;
  /** Whether the memory has to come back, to be used again. */
  isBorrowed: boolean;
}

interface HashAnswer {
  size: number;
  memory?: ArrayBuffer;
}

/** Sends the bytes to another worker. */
class DistantHasher implements Digester {
  readonly #port: Port;
  readonly #spare: ArrayBuffer[] = [];
  readonly #digest = Promise.withResolvers<string>();
  #backlog = 0;
  #room: PromiseWithResolvers<void> | null = null;

  constructor(port: Port) {
    this.#port = port;
    port.listen((answer: HashAnswer | string) => {
      if (typeof answer === 'string') return this.#digest.resolve(answer);
      if (answer.memory) this.#spare.push(answer.memory);
      this.#backlog -= answer.size;
      if (this.#backlog < LARGEST_BACKLOG) this.#room?.resolve();
    });
  }

  add(data: Uint8Array<ArrayBuffer>, isFree: boolean): Promise<void> | void {
    const size = data.length;
    const isBorrowed = !isFree || data.buffer.byteLength !== size;
    const bytes = isBorrowed ? this.#copy(data) : data;
    this.#backlog += size;
    this.#port.post({ data: bytes, isBorrowed } satisfies HashOrder, [bytes.buffer]);
    if (this.#backlog < LARGEST_BACKLOG) return;
    this.#room = Promise.withResolvers();
    return this.#room.promise;
  }

  #copy(data: Uint8Array): Uint8Array<ArrayBuffer> {
    const last = this.#spare.pop();
    const memory = last && last.byteLength >= data.length ? last : new ArrayBuffer(data.length);
    const copy = new Uint8Array(memory, 0, data.length);
    copy.set(data);
    return copy;
  }

  finish(): Promise<string> {
    this.#port.post(null);
    return this.#digest.promise;
  }

  close(): void {
    this.#port.close();
  }
}

/** The other side of `DistantHasher`. */
function serveHasher(port: Port, hasher: Hasher): void {
  port.listen((order: HashOrder | null) => {
    if (!order) return port.post(hasher.finish());
    const { data, isBorrowed } = order;
    hasher.add(data);
    const answer: HashAnswer = { size: data.length };
    if (isBorrowed) port.post({ ...answer, memory: data.buffer }, [data.buffer]);
    else port.post(answer);
  });
}

// --- Start -----------------------------------------------------------------------

let worker: ImageWorker | undefined;
/** What arrives while the browser has no memory for the tools. */
const early: Exclude<Order, { do: 'start' }>[] = [];

async function start({ folder, tools, room }: Extract<Order, { do: 'start' }>): Promise<void> {
  worker = new ImageWorker(platform.parent, folder, await patiently(() => new Tools(tools), platform.freeMemories), room);
  for (const order of early.splice(0)) worker.handle(order);
}

platform.parent.listen((order: Order) => {
  // Without a handler for this promise, the error reaches `onError` of the thread that has started this one.
  if (order.do === 'start') void start(order);
  else if (worker) worker.handle(order);
  else early.push(order);
});
