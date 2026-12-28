// The workers that download, unpack, check and merge layers. They start when there
// is something to do, and end when there was nothing for a while.

import { host } from '#images-host';
import { platform } from '#platform';
import type { Compressed } from './catalog.ts';
import type { Folder } from './host.ts';
import type { Download } from './download.ts';
import type { Headers } from './registry.ts';
import type { Answer, Order, Result, Unpacked } from './worker.ts';
import type { WorkerHandle } from '../platform.ts';
import type { SharedRoom } from '../shared-room.ts';
import { ImageError } from '../types.ts';

/** How long workers stay when there is nothing to do. The next pull may follow soon. */
const IDLE = 10_000;

/** A digest is computed in the same worker if there is less than this, because messages take time too. */
const SMALL = 256 << 10;

/** How many bytes of a stream can be on their way to a worker. */
const LARGEST_BACKLOG = 8 << 20;

/** How much time the parts of the work on a layer need, compared with each other. */
const EFFORT = { unpack: 2, hashArchive: 3, hashLayer: 1 };

/** The same for a layer that is compressed, no matter how large it is. */
const COMPRESS_EFFORT = 100 << 20;

/** Where the layer comes from: the workers download it, or somebody has it already. */
export type Source =
  | { download: Download; refused: (headers: Headers, challenge: string) => Promise<Headers | null> }
  | { pieces: AsyncIterable<Uint8Array> };

interface Member {
  handle: WorkerHandle;
  /** Resolves when it has got its first message. */
  ready: Promise<void>;
  effort: number;
}

interface Job {
  member: Member;
  done: PromiseWithResolvers<Result | undefined>;
  onAnswer: (answer: Answer) => void;
}

export class Workers {
  readonly #folder: Folder;
  readonly #base: string | undefined;
  readonly #room: SharedRoom | undefined;
  readonly #limit: number;
  #members: Member[] = [];
  readonly #jobs = new Map<number, Job>();
  #nextJob = 1;
  #tools: Promise<WebAssembly.Module> | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;

  /** `base` is for `platform.startWorker`. */
  constructor(folder: Folder, base?: string, room?: SharedRoom) {
    this.#folder = folder;
    this.#room = room;
    this.#base = base;
    this.#limit = Math.min(Math.max(navigator.hardwareConcurrency - 2, 2), 8);
    platform.takeAlong(['images/worker.js', 'images.wasm'], base);
  }

  /** Starts the first workers before there is something to do. */
  prepare(): void {
    if (this.#members.length === 0) this.#start();
    this.#watchIdle();
  }

  /** Unpacks a layer into the stores `STORE.tar` and `STORE.index`. `size` is only an estimate of the work. */
  async unpack(store: string, source: Source, size: number, onProgress: (done: number) => void, signal: AbortSignal): Promise<Unpacked> {
    signal.throwIfAborted();
    const member = this.#pick([]);
    const uses: [Member, number][] = [[member, EFFORT.unpack * size]];
    let hashers: [MessagePort, MessagePort] | null = null;
    if (!host.newHasher && size >= SMALL) {
      const archive = this.#pick([member]);
      uses.push([archive, EFFORT.hashArchive * size]);
      const layer = this.#pick([member, archive]);
      uses.push([layer, EFFORT.hashLayer * size]);
      hashers = [this.#hashIn(archive), this.#hashIn(layer)];
    }
    for (const [member, effort] of uses) member.effort += effort;
    const backlog = new Backlog();
    const { job, done } = this.#run(member, (answer) => {
      if (answer.is === 'progress') {
        backlog.taken(answer.done);
        onProgress(answer.done);
      }
      if (answer.is === 'refused' && 'refused' in source) {
        source.refused(answer.headers, answer.challenge).then((headers) => this.#send(member, { do: 'authorize', job, headers }), stop);
      }
    });
    // The worker deletes what it has written so far, and then it answers.
    let reason: { error: unknown } | null = null;
    const stop = (error: unknown) => {
      reason ??= { error };
      this.#send(member, { do: 'stop', job });
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    this.#send(member, { do: 'unpack', job, store, download: 'download' in source ? source.download : null, hashers }, hashers ?? []);
    if ('pieces' in source) this.#feed(member, job, source.pieces, backlog).catch(stop);
    try {
      return (await done) as Unpacked;
    } catch (error) {
      throw reason ? (reason as { error: unknown }).error : error;
    } finally {
      signal.removeEventListener('abort', abort);
      backlog.taken(Infinity);
      for (const [member, effort] of uses) member.effort -= effort;
    }
  }

  /** Writes the index of an image to a store. The layers are named by the digests of their archives. */
  async merge(layers: string[], store: string): Promise<void> {
    const member = this.#pick([]);
    const { job, done } = this.#run(member, () => {});
    this.#send(member, { do: 'merge', job, layers, store });
    await done;
  }

  /** Compresses a store into another one, and returns the digest and size of that one. */
  async compress(from: string, to: string, signal: AbortSignal): Promise<Compressed> {
    signal.throwIfAborted();
    const member = this.#pick([]);
    // Nobody knows the size here, but this takes long.
    member.effort += COMPRESS_EFFORT;
    const { job, done } = this.#run(member, () => {});
    const stop = () => this.#send(member, { do: 'stop', job });
    signal.addEventListener('abort', stop, { once: true });
    this.#send(member, { do: 'compress', job, from, to });
    try {
      return (await done)!.download;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
      member.effort -= COMPRESS_EFFORT;
    }
  }

  close(): void {
    clearTimeout(this.#idle);
    this.#fail(new Error('The image store is closed'));
  }

  /** Passes on a stream. */
  async #feed(member: Member, job: number, pieces: AsyncIterable<Uint8Array>, backlog: Backlog): Promise<void> {
    for await (const piece of pieces) {
      // Once the worker has given up, nobody needs the rest. This also cancels the stream.
      if (!this.#jobs.has(job)) return;
      // Streams can have views on memory that belongs to others.
      const data = new Uint8Array(piece);
      this.#send(member, { do: 'piece', job, data }, [data.buffer]);
      await backlog.sent(data.length);
    }
    this.#send(member, { do: 'piece', job, data: null });
  }

  #run(member: Member, onAnswer: (answer: Answer) => void): { job: number; done: Promise<Result | undefined> } {
    const job = this.#nextJob++;
    const done = Promise.withResolvers<Result | undefined>();
    this.#jobs.set(job, { member, done, onAnswer });
    clearTimeout(this.#idle);
    return {
      job,
      done: done.promise.finally(() => {
        this.#jobs.delete(job);
        this.#watchIdle();
      }),
    };
  }

  #hashIn(member: Member): MessagePort {
    const { port1, port2 } = new MessageChannel();
    this.#send(member, { do: 'hash', port: port2 }, [port2]);
    return port1;
  }

  /** The worker that has the least to do, or a new one. */
  #pick(others: Member[]): Member {
    const free = this.#members.filter((member) => !others.includes(member)).sort((a, b) => a.effort - b.effort)[0];
    if (free && (free.effort === 0 || this.#members.length >= this.#limit)) return free;
    return this.#start();
  }

  #start(): Member {
    this.#tools ??= platform.compile(platform.wasmFile('images', this.#base));
    const handle = platform.startWorker('images/worker', { name: 'images', base: this.#base });
    const ready = this.#tools.then((tools) => handle.post({ do: 'start', folder: this.#folder, tools, room: this.#room } satisfies Order));
    ready.catch((error) => this.#fail(error));
    handle.listen((answer: Answer) => {
      const job = this.#jobs.get(answer.job);
      if (answer.is === 'done') job?.done.resolve(answer.result);
      else if (answer.is === 'failed') job?.done.reject(new ImageError(answer.kind, answer.message));
      else job?.onAnswer(answer);
    });
    // One that broke may have been computing digests for others. They would wait for ever.
    handle.onError((error) => this.#fail(error));
    const member = { handle, ready, effort: 0 };
    this.#members.push(member);
    return member;
  }

  #send(member: Member, order: Order, transfer: Transferable[] = []): void {
    member.ready.then(
      () => member.handle.post(order, transfer),
      () => {}, // `#fail` has told everybody.
    );
  }

  #fail(error: Error): void {
    const members = this.#members;
    this.#members = [];
    this.#tools = undefined;
    for (const { handle } of members) handle.terminate();
    for (const { done } of this.#jobs.values()) done.reject(error);
  }

  #watchIdle(): void {
    clearTimeout(this.#idle);
    if (this.#jobs.size > 0 || this.#members.length === 0) return;
    this.#idle = setTimeout(() => {
      for (const { handle } of this.#members.splice(0)) handle.terminate();
    }, IDLE);
  }
}

/** Counts bytes on their way to a worker, so that a fast stream does not fill the memory. */
class Backlog {
  #sent = 0;
  #taken = 0;
  #room: PromiseWithResolvers<void> | null = null;

  /** Resolves when there is room for more. */
  sent(bytes: number): Promise<void> | void {
    this.#sent += bytes;
    if (this.#sent - this.#taken < LARGEST_BACKLOG) return;
    this.#room = Promise.withResolvers();
    return this.#room.promise;
  }

  /** The worker has used so many bytes altogether. */
  taken(bytes: number): void {
    this.#taken = bytes;
    if (this.#sent - this.#taken < LARGEST_BACKLOG) this.#room?.resolve();
  }
}
