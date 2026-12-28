// startStandIn in start.ts pairs the real engine with simulated images, files, processes and connections.

import { errorResponse, messageIn, type Connection } from '@cauldron/api-client';
import type { Gossamer } from '../../../machine/src/gossamer.ts';
import catalog from './catalog.json' with { type: 'json' };
import type { Catalog } from './catalog.ts';
import { Random, RealClock, type Clock } from './clock.ts';
import { StandInImages } from './images.ts';
import { Kernel } from './kernel.ts';
import type { Moments } from './moments.ts';
import type { Outside } from './outside.ts';
import { SIGNALS } from './process.ts';
import type { Repositories } from './programs/git.ts';
import { programs } from './programs/index.ts';
import { StandInRuntime } from './runtime.ts';

export interface StandInOptions {
  /** Makes pulls and programs faster, for tests. */
  speed?: number;
  /** Instead of `speed`: time that a test controls. */
  clock?: Clock;
  /** The same seed always gives the same random numbers. */
  seed?: number;
  /** nginx starts a worker for each one. */
  cpus?: number;
  /** In bytes. */
  memory?: number;
  /** Images that are there from the start. All others have to be pulled. */
  images?: string[];
  /** What `git clone` finds. */
  repositories?: Repositories;
}

export class StandInMachine {
  /** For the engine. */
  readonly runtime: StandInRuntime;
  readonly images: StandInImages;
  /** For previews and published ports. */
  readonly network: Gossamer;
  readonly kernel: Kernel;

  constructor({ speed = 1, clock = new RealClock(speed), seed = 1, cpus = 4, memory = 4 * 2 ** 30, images = [], repositories }: StandInOptions = {}) {
    this.kernel = new Kernel({ clock, random: new Random(seed), programs, cpus, memory, repositories });
    this.network = this.kernel.network;
    this.images = new StandInImages(catalog as unknown as Catalog, clock, images);
    this.runtime = new StandInRuntime(this.kernel, this.images);
  }

  /** Ends all programs. Without this, their timers keep Node alive. */
  close(): void {
    for (const { main } of this.kernel.containers.values()) main?.signal(SIGNALS.KILL!);
    this.kernel.outside.close();
  }
}

/** What the engine says about a request that it does not know. Status 501 means that its machine cannot do it. */
const UNKNOWN = /is not part of the API/;

/** The connection for clients: the engine, and the stand-in for what only a real machine knows. */
export function standInConnection(engine: Connection, moments: Moments, outside: Outside): Connection {
  return {
    async request(request) {
      const own = await outside.answer(request);
      if (own) return own;
      const response = await engine.request(request);
      if (response.status === 200 && /^(\/v[\d.]+)?\/events(\?|$)/.test(request.path)) return moments.withReloads(response);
      if (response.status !== 404 && response.status !== 501) return response;
      const text = await new Response(response.body as ReadableStream<Uint8Array<ArrayBuffer>>).text();
      const message = messageIn(text) ?? text;
      const isMissing = response.status === 501 || UNKNOWN.test(message);
      return (isMissing ? await moments.answer(request) : undefined) ?? errorResponse(response.status, message);
    },
  };
}
