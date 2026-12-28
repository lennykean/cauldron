import type { Abortable, Api } from './api.ts';
import type { CreateEnvironmentOptions, Environment, EnvironmentChoice, EnvironmentEvent, EnvironmentLook, EnvironmentNeed, EnvironmentSource, EnvironmentTemplate, IfMissing, LeftData, ProjectChanges, SeenChanges } from './environment-types.ts';
import { Operations } from './operations.ts';
import { jsonLines } from './streams.ts';
import { upload } from './upload.ts';

/** What a method returns that changes an environment. `openedIn` waits until somebody can work in it. */
type Events = Promise<ReadableStream<EnvironmentEvent>>;

/** Dev environments: containers that somebody works in, with the files of a project in a volume. */
export class Environments extends Operations<EnvironmentEvent> {
  readonly #api: Api;

  constructor(api: Api) {
    super(api, '/environments');
    this.#api = api;
  }

  /** By name, also those that are being made right now. */
  list(options: Abortable = {}): Promise<Environment[]> {
    return this.#api.json('GET', '/environments', options);
  }

  /** The complete list now, and again after each change. */
  async followList({ signal }: Abortable = {}): Promise<ReadableStream<Environment[]>> {
    const { body } = await this.#api.send('GET', '/environments', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /** Where the files of a new project can come from: `git`, `folder` and others. Engines differ. */
  sources(options: Abortable = {}): Promise<string[]> {
    return this.#api.json('GET', '/environments/sources', options);
  }

  /** What a new project can start from. */
  templates(options: Abortable = {}): Promise<EnvironmentTemplate[]> {
    return this.#api.json('GET', '/environments/templates', options);
  }

  /** What files start, and what they need, before anything runs. Either the files themselves, or a project that is there. */
  look(what: { files: Record<string, string | null> } | { name: string }, options: Abortable = {}): Promise<EnvironmentLook> {
    return this.#api.json('POST', '/environments/look', { body: what, ...options });
  }

  /** Whether an earlier project with this name has left data. `open` can take it. */
  left(what: { name: string; from: EnvironmentSource }, { signal }: Abortable = {}): Promise<LeftData | null> {
    return this.#api.json('POST', '/environments/left', { body: what, signal });
  }

  /** `archive` is for `from: { folder }`: everything that is in it, as a tar archive. `containers`, `take` and `madeUp` are as in `open` then. */
  async create({ signal, archive, containers, take, madeUp, ...request }: CreateEnvironmentOptions & { archive?: ReadableStream<Uint8Array>; containers?: string[]; take?: string[]; madeUp?: Record<string, string> } & Abortable): Events {
    if (!archive) return this.#change('create', request, signal);
    const { filesOnly, ifMissing, ...rest } = request;
    const place = await this.#change('create', rest, signal);
    const open = (name: string) => this.open(name, { containers, take, madeUp, ifMissing, signal });
    return new ReadableStream({
      start: (controller) => void this.#fill(place, archive, rest.from, filesOnly ? undefined : open, controller, signal).then(() => controller.close(), (error) => controller.error(error)),
    });
  }

  /**
   * First there is a place for the files, then they go there, and then the project opens. To whoever reads the events, it
   * is one operation. If somebody stops reading, it goes on.
   */
  async #fill(place: ReadableStream<EnvironmentEvent>, archive: ReadableStream<Uint8Array>, from: EnvironmentSource, open: ((name: string) => Events) | undefined, controller: ReadableStreamDefaultController<EnvironmentEvent>, signal?: AbortSignal): Promise<void> {
    const tell = (event: EnvironmentEvent) => {
      try {
        controller.enqueue(event);
      } catch {
        // Nobody reads it any more.
      }
    };
    const { folder = '', size: total } = 'folder' in from ? from : {};
    const say = (status: 'working' | 'done' | 'error', text: string, current?: number) => tell({ time: Date.now(), type: 'step', step: 'files', status, text, ...(total && current !== undefined && { current, total }) });
    let name = '';
    for await (const event of place) {
      if (event.type === 'operation') name = event.project;
      if (event.type !== 'end') tell(event);
      else if (event.code !== 0) return tell(event);
    }
    say('working', `Copying ${folder}`, 0);
    let sent = 0;
    const counted = archive.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, next) {
        next.enqueue(piece);
        say('working', `Copying ${folder}`, (sent += piece.length));
      },
    }));
    try {
      await upload(this.#api, '/files/archive', { volume: name, path: '/' }, counted, signal);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      say('error', text);
      return tell({ time: Date.now(), type: 'end', code: 1, error: text });
    }
    say('done', `Copied ${folder}`);
    if (!open) return tell({ time: Date.now(), type: 'end', code: 0 });
    for await (const event of await open(name)) tell(event);
  }

  /** Goes on with whatever is missing: files that could not be had, a container, or something that does not run. */
  open(name: string, { signal, ...options }: { /** As in `create`. */ login?: { username: string; password: string }; /** Start only these, with the newest files, and what waits for them. */ containers?: string[]; ifMissing?: IfMissing; /** If it only runs until now, it gets a container to work in. What runs goes on. */ work?: boolean; /** Give it these volumes first, which an earlier project has left. */ take?: string[]; /** Passwords that nobody has chosen. They are kept with the data that begins now. */ madeUp?: Record<string, string> } & Abortable = {}): Events {
    return this.#change('open', { name, ...options }, signal);
  }

  stop(name: string, { signal }: Abortable = {}): Events {
    return this.#change('stop', { name }, signal);
  }

  /** Makes the container again. The files stay. */
  rebuild(name: string, { signal, ...options }: EnvironmentChoice & { /** Get the newest images, and use nothing from earlier builds. */ noCache?: boolean; ifMissing?: IfMissing } & Abortable = {}): Events {
    return this.#change('rebuild', { name, ...options }, signal);
  }

  /** Gives it another name, and its volumes, too. Its containers are made again, if it ran before. */
  rename(name: string, to: string, { signal }: Abortable = {}): Events {
    return this.#change('rename', { name, to }, signal);
  }

  /**
   * The person wants to give the project one of its `needs` now. Cauldron's own window asks for it, and this waits for
   * the answer. Nothing starts because of it. If they say no after all, it fails with the status 403.
   */
  ask(name: string, need: string, { signal }: Abortable = {}): Promise<EnvironmentNeed> {
    return this.#api.json('POST', '/environments/ask', { body: { name, need }, signal });
  }

  /** What exists only in the project's files here, computed by the engine. */
  changes(name: string, { signal }: Abortable = {}): Promise<ProjectChanges> {
    return this.#api.json('POST', '/environments/changes', { body: { name }, signal });
  }

  /** Removes the containers, and with `volumes` the files and the data. With `files`, the data stays and says where it is from. */
  rm(name: string, { signal, ...options }: { volumes?: boolean; files?: boolean; seen?: SeenChanges } & Abortable = {}): Events {
    return this.#change('rm', { name, ...options }, signal);
  }

  async #change(command: string, request: object, signal?: AbortSignal): Events {
    const { body } = await this.#api.send('POST', `/environments/${command}`, { body: request, signal });
    return jsonLines(body);
  }
}

/**
 * Reads the events of `create`, `open` or `rebuild` until somebody can work in the environment. What
 * else there is to do goes on without this client. Fails with the reason if it cannot be opened.
 */
export async function openedIn(events: ReadableStream<EnvironmentEvent>, show: (event: EnvironmentEvent) => void = () => {}): Promise<Environment> {
  for await (const event of events) {
    show(event);
    if (event.type === 'environment') return event.environment;
    if (event.type === 'end' && event.error !== undefined) throw new Error(event.error);
  }
  throw new Error('Somebody has stopped this before the environment could be opened.');
}
