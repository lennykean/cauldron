import { Api, ApiError, path, type Abortable, type SendOptions } from './api.ts';
import type { Connection } from './connection.ts';
import { splitImageName } from './image-name.ts';
import { jsonLines, outputChunks, type OutputChunk } from './streams.ts';
import type {
  ContainerDetails,
  ContainerProcesses,
  ContainerStats,
  ContainerSummary,
  CreateContainerOptions,
  CreateNetworkOptions,
  CreateVolumeOptions,
  DiskUsage,
  DockerEvent,
  ExecDetails,
  ExecOptions,
  Filters,
  FoundImage,
  HostConfig,
  ImageDetails,
  ImageStep,
  ImageSummary,
  Info,
  Network,
  PullMessage,
  RemovedImage,
  Version,
  Volume,
} from './types.ts';

export const API_VERSION = '1.45';

/** A two-way connection with a program in a container. */
export interface Session {
  output: ReadableStream<OutputChunk>;
  /** Closing it ends the program's standard input. Output keeps arriving. */
  input: WritableStream<Uint8Array>;
}

/**
 * Docker's API, as far as wci's first version supports it.
 *
 * Methods that stream resolve once Docker has accepted the request. From then on, nothing
 * that happens is missed. Cancel the stream or abort the signal to stop it.
 */
export class DockerClient {
  readonly containers: Containers;
  readonly exec: Exec;
  readonly images: Images;
  readonly networks: Networks;
  readonly volumes: Volumes;
  readonly #api: Api;

  constructor(connection: Connection) {
    this.#api = new Api(connection, `/v${API_VERSION}`);
    this.containers = new Containers(this.#api);
    this.exec = new Exec(this.#api);
    this.images = new Images(this.#api);
    this.networks = new Networks(this.#api);
    this.volumes = new Volumes(this.#api);
  }

  async ping(options: Abortable = {}): Promise<void> {
    await this.#api.done('GET', '/_ping', options);
  }

  version(options: Abortable = {}): Promise<Version> {
    return this.#api.json('GET', '/version', options);
  }

  info(options: Abortable = {}): Promise<Info> {
    return this.#api.json('GET', '/info', options);
  }

  /** How much is on the disk. Docker has to look at all files for this, so it can take a while. */
  diskUsage({ type, signal }: { type?: 'container' | 'image' | 'volume' | 'build-cache' } & Abortable = {}): Promise<DiskUsage> {
    return this.#api.json('GET', '/system/df', { query: { type }, signal });
  }

  /** Removes these steps of builds, by the IDs of the cache. The next build makes them again. */
  removeBuildSteps(ids: readonly string[], { signal }: Abortable = {}): Promise<{ CachesDeleted: string[] | null; SpaceReclaimed: number }> {
    return this.#api.json('POST', '/build/prune', { query: { all: true, filters: { id: [...ids] } }, signal });
  }

  async events({ filters, since, until, signal }: { filters?: Filters; since?: number; until?: number } & Abortable = {}): Promise<ReadableStream<DockerEvent>> {
    const { body } = await this.#api.send('GET', '/events', { query: { filters, since, until }, signal });
    return jsonLines(body);
  }
}

class Containers {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  list({ all, limit, filters, signal }: { all?: boolean; limit?: number; filters?: Filters } & Abortable = {}): Promise<ContainerSummary[]> {
    return this.#api.json('GET', '/containers/json', { query: { all, limit, filters }, signal });
  }

  create({ name, platform, signal, ...body }: { name?: string; platform?: string } & Abortable & CreateContainerOptions): Promise<{ Id: string; Warnings: string[] }> {
    return this.#api.json('POST', '/containers/create', { query: { name, platform }, body, signal });
  }

  inspect(id: string, options: Abortable = {}): Promise<ContainerDetails> {
    return this.#api.json('GET', path`/containers/${id}/json`, options);
  }

  start(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/start`, options);
  }

  /** `timeout` is how many seconds the program gets before it is killed. */
  stop(id: string, { timeout, stopSignal, signal }: { timeout?: number; stopSignal?: string } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/stop`, { query: { t: timeout, signal: stopSignal }, signal });
  }

  restart(id: string, { timeout, stopSignal, signal }: { timeout?: number; stopSignal?: string } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/restart`, { query: { t: timeout, signal: stopSignal }, signal });
  }

  /** `killSignal` is `SIGKILL` unless it says something else. */
  kill(id: string, { killSignal, signal }: { killSignal?: string } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/kill`, { query: { signal: killSignal }, signal });
  }

  /** Resolves when the container stops. */
  wait(id: string, { condition, signal }: { condition?: 'not-running' | 'next-exit' | 'removed' } & Abortable = {}): Promise<{ StatusCode: number; Error?: { Message: string } }> {
    return this.#api.json('POST', path`/containers/${id}/wait`, { query: { condition }, signal });
  }

  /** What the container has changed in the files of its image: 0 is changed, 1 is new and 2 is gone. */
  async changes(id: string, options: Abortable = {}): Promise<{ Path: string; Kind: 0 | 1 | 2 }[]> {
    return (await this.#api.json<{ Path: string; Kind: 0 | 1 | 2 }[] | null>('GET', path`/containers/${id}/changes`, options)) ?? [];
  }

  /** All its files, as a tar archive. */
  async export(id: string, options: Abortable = {}): Promise<ReadableStream<Uint8Array>> {
    return (await this.#api.send('GET', path`/containers/${id}/export`, options)).body;
  }

  /** Changes what can change without a new container. */
  update(id: string, settings: Partial<Pick<HostConfig, 'RestartPolicy'>>, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/update`, { body: settings, ...options });
  }

  rename(id: string, name: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/rename`, { query: { name }, ...options });
  }

  remove(id: string, { force, volumes, signal }: { /** Also when it runs. */ force?: boolean; /** Also its anonymous volumes. */ volumes?: boolean } & Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/containers/${id}`, { query: { force, v: volumes }, signal });
  }

  /** `tail` is the number of lines to start with. Without it, everything is sent. */
  async logs(id: string, { follow, tail, since, until, timestamps, stdout = true, stderr = true, signal }: { follow?: boolean; tail?: number; since?: number; until?: number; timestamps?: boolean; stdout?: boolean; stderr?: boolean } & Abortable = {}): Promise<ReadableStream<OutputChunk>> {
    const { headers, body } = await this.#api.send('GET', path`/containers/${id}/logs`, { query: { follow, tail, since, until, timestamps, stdout, stderr }, signal });
    return outputChunks(body, headers['content-type']);
  }

  /** What the container uses, once per second. */
  async stats(id: string, { signal }: Abortable = {}): Promise<ReadableStream<ContainerStats>> {
    const { body } = await this.#api.send('GET', path`/containers/${id}/stats`, { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /** The processes, with the columns of `ps -ef`. */
  top(id: string, options: Abortable = {}): Promise<ContainerProcesses> {
    return this.#api.json('GET', path`/containers/${id}/top`, options);
  }

  /** Connects to the container's main program. Attach before `start` to see everything. */
  attach(id: string, { logs, stdin = true, stdout = true, stderr = true, signal }: { /** First send what was printed before. */ logs?: boolean; stdin?: boolean; stdout?: boolean; stderr?: boolean } & Abortable = {}): Promise<Session> {
    return session(this.#api, path`/containers/${id}/attach`, { query: { stream: true, logs, stdin, stdout, stderr }, signal });
  }

  /** Changes the size of the container's terminal. */
  resize(id: string, { width, height, signal }: { width: number; height: number } & Abortable): Promise<void> {
    return this.#api.done('POST', path`/containers/${id}/resize`, { query: { w: width, h: height }, signal });
  }
}

/** Runs another program in a container: `create` prepares it and `start` runs it. */
class Exec {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  create(containerId: string, { signal, ...body }: ExecOptions & Abortable): Promise<{ Id: string }> {
    return this.#api.json('POST', path`/containers/${containerId}/exec`, { body, signal });
  }

  /** `tty` must be the same as in `create`. */
  start(id: string, { tty = false, signal }: { tty?: boolean } & Abortable = {}): Promise<Session> {
    return session(this.#api, path`/exec/${id}/start`, { body: { Detach: false, Tty: tty }, signal });
  }

  /** Starts it without connecting to it. */
  startDetached(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/exec/${id}/start`, { body: { Detach: true }, ...options });
  }

  resize(id: string, { width, height, signal }: { width: number; height: number } & Abortable): Promise<void> {
    return this.#api.done('POST', path`/exec/${id}/resize`, { query: { w: width, h: height }, signal });
  }

  inspect(id: string, options: Abortable = {}): Promise<ExecDetails> {
    return this.#api.json('GET', path`/exec/${id}/json`, options);
  }
}

class Images {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  list({ all, filters, signal }: { all?: boolean; filters?: Filters } & Abortable = {}): Promise<ImageSummary[]> {
    return this.#api.json('GET', '/images/json', { query: { all, filters }, signal });
  }

  /** The stream ends when the image is complete, and fails when Docker reports an error. */
  async pull(image: string, { platform, signal }: { /** For example `linux/arm64`. */ platform?: string } & Abortable = {}): Promise<ReadableStream<PullMessage>> {
    const { name, tag } = splitImageName(image);
    const { body } = await this.#api.send('POST', '/images/create', { query: { fromImage: name, tag, platform }, signal });
    return jsonLines<PullMessage>(body).pipeThrough(
      new TransformStream({
        // At this point the status is already 200, so Docker reports errors as a line.
        transform(message, controller) {
          if (message.error) throw new ApiError(500, message.error);
          controller.enqueue(message);
        },
      }),
    );
  }

  async inspect(image: string, { platform, signal }: { platform?: string } & Abortable = {}): Promise<ImageDetails> {
    const wanted = platform ? imagePlatform(platform) : undefined;
    const query = { platform: JSON.stringify(wanted) };
    const found = await this.#api.json<ImageDetails>('GET', `/images/${imagePath(image)}/json`, { query, signal });
    // Older engines can ignore the platform query and return a different image.
    if (wanted) {
      const sameVariant = !wanted.variant || wanted.variant === found.Variant || (wanted.architecture === 'arm64' && wanted.variant === 'v8' && !found.Variant);
      if (wanted.os !== found.Os?.toLowerCase() || wanted.architecture !== found.Architecture || !sameVariant) {
        throw new ApiError(404, `Image ${image} is unavailable for ${platform}.`);
      }
    }
    return found;
  }

  /** The steps that made the image, the newest first. */
  history(image: string, options: Abortable = {}): Promise<ImageStep[]> {
    return this.#api.json('GET', `/images/${imagePath(image)}/history`, options);
  }

  /** Looks for images on Docker Hub. */
  search(term: string, { limit, signal }: { limit?: number } & Abortable = {}): Promise<FoundImage[]> {
    return this.#api.json('GET', '/images/search', { query: { term, limit }, signal });
  }

  /** The image as a tar archive, for `docker load`. */
  async save(image: string, options: Abortable = {}): Promise<ReadableStream<Uint8Array>> {
    return (await this.#api.send('GET', `/images/${imagePath(image)}/get`, options)).body;
  }

  remove(image: string, { force, signal }: { force?: boolean } & Abortable = {}): Promise<RemovedImage[]> {
    return this.#api.json('DELETE', `/images/${imagePath(image)}`, { query: { force }, signal });
  }
}

class Networks {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  list({ filters, signal }: { filters?: Filters } & Abortable = {}): Promise<Network[]> {
    return this.#api.json('GET', '/networks', { query: { filters }, signal });
  }

  create({ signal, ...body }: CreateNetworkOptions & Abortable): Promise<{ Id: string; Warning: string }> {
    return this.#api.json('POST', '/networks/create', { body, signal });
  }

  inspect(id: string, options: Abortable = {}): Promise<Network> {
    return this.#api.json('GET', path`/networks/${id}`, options);
  }

  remove(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/networks/${id}`, options);
  }

  /** Others in the network then find the container by its name, and by the `aliases`. */
  connect(id: string, container: string, { aliases, signal }: { aliases?: string[] } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/networks/${id}/connect`, { body: { Container: container, EndpointConfig: { Aliases: aliases } }, signal });
  }

  disconnect(id: string, container: string, { force, signal }: { force?: boolean } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/networks/${id}/disconnect`, { body: { Container: container, Force: force }, signal });
  }
}

class Volumes {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  async list({ filters, signal }: { filters?: Filters } & Abortable = {}): Promise<Volume[]> {
    const { Volumes } = await this.#api.json<{ Volumes: Volume[] | null }>('GET', '/volumes', { query: { filters }, signal });
    return Volumes ?? [];
  }

  /** Returns the existing volume when there already is one with this name. */
  create({ signal, ...body }: CreateVolumeOptions & Abortable = {}): Promise<Volume> {
    return this.#api.json('POST', '/volumes/create', { body, signal });
  }

  inspect(name: string, options: Abortable = {}): Promise<Volume> {
    return this.#api.json('GET', path`/volumes/${name}`, options);
  }

  remove(name: string, { force, signal }: { force?: boolean } & Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/volumes/${name}`, { query: { force }, signal });
  }
}

async function session(api: Api, path: string, options: SendOptions): Promise<Session> {
  const { headers, body, input } = await api.send('POST', path, { ...options, upgrade: true });
  if (!input) throw new Error('The connection does not go both ways');
  return { output: outputChunks(body, headers['content-type']), input };
}

/** Image names contain slashes, and Docker expects them as they are. */
function imagePath(image: string): string {
  return image.split('/').map(encodeURIComponent).join('/');
}

/** Inspect takes a JSON object. Create and pull take the slash-separated name. */
function imagePlatform(platform: string) {
  const parts = platform.split('/');
  if (parts.length === 1) parts.unshift('linux');
  const [os, arch, variant] = parts;
  if (!os || !arch || parts.length > 3) throw new ApiError(400, 'Invalid image platform.');
  const architecture = arch === 'aarch64' ? 'arm64' : arch === 'x86_64' || arch === 'x86-64' ? 'amd64' : arch;
  return { os: os.toLowerCase(), architecture, variant: variant || undefined };
}
