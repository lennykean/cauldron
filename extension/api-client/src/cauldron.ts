import { Access } from './access.ts';
import { Api, path, type Abortable } from './api.ts';
import type { FileDetails, FileEntry, FileEntryNews, FileNews, Machine, MachineLimits, MachineSpace, Moment, MomentDetails, NetworkState, Restored, TimelineNews } from './cauldron-types.ts';
import type { Connection } from './connection.ts';
import { Environments } from './environments.ts';
import type { Kept } from './kept.ts';
import { LoginStore } from './logins.ts';
import { Projects } from './projects.ts';
import { RunStore } from './runs.ts';
import { jsonLines } from './streams.ts';
import { Terminals } from './terminals.ts';
import type { CreateContainerOptions, HostConfig } from './types.ts';
import { upload } from './upload.ts';

/** What Cauldron adds to Docker's API is below this path. */
export const CAULDRON_PATH = '/cauldron/v1';

/** The root folder of a container or of a volume. */
export type FilePlace = { container: string } | { volume: string };

/** The files of the host, which is Cauldron itself: where `-v /root/.aws:/root/.aws` leads. */
export type HostPlace = { host: true };
export type AnyPlace = FilePlace | HostPlace;

/** A connection with a program in a container. */
export interface ProgramConnection {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

/** A socket in a container where programs connect to a client. */
export interface Listening {
  /** Null for a Unix socket. */
  port: number | null;
  /** Ends with the container. Cancelling this closes the socket, and connections go on. */
  connections: ReadableStream<ProgramConnection>;
}

/**
 * What Cauldron adds to Docker's API. docs/docker-api.md describes the requests.
 *
 * A real Docker does not have these, and answers with status 404.
 */
export class CauldronClient {
  readonly access: Access;
  readonly environments: Environments;
  readonly files: Files;
  readonly logins: LoginStore;
  readonly network: Outside;
  readonly projects: Projects;
  readonly runs: RunStore;
  readonly state: State;
  readonly terminals: Terminals;
  readonly #api: Api;

  constructor(connection: Connection) {
    this.#api = new Api(connection, CAULDRON_PATH);
    this.access = new Access(this.#api);
    this.environments = new Environments(this.#api);
    this.files = new Files(this.#api);
    this.logins = new LoginStore(this.#api);
    this.network = new Outside(this.#api);
    this.projects = new Projects(this.#api);
    this.runs = new RunStore(this.#api);
    this.state = new State(this.#api);
    this.terminals = new Terminals(this.#api);
  }

  /**
   * Gives a container other variables and ports, and restarts it if it runs. These are all that it gets, besides those
   * of its image. It stays the same container.
   */
  changeContainer(id: string, values: Pick<CreateContainerOptions, 'Env'> & Pick<HostConfig, 'PortBindings'>, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/change`, { body: values, ...options });
  }

  /** Gives it the values back from before the last change. That works until it has run for ten seconds with the new ones. */
  changeContainerBack(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/change/back`, options);
  }

  /** What the engine is doing right now that a reload would end (or null if idle). */
  busy(options: Abortable = {}): Promise<{ what: string | null }> {
    return this.#api.json('GET', '/busy', options);
  }

  /** What runs now. */
  machine(options: Abortable = {}): Promise<Machine> {
    return this.#api.json('GET', '/machine', options);
  }

  machineLimits(options: Abortable = {}): Promise<MachineLimits> {
    return this.#api.json('GET', '/machine/limits', options);
  }

  setMachineLimits({ cpus, memory }: MachineLimits, options: Abortable = {}): Promise<MachineLimits> {
    return this.#api.json('POST', '/machine/limits', { ...options, body: { cpus, memory } });
  }

  /** Removes the shared CPU and memory budget. Container limits stay in effect. */
  resetMachineLimits(options: Abortable = {}): Promise<MachineLimits> {
    return this.#api.json('DELETE', '/machine/limits', options);
  }

  /** In bytes. No data moves. It fails if more than that is in use, and the message says how much. */
  resizeDisk(size: number, options: Abortable = {}): Promise<MachineSpace> {
    return this.#api.json('POST', '/machine', { ...options, body: { space: { size } } });
  }

  /** Clears the disk limit. No files move. */
  resetDiskSize(options: Abortable = {}): Promise<MachineSpace> {
    return this.#api.json('POST', '/machine', { ...options, body: { resetDiskSize: true } });
  }

  /** Removes a volume; with `ifEmpty`, refuses with status 409 if anything has been written to it. */
  removeVolume(name: string, { ifEmpty, signal }: { ifEmpty?: boolean } & Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/volumes/${name}`, { query: { ifEmpty }, signal });
  }

  /** Writes what containers have open to new files, after the browser has deleted the old ones. */
  saveAgain(options: Abortable = {}): Promise<MachineSpace> {
    return this.#api.json('POST', '/machine', { ...options, body: { saveAgain: true } });
  }

  /** Everything that takes room, who needs it, and what is lost without it. */
  kept(options: Abortable = {}): Promise<Kept> {
    return this.#api.json('GET', '/kept', options);
  }

  /** By volume: the passwords that Cauldron has made up when its data was new, by the names of their variables. */
  keptPasswords(options: Abortable = {}): Promise<Record<string, Record<string, string>>> {
    return this.#api.json('GET', '/kept/passwords', options);
  }

  /** Forgets what was translated for this browser. Programs start more slowly once, and then it is there again. */
  forgetPrograms(options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', '/kept/programs', options);
  }

  /**
   * A connection with a program that listens on 127.0.0.1 or on all addresses in a container.
   * Rejects with an `ApiError` that has the `code` ECONNREFUSED if there is none.
   */
  connect(container: string, port: number, options: Abortable = {}): Promise<ProgramConnection> {
    return this.#open({ container, port }, options);
  }

  async #open(query: { container: string; port: number } | { container: string; connection: number }, { signal }: Abortable = {}): Promise<ProgramConnection> {
    const { body, input } = await this.#api.send('POST', '/connect', { query, upgrade: true, signal });
    if (!input) throw new Error('The connection does not go both ways');
    return { readable: body, writable: input };
  }

  /**
   * Opens a socket in a container that runs, for its programs. With `path`, it is a Unix socket: one that is there
   * already goes away, and only `user` can connect, which usually is the user of the container. With `port`, it is on
   * 127.0.0.1, and 0 means any that is free. Rejects with an `ApiError` that has the `code` EADDRINUSE if somebody has it.
   *
   * Resolves when programs can connect.
   */
  async listen(container: string, place: { path: string; user?: string } | { port: number }, { signal }: Abortable = {}): Promise<Listening> {
    const { body } = await this.#api.send('POST', '/listen', { query: { container, ...place }, signal });
    const lines = jsonLines<{ path: string } | { port: number } | { connection: number }>(body).getReader();
    // The first line says that the socket is there.
    const { value: first } = await lines.read();
    const connections = new ReadableStream<ProgramConnection>({
      pull: async (stream) => {
        const { value, done } = await lines.read();
        if (done) return stream.close();
        if ('connection' in value) stream.enqueue(await this.#open({ container, connection: value.connection }));
      },
      cancel: (reason) => lines.cancel(reason),
    }, { highWaterMark: 0 });
    return { port: first && 'port' in first ? first.port : null, connections };
  }

  /** Sends a signal to a program from `exec`, for example `SIGINT`. Without a name, it is SIGTERM. */
  kill(exec: string, signalName?: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', `/exec/${encodeURIComponent(exec)}/kill`, { query: { signal: signalName }, ...options });
  }

  /** Repairs the damaged files of a container that does not run. Returns what was found, in words. */
  async repair(container: string, options: Abortable = {}): Promise<string> {
    const { found } = await this.#api.json<{ found: string }>('POST', `/containers/${encodeURIComponent(container)}/repair`, options);
    return found;
  }

  /** What runs now, and again after each interval. `interval` is in milliseconds. */
  async followMachine({ interval, signal }: { interval?: number } & Abortable = {}): Promise<ReadableStream<Machine>> {
    const { body } = await this.#api.send('GET', '/machine', { query: { stream: true, interval }, signal });
    return jsonLines(body);
  }
}

/** Saves the whole machine, and sets it back. */
class State {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** The first line has the whole timeline. After that, there is one for each change. */
  async follow({ signal }: Abortable = {}): Promise<ReadableStream<TimelineNews>> {
    const { body } = await this.#api.send('GET', '/state', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /** Whether moments are saved without asking, and how many bytes all of them may need. */
  configure({ automatic, limit, signal }: { automatic?: boolean; limit?: number } & Abortable): Promise<void> {
    return this.#api.done('POST', '/state', { body: { automatic, limit }, signal });
  }

  /** Saves the machine now. */
  save({ name, signal }: { name?: string } & Abortable = {}): Promise<Moment> {
    return this.#api.json('POST', '/state/moments', { body: { name }, signal });
  }

  inspect(id: string, options: Abortable = {}): Promise<MomentDetails> {
    return this.#api.json('GET', `/state/moments/${encodeURIComponent(id)}`, options);
  }

  /** Null takes the name away. */
  rename(id: string, name: string | null, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', `/state/moments/${encodeURIComponent(id)}`, { body: { name }, ...options });
  }

  /**
   * Sets everything back to this moment and goes on from there. All lists can be different after that.
   * The present is saved first, unless `save` is false.
   */
  restore(id: string, { save, signal }: { save?: boolean } & Abortable = {}): Promise<Restored> {
    return this.#api.json('POST', `/state/moments/${encodeURIComponent(id)}/restore`, { body: { save }, signal });
  }

  remove(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', `/state/moments/${encodeURIComponent(id)}`, options);
  }

  /** The moment as a file that another tab or PC can open. */
  async download(id: string, { signal }: Abortable = {}): Promise<{ data: ReadableStream<Uint8Array>; size: number | null }> {
    const { body, headers } = await this.#api.send('GET', `/state/moments/${encodeURIComponent(id)}/file`, { signal });
    const size = headers['content-length'];
    return { data: body, size: size === undefined ? null : Number(size) };
  }

  /** Reads a file from `download`. It becomes a new moment without a parent, and nothing else changes yet. */
  async open(file: ReadableStream<Uint8Array>, { signal }: Abortable = {}): Promise<Moment> {
    return upload(this.#api, '/state/file', {}, file, signal);
  }
}

/** What containers can reach outside. */
class Outside {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  inspect(options: Abortable = {}): Promise<NetworkState> {
    return this.#api.json('GET', '/network', options);
  }

  /** Everything now, and again after each change. */
  async follow({ signal }: Abortable = {}): Promise<ReadableStream<NetworkState>> {
    const { body } = await this.#api.send('GET', '/network', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /**
   * Turns cauldron-bridge on, or off with null. It prints the token when it starts, and `url` is for
   * one that listens on another port. The page's `own` one needs neither. `follow` says whether it answers.
   */
  useBridge(bridge: { token?: string; url?: string } | null, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/network', { body: { bridge }, ...options });
  }

  /**
   * Opens a port of a container on this PC and in previews, whenever a program listens there. This stays, also when the
   * container or the page starts again. `container` is its ID. Returns the number to use: the same one, unless somebody
   * else has that.
   */
  async openPort(container: string, port: number, options: Abortable = {}): Promise<number> {
    const { hostPort } = await this.#api.json<{ hostPort: number }>('POST', '/network/open', { body: { container, port }, ...options });
    return hostPort;
  }

  /** Closes a port that `openPort` has opened. Where somebody works, it only closes when the program ends. */
  closePort(container: string, port: number, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/network/close', { body: { container, port }, ...options });
  }
}

/** Files in containers and volumes, and of the host. A container does not have to run. */
class Files {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** What is in a folder. */
  list(place: AnyPlace, path: string, { signal }: Abortable = {}): Promise<FileEntry[]> {
    return this.#api.json('GET', '/files', { query: { ...place, path }, signal });
  }

  /** One file or folder. With `follow`, a link stands for what it leads to, and `path` says where that is. */
  stat(place: AnyPlace, path: string, { follow, signal }: { follow?: boolean } & Abortable = {}): Promise<FileDetails> {
    return this.#api.json('GET', '/files/stat', { query: { ...place, path, follow }, signal });
  }

  /**
   * The folders (or entries, with `files: true`) in which something changes, from the first line on, which is empty.
   * The end means that the container or volume is gone, or that the whole machine is another one now.
   */
  changes(place: AnyPlace, options: { files: true } & Abortable): Promise<ReadableStream<FileEntryNews>>;
  changes(place: AnyPlace, options?: { files?: false } & Abortable): Promise<ReadableStream<FileNews>>;
  async changes(place: AnyPlace, { signal, files }: { files?: boolean } & Abortable = {}): Promise<ReadableStream<FileNews | FileEntryNews>> {
    const query = files ? { ...place, files: 1 } : { ...place };
    const { body } = await this.#api.send('GET', '/files/changes', { query, signal });
    return jsonLines(body);
  }

  async read(place: AnyPlace, path: string, options: Abortable = {}): Promise<Uint8Array> {
    const body = await this.stream(place, path, options);
    return new Uint8Array(await new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
  }

  /** The same for a big file, as it comes. */
  async stream(place: AnyPlace, path: string, { signal }: Abortable = {}): Promise<ReadableStream<Uint8Array>> {
    return (await this.#api.send('GET', '/files/content', { query: { ...place, path }, signal })).body;
  }

  /** Creates the file if it is not there. The folder has to exist. `mode` is for a new file, for example 0o600. */
  async write(place: AnyPlace, path: string, data: Uint8Array | ReadableStream<Uint8Array>, { mode, signal }: { mode?: number } & Abortable = {}): Promise<void> {
    const query = { ...place, path, ...(mode !== undefined && { mode: mode.toString(8) }) };
    await upload(this.#api, '/files/content', query, data, signal);
  }

  /** Puts everything that is in a tar archive into a folder. */
  unpack(place: FilePlace, path: string, archive: ReadableStream<Uint8Array>, { signal }: Abortable = {}): Promise<void> {
    return upload(this.#api, '/files/archive', { ...place, path }, archive, signal);
  }

  /** Also creates the folders above it. It is fine if it already exists. */
  createFolder(place: AnyPlace, path: string, { signal }: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/files/folder', { query: { ...place, path }, signal });
  }

  /**
   * Copies a file, or a folder with everything in it, with its permissions, links and dates, also to another
   * place. An existing name gives status 409 unless `overwrite` was requested. With `move`, the engine
   * removes the source after checking the copy. Replacing the source itself gives status 400.
   */
  copy(place: AnyPlace, path: string, target: AnyPlace, to: string, { signal, overwrite, move }: Abortable & { overwrite?: boolean; move?: boolean } = {}): Promise<void> {
    return this.#api.done('POST', '/files/copy', { query: { ...place, path, ...asTarget(target), to, overwrite, move }, signal });
  }

  /**
   * Copies everything from a folder that is not in the one of another place yet. If something else has the name there,
   * both stay, and the copy is `NAME.suffix`: `beside` has the paths of these.
   */
  merge(place: AnyPlace, path: string, target: AnyPlace, to: string, suffix: string, { signal }: Abortable = {}): Promise<{ copied: number; beside: string[] }> {
    return this.#api.json('POST', '/files/merge', { query: { ...place, path, ...asTarget(target), to, suffix }, signal });
  }

  /** A file, or a folder with everything in it, as a tar archive. */
  async archive(place: AnyPlace, path: string, { signal }: Abortable = {}): Promise<ReadableStream<Uint8Array>> {
    return (await this.#api.send('GET', '/files/archive', { query: { ...place, path }, signal })).body;
  }

  move(place: AnyPlace, path: string, to: string, { signal, overwrite }: Abortable & { overwrite?: boolean } = {}): Promise<void> {
    return this.#api.done('POST', '/files/move', { query: { ...place, path, to, overwrite }, signal });
  }

  /** A folder goes with everything in it. The editor first asks if it contains a mount. */
  remove(place: AnyPlace, path: string, { signal, checkMounts }: Abortable & { checkMounts?: boolean } = {}): Promise<void> {
    return this.#api.done('DELETE', '/files', { query: { ...place, path, checkMounts }, signal });
  }
}

/** The place that something goes to has names of its own: `toVolume`. */
function asTarget(place: AnyPlace): Record<string, string | boolean> {
  return Object.fromEntries(Object.entries(place).map(([kind, id]) => [`to${kind[0]!.toUpperCase()}${kind.slice(1)}`, id]));
}
