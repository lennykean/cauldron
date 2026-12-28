// The real machine keeps its whole memory. This one keeps what people can see of it: containers,
// files, and saved program state. Going back uses Docker's API, so a container
// that was removed gets another ID in the engine, and everything that runs again has started just now.

import { CAULDRON_PATH, DockerClient, errorResponse, jsonResponse, textLines, type ApiRequest, type ApiResponse, type Connection, type ContainerDetails, type ContainerSummary, type CreateContainerOptions, type DockerEvent, type Moment, type MomentDetails, type MomentEvent, type Network, type Restored, type TimelineNews, type Volume } from '@cauldron/api-client';
import { MomentEvents } from '../model/moment-events.ts';
import type { FileTreeNode } from './files.ts';
import type { Kernel } from './kernel.ts';

const EVERY = 1000;
const MB = 1_000_000;

/** How close together the moments stay that nobody has given a name, by age. */
const THINNING = [
  { until: 60_000, every: 1000 },
  { until: 10 * 60_000, every: 10_000 },
  { until: 60 * 60_000, every: 60_000 },
  { until: 24 * 60 * 60_000, every: 10 * 60_000 },
  { until: Infinity, every: 60 * 60_000 },
];

/** What a moment needs for going back to it. */
interface Kept {
  containers: { summary: ContainerSummary; details: ContainerDetails | undefined; files: FileTreeNode | undefined; programs: Map<number, { name: string; state: unknown }> }[];
  networks: Pick<Network, 'Name' | 'Labels'>[];
  volumes: { name: string; labels: Volume['Labels']; files: FileTreeNode | undefined }[];
  images: string[];
}

export interface Saved {
  moment: Moment;
  kept: Kept;
}

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Files that were made here, by the number in them. What a moment keeps cannot be written as text. */
const files = new Map<string, Saved>();

export class Moments {
  readonly #docker: DockerClient;
  readonly #kernel: Kernel;
  readonly #saved = new Map<string, Saved>();
  readonly #readers = new Set<(news: TimelineNews) => void>();
  readonly #events = new Set<ReadableStreamDefaultController<Uint8Array>>();
  /** What has happened since the last moment. */
  #pending: MomentEvent[] = [];
  /** When the machine went back. What the engine told while it did so has not happened. */
  readonly #rebuilt: { from: number; to: number }[] = [];
  #current: string | null = null;
  #automatic = true;
  #limit = 1000 * MB;
  /** The CPU time of all programs, when it was last looked at and when the last moment was saved. */
  #cpu = { seen: 0, saved: 0 };
  #count = 0;
  /** The IDs that containers got when they were made again, by the one that everybody knows. */
  readonly #newIds = new Map<string, string>();
  readonly #details = new Map<string, ContainerDetails>();
  /** Everything here takes turns. */
  #last: Promise<unknown> = Promise.resolve();
  #isStarted = false;
  readonly #stopped = new AbortController();
  #cancelTick = () => {};

  constructor(engine: Connection, kernel: Kernel) {
    this.#docker = new DockerClient(engine);
    this.#kernel = kernel;
  }

  /** Without this, its timer keeps Node alive. */
  close(): void {
    this.#stopped.abort();
    this.#cancelTick();
  }

  /** A past that did not happen, for pictures and for trying out long timelines. It ends right now. */
  adopt(past: Saved[], current: string): void {
    this.#announce({ removed: [...this.#saved.keys()] });
    this.#saved.clear();
    this.#pending = [];
    for (const saved of past) this.#saved.set(saved.moment.id, saved);
    this.#current = current;
    this.#announce({ moments: past.map(({ moment }) => moment) });
  }

  /** Undefined for all other requests. */
  async answer({ method, path, body, upgrade, signal }: ApiRequest): Promise<ApiResponse | undefined> {
    const { pathname, searchParams: query } = new URL(path, 'http://machine');
    const [, id, action] = new RegExp(`^${CAULDRON_PATH}/state(?:/moments(?:/([^/]+))?(?:/(restore|file))?)?$`).exec(pathname) ?? [];
    const request = JSON.parse(body || '{}');
    if (!pathname.startsWith(`${CAULDRON_PATH}/state`)) return undefined;
    this.#start();
    try {
      if (pathname.endsWith('/state/file') && upgrade) return this.#open();
      if (pathname.endsWith('/state')) {
        if (method === 'POST') return this.#configure(request);
        return /^(1|true)$/i.test(query.get('stream') ?? '') ? { status: 200, headers: { 'content-type': 'application/json' }, body: this.#follow(signal) } : jsonResponse(200, this.#news({ moments: this.#all() }));
      }
      if (!id) return jsonResponse(201, (await this.#inTurn(() => this.#save('request', request.name ?? null))).moment);
      const saved = this.#find(id);
      if (action === 'restore') return jsonResponse(200, await this.#inTurn(() => this.#restore(saved, request.save !== false)));
      if (action === 'file') return this.#file(saved);
      if (method === 'GET') return jsonResponse(200, this.#describe(saved));
      if (method === 'DELETE') this.#remove(saved);
      else this.#change(saved, { name: request.name ?? null });
      return { status: 204, headers: {}, body: new Blob().stream() };
    } catch (error) {
      return errorResponse(error instanceof Refusal ? error.status : 500, (error as Error).message);
    }
  }

  /** The engine's events, with `reload` after the machine went back. */
  withReloads(response: ApiResponse): ApiResponse {
    let own: ReadableStreamDefaultController<Uint8Array>;
    const reloads = new ReadableStream<Uint8Array>({ start: (controller) => void this.#events.add((own = controller)), cancel: () => void this.#events.delete(own) });
    const encoder = new TextEncoder();
    const real = textLines(response.body).pipeThrough(
      new TransformStream<string, Uint8Array>({
        transform: (line, controller) => {
          if (!this.#isFromRebuilding(JSON.parse(line))) controller.enqueue(encoder.encode(`${line}\n`));
        },
      }),
    );
    return { ...response, body: merge(real, reloads) };
  }

  #isFromRebuilding({ timeNano }: DockerEvent): boolean {
    return this.#rebuilt.some(({ from, to }) => timeNano / 1e6 >= from && timeNano / 1e6 <= to);
  }

  // --- Saving ------------------------------------------------------------------------------

  #start(): void {
    if (this.#isStarted) return;
    this.#isStarted = true;
    void this.#listen().catch(() => {
      // The engine has stopped.
    });
    const save = () => {
      if (this.#automatic && this.#hasChanged()) void this.#inTurn(() => this.#save('time', null)).catch(() => {});
      this.#cancelTick = this.#kernel.clock.tick(EVERY, save);
    };
    save();
  }

  async #listen(): Promise<void> {
    // Everything that the engine remembers, so that the first moment says how the containers came about.
    const events = new MomentEvents(this.#docker);
    for await (const event of await this.#docker.events({ since: 1, signal: this.#stopped.signal })) {
      const seen = this.#isFromRebuilding(event) ? undefined : await events.read(event);
      if (seen) this.#pending.push(seen);
    }
  }

  #hasChanged(): boolean {
    const cpu = this.#cpuTime();
    const changed = Math.abs(cpu - this.#cpu.seen) > 1 || this.#pending.length > 0;
    this.#cpu.seen = cpu;
    return changed;
  }

  #cpuTime = (): number => [...this.#kernel.containers.values()].reduce((sum, { cpu }) => sum + cpu, 0);

  async #save(cause: Moment['cause'], name: string | null): Promise<Saved> {
    const started = this.#kernel.clock.now();
    const kept = await this.#keep();
    const events = this.#pending.splice(0).slice(-100);
    const used = this.#kernel.memoryInUse;
    // The first one is complete, and all others only have what is different.
    const size = Math.round(this.#current === null ? used * 0.4 : (0.4 + Math.random() * 1.6 + events.length * 0.7) * MB);
    if (this.#size() + size > this.#limit && !this.#makeRoom(size)) {
      this.#pending.unshift(...events);
      throw new Refusal(507, `There is no space left. The moments that have to stay need ${Math.round(this.#size() / MB)} MB, and the limit is ${Math.round(this.#limit / MB)} MB`);
    }
    const last = this.#current && this.#saved.get(this.#current)?.moment.time;
    const cpu = this.#cpuTime();
    const moment: Moment = {
      id: `${Date.now().toString(36)}${(this.#count++).toString(36)}`,
      parent: this.#current,
      // The engine has its own clock, which can be a little ahead.
      time: Math.max(started, (last || 0) + 1, ...events.map(({ time }) => time)),
      cause,
      name,
      size,
      pause: 4 + used / 20e6 + Math.random() * 6,
      // A container that was removed takes its time with it.
      cpu: Math.max(0, cpu - this.#cpu.saved),
      events,
    };
    this.#cpu.saved = cpu;
    const saved = { moment, kept };
    this.#saved.set(moment.id, saved);
    this.#current = moment.id;
    this.#announce({ moments: [moment], ...this.#thin() });
    return saved;
  }

  async #keep(): Promise<Kept> {
    const [containers, networks, volumes, images] = await Promise.all([this.#docker.containers.list({ all: true }), this.#docker.networks.list(), this.#docker.volumes.list(), this.#docker.images.list()]);
    for (const { Id } of containers) if (!this.#details.has(Id)) this.#details.set(Id, await this.#docker.containers.inspect(Id));
    return {
      containers: containers.map((summary) => {
        const container = this.#kernel.containers.get(summary.Id);
        const programs = new Map([...(container?.processes.values() ?? [])].flatMap(({ pid, name, save }) => (save ? [[pid, { name, state: save() }] as const] : [])));
        return { summary: { ...summary, Id: this.#knownId(summary.Id) }, details: this.#details.get(summary.Id), files: container?.files.tree.root, programs };
      }),
      networks,
      volumes: volumes.map(({ Name, Labels }) => ({ name: Name, labels: Labels, files: this.#kernel.volumes.get(Name)?.root })),
      images: images.flatMap(({ RepoTags }) => RepoTags ?? []),
    };
  }

  // --- Going back --------------------------------------------------------------------------

  async #restore(target: Saved, save: boolean): Promise<Restored> {
    const saved = save ? (await this.#save('restore', null)).moment : null;
    const began = performance.now();
    const time = { from: this.#kernel.clock.now(), to: Infinity };
    this.#rebuilt.push(time);
    try {
      await this.#rebuild(target.kept);
    } finally {
      time.to = this.#kernel.clock.now();
      this.#pending = [];
    }
    this.#current = target.moment.id;
    this.#cpu.saved = this.#cpuTime();
    this.#announce({});
    const reload = { Type: 'daemon', Action: 'reload', Actor: { ID: 'cauldron', Attributes: {} }, scope: 'local', time: Math.floor(Date.now() / 1000), timeNano: Date.now() * 1e6 };
    for (const events of this.#events) events.enqueue(new TextEncoder().encode(`${JSON.stringify(reload)}\n`));
    return { saved, pause: performance.now() - began };
  }

  async #rebuild({ containers, networks, volumes, images }: Kept): Promise<void> {
    const docker = this.#docker;
    const wanted = new Set(containers.map(({ summary }) => summary.Id));
    for (const { Id } of await docker.containers.list({ all: true })) if (!wanted.has(this.#knownId(Id))) await docker.containers.remove(Id, { force: true });

    const known = await docker.networks.list();
    for (const { Name, Labels } of networks) if (!known.some((other) => other.Name === Name)) await docker.networks.create({ Name, Labels: Labels ?? {} });
    const there = await docker.volumes.list();
    for (const { name, labels, files } of volumes) {
      if (!there.some(({ Name }) => Name === name)) await docker.volumes.create({ Name: name, Labels: labels ?? {} });
      if (files) this.#kernel.volume(name).root = files;
    }
    const pulled = (await docker.images.list()).flatMap(({ RepoTags }) => RepoTags ?? []);
    for (const image of images) if (!pulled.includes(image)) for await (const _ of await docker.images.pull(image));

    // The oldest first, because the others need them.
    for (const entry of containers.toReversed()) await this.#rebuildContainer(entry);
    for (const { Name, Id } of known) if (!networks.some((other) => other.Name === Name)) await docker.networks.remove(Id).catch(() => {});
    for (const { Name } of there) if (!volumes.some(({ name }) => name === Name)) await docker.volumes.remove(Name).catch(() => {});
  }

  async #rebuildContainer({ summary, details, files, programs }: Kept['containers'][number]): Promise<void> {
    const docker = this.#docker;
    let id = this.#newIds.get(summary.Id) ?? summary.Id;
    let now = await docker.containers.inspect(id).catch(() => undefined);
    if (!now) {
      id = (await docker.containers.create(optionsOf(summary, details))).Id;
      this.#newIds.set(summary.Id, id);
      now = await docker.containers.inspect(id);
    }
    const container = this.#kernel.containers.get(id);
    const shouldRun = summary.State === 'running';
    if (now.State.Running && !shouldRun) await docker.containers.kill(id);
    if (files && container) container.files.tree.root = files;
    if (!now.State.Running && shouldRun) await docker.containers.start(id);
    // A program has to be up before it can be told what it knew.
    for (let tries = 0; programs.size > 0 && tries < 20; tries++) {
      const processes = this.#kernel.containers.get(id)?.processes;
      const found = [...programs].map(([pid, { name, state }]) => ({ process: processes?.get(pid), name, state }));
      if (found.every(({ process, name }) => process?.name === name && process.load)) {
        for (const { process, state } of found) process!.load!(structuredClone(state));
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // --- The list ----------------------------------------------------------------------------

  #all = (): Moment[] => [...this.#saved.values()].map(({ moment }) => moment).sort((a, b) => a.time - b.time);
  #size = (): number => this.#all().reduce((sum, { size }) => sum + size, 0);
  #knownId = (id: string): string => [...this.#newIds].find(([, now]) => now === id)?.[0] ?? id;

  #find(id: string): Saved {
    const saved = this.#saved.get(id);
    if (!saved) throw new Refusal(404, `There is no moment ${id}`);
    return saved;
  }

  #describe({ moment, kept }: Saved): MomentDetails {
    return {
      ...moment,
      // With the IDs that they have in the lists right now.
      containers: kept.containers.map(({ summary }) => ({ ...summary, Id: this.#newIds.get(summary.Id) ?? summary.Id })),
      images: kept.images,
      volumes: kept.volumes.map(({ name }) => name),
      networks: kept.networks.map(({ Name }) => Name),
    };
  }

  #change(saved: Saved, change: Partial<Moment>): void {
    saved.moment = { ...saved.moment, ...change };
    this.#announce({ moments: [saved.moment] });
  }

  #remove({ moment }: Saved): void {
    if (moment.id === this.#current) throw new Refusal(409, 'The machine goes on from this moment, so it has to stay');
    this.#announce(this.#take(moment));
  }

  /** What went on from it now goes on from the one before it. */
  #take({ id }: Moment): { moments: Moment[]; removed: string[] } {
    // The one from the list can be older than what is known now.
    const { parent, events, cpu } = this.#find(id).moment;
    this.#saved.delete(id);
    const children = [...this.#saved.values()].filter(({ moment }) => moment.parent === id);
    for (const child of children) child.moment = { ...child.moment, parent, cpu: cpu + child.moment.cpu, events: [...events, ...child.moment.events].slice(-100) };
    return { moments: children.map(({ moment }) => moment), removed: [id] };
  }

  /** The moments that the machine may remove on its own, the ones that are missed the least first. */
  #thin(): { moments?: Moment[]; removed?: string[] } {
    const now = this.#kernel.clock.now();
    const removed: string[] = [];
    const changed = new Map<string, Moment>();
    let last = -Infinity;
    for (const moment of this.#all()) {
      const { every } = THINNING.find(({ until }) => now - moment.time <= until)!;
      if (this.#mustStay(moment) || Math.floor(moment.time / every) !== Math.floor(last / every)) {
        last = moment.time;
        continue;
      }
      for (const child of this.#take(moment).moments) changed.set(child.id, child);
      removed.push(moment.id);
      changed.delete(moment.id);
    }
    return removed.length > 0 ? { moments: [...changed.values(), ...(this.#current ? [this.#saved.get(this.#current)!.moment] : [])], removed } : {};
  }

  #mustStay({ id, name, time }: Moment): boolean {
    if (name !== null || id === this.#current) return true;
    const next = [...this.#saved.values()].filter(({ moment }) => moment.parent === id);
    // Where a branch begins and ends, and what was there right before something went wrong.
    return next.length !== 1 || (this.#kernel.clock.now() - time < 60 * 60_000 && next.some(({ moment }) => moment.events.some(isLoss)));
  }

  #makeRoom(size: number): boolean {
    const removed: string[] = [];
    for (const moment of this.#all()) {
      if (this.#size() + size <= this.#limit) break;
      if (moment.name !== null || moment.id === this.#current || ![...this.#saved.values()].some((other) => other.moment.parent === moment.id)) continue;
      this.#take(moment);
      removed.push(moment.id);
    }
    if (removed.length > 0) this.#announce({ moments: this.#all(), removed });
    return this.#size() + size <= this.#limit;
  }

  #configure({ automatic = this.#automatic, limit = this.#limit }: { automatic?: boolean; limit?: number }): ApiResponse {
    this.#automatic = automatic;
    this.#limit = limit;
    this.#makeRoom(0);
    this.#announce({});
    return { status: 204, headers: {}, body: new Blob().stream() };
  }

  // --- Files -------------------------------------------------------------------------------

  #file(saved: Saved): ApiResponse {
    const key = crypto.randomUUID();
    files.set(key, saved);
    const text = `A moment of the stand-in for the machine. Only this page can open it.\n${key}\n`;
    return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: new Blob([text, new Uint8Array(200_000)]).stream() };
  }

  #open(): ApiResponse {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const answer = async () => {
      const text = await new Response(readable as ReadableStream<Uint8Array<ArrayBuffer>>).text();
      const known = files.get(text.split('\n')[1] ?? '');
      if (!known) return { error: 'This is not a saved machine, or another version of Cauldron has made it' };
      const moment: Moment = { ...known.moment, id: `${Date.now().toString(36)}f${this.#count++}`, parent: null, time: Math.max(this.#kernel.clock.now(), ...this.#all().map(({ time }) => time + 1)), cause: 'file', events: [] };
      this.#saved.set(moment.id, { moment, kept: known.kept });
      this.#announce({ moments: [moment] });
      return moment;
    };
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(await answer())));
        controller.close();
      },
    });
    return { status: 200, headers: { 'content-type': 'application/json' }, body, input: writable };
  }

  // --- Who follows -------------------------------------------------------------------------

  #news({ moments = [], removed = [] }: { moments?: Moment[]; removed?: string[] }): TimelineNews {
    return { current: this.#current, moments, removed, size: this.#size(), limit: this.#limit, automatic: this.#automatic };
  }

  #announce(change: { moments?: Moment[]; removed?: string[] }): void {
    for (const reader of this.#readers) reader(this.#news(change));
  }

  #follow(signal?: AbortSignal): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let send: (news: TimelineNews) => void;
    return new ReadableStream({
      start: (controller) => {
        send = (news) => controller.enqueue(encoder.encode(`${JSON.stringify(news)}\n`));
        send(this.#news({ moments: this.#all() }));
        this.#readers.add(send);
        signal?.addEventListener('abort', () => {
          if (this.#readers.delete(send)) controller.error(signal.reason);
        });
      },
      cancel: () => void this.#readers.delete(send),
    });
  }

  #inTurn<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#last.then(action);
    this.#last = result.catch(() => {});
    return result;
  }
}

const isLoss = ({ action, exitCode }: MomentEvent): boolean => action === 'destroy' || (action === 'die' && !!exitCode);

function optionsOf({ Image, Names, Labels, Ports, NetworkSettings }: ContainerSummary, details?: ContainerDetails): { name: string } & CreateContainerOptions {
  const name = Names?.[0]?.replace(/^\//, '') ?? '';
  // Docker's own networks know no names.
  const networks = Object.keys(details?.NetworkSettings.Networks ?? NetworkSettings?.Networks ?? {}).filter((network) => !['bridge', 'host', 'none'].includes(network));
  const EndpointsConfig = Object.fromEntries(networks.map((network) => [network, { Aliases: [name, Labels?.['com.docker.compose.service'] ?? name] }]));
  if (details) return { name, ...details.Config, HostConfig: details.HostConfig, NetworkingConfig: { EndpointsConfig } };
  const PortBindings = Object.fromEntries((Ports ?? []).flatMap(({ PublicPort, PrivatePort, Type }) => (PublicPort ? [[`${PrivatePort}/${Type}`, [{ HostPort: String(PublicPort) }]]] : [])));
  return { name, Image, Labels: Labels ?? {}, HostConfig: { PortBindings }, NetworkingConfig: { EndpointsConfig } };
}

/** Everything from both, until the first one ends. */
function merge(first: ReadableStream<Uint8Array>, second: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const readers = [first.getReader(), second.getReader()] as const;
  return new ReadableStream({
    start(controller) {
      const pass = async (reader: ReadableStreamDefaultReader<Uint8Array>, isFirst: boolean) => {
        try {
          for (let next = await reader.read(); !next.done; next = await reader.read()) controller.enqueue(next.value);
          if (isFirst) controller.close();
        } catch (error) {
          if (isFirst) controller.error(error);
        }
        if (isFirst) await readers[1].cancel().catch(() => {});
      };
      void pass(readers[0], true);
      void pass(readers[1], false);
    },
    cancel: async (reason) => void (await Promise.all(readers.map((reader) => reader.cancel(reason)))),
  });
}
