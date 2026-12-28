import type { Abortable, Api } from './api.ts';
import type { ImageLook, RunOrder, Runs } from './run-types.ts';
import { jsonLines } from './streams.ts';

/** Containers that somebody just wants to run. They go on when nobody looks at them. */
export class RunStore {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** The complete list now, and again after each change. */
  async follow({ signal }: Abortable = {}): Promise<ReadableStream<Runs>> {
    const { body } = await this.#api.send('GET', '/runs', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /** What an image says about itself. This asks its registry if it is not here, but pulls nothing. */
  look(image: string, { platform, signal }: { platform?: string } & Abortable = {}): Promise<ImageLook> {
    return this.#api.json('GET', '/look', { query: { image, platform }, signal });
  }

  /** Pulls the image if it is not here, and starts the container. Returns before that. */
  start(order: RunOrder, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/runs/start', { body: order, ...options });
  }

  /**
   * Identify a pending run by name. For an exited container, also pass its full ID and exact `finishedAt`.
   * `madeUp` lists the variable names whose values were generated.
   */
  answer(name: string, variables: Record<string, string>, { container, finishedAt, madeUp, ...options }: { container?: string; finishedAt?: string; madeUp?: string[] } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/runs/answer', { body: { name, variables, container, finishedAt, madeUp }, ...options });
  }

  /** Nothing is left of it, except for what is downloaded already. */
  cancel(name: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/runs/cancel', { body: { name }, ...options });
  }
}
