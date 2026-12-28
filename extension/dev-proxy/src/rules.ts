// The safety rules. Everything a client sends goes through here before Docker sees it.
//
//  1. Only the endpoints of the first version exist, and a few of the later ones that only read.
//  2. Everything the proxy creates gets the label.
//  3. Containers, volumes and networks without the label do not exist for the client.
//  4. Options that wci does not support are refused by name. See options.ts.
//  5. Only images that this proxy pulled can be removed.

import { posix } from 'node:path';
import {
  API_VERSION,
  ConnectionError,
  errorResponse,
  jsonResponse,
  messageIn,
  type ApiRequest,
  type ApiResponse,
  type Connection,
  type ContainerDetails,
  type ContainerSummary,
  type CreateContainerOptions,
  type CreateVolumeOptions,
  type Filters,
  type ImageDetails,
  type ImageSummary,
  type Info,
  type Labels,
  type Network,
  type Version,
  type Volume,
} from '@cauldron/api-client';
import { visibleEvents } from './events.ts';
import { hasLabel, LABEL_FILTER, withLabel } from './label.ts';
import { parseContainerOptions, parseExecOptions, parseExecStartOptions, parseNetworkOptions, parseVolumeOptions, Refusal } from './options.ts';

/** A request that goes on to Docker. */
interface DockerRequest {
  method: ApiRequest['method'];
  /** Without the version. Names in it have been replaced by full ids. */
  path: string;
  query?: URLSearchParams;
  upgrade?: boolean;
  signal?: AbortSignal;
}

/** A request from the client, after its path and parameters were checked. */
interface Call extends DockerRequest {
  query: URLSearchParams;
  /** What the name in the path stands for: a full id, or the name of a volume or image. */
  id: string;
  /** Has not been checked. Docker must never see it as it is. */
  body: string | undefined;
  /** Has not been checked either. */
  headers: Record<string, string>;
}

type Rule = (this: Rules, call: Call) => Promise<ApiResponse>;

/** A connection to Docker that follows the rules. */
export class Rules implements Connection {
  readonly #docker: Connection;
  /** The ids of images that were not on this PC before the proxy pulled them. */
  readonly #pulledImages = new Set<string>();

  constructor(docker: Connection) {
    this.#docker = docker;
  }

  async request(request: ApiRequest): Promise<ApiResponse> {
    try {
      return await this.#answer(request);
    } catch (error) {
      if (error instanceof Refusal) return errorResponse(error.status, error.message);
      // This is how a client can tell "Docker is not running" from "the proxy is not running".
      if (error instanceof ConnectionError) return errorResponse(502, error.message);
      throw error;
    }
  }

  async #answer({ method, path, headers = {}, body, upgrade, signal }: ApiRequest): Promise<ApiResponse> {
    const [pathname, search] = splitOnce(String(path), '?');
    const { route, name } = findRoute(method, withoutVersion(pathname));
    // Each parameter once, so that Docker cannot read another value than the rules did.
    const query = new URLSearchParams(Object.fromEntries(new URLSearchParams(search)));
    for (const parameter of query.keys()) {
      if (!route.query.includes(parameter)) throw new Refusal(400, `The parameter ${parameter} is not supported for ${method} ${route.path}`);
    }
    const id = route.kind ? await this.#resolve(route.kind, name, signal) : '';
    const dockerPath = route.path.replace(/:\w+/, () => (route.kind === 'image' ? id : encodeURIComponent(id)));
    return route.rule.call(this, { method, path: dockerPath, id, query, body, upgrade, headers, signal });
  }

  // --- Requests to Docker

  async #send({ method, path, query, upgrade, signal }: DockerRequest, body?: object, headers: Record<string, string> = {}): Promise<ApiResponse> {
    const response = await this.#docker.request({
      method,
      path: `/v${API_VERSION}${path}${query?.size ? `?${query}` : ''}`,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body && JSON.stringify(body),
      upgrade,
      signal,
    });
    const type = response.headers['content-type'];
    return { ...response, headers: type ? { 'content-type': type } : {} };
  }

  /** For an answer in JSON. When Docker answers with an error, that becomes the answer to the client. */
  async #json<T>(request: DockerRequest, body?: object): Promise<T> {
    const response = await this.#send(request, body);
    const text = await textOf(response);
    if (response.status >= 400) throw new Refusal(response.status, messageIn(text) ?? text.trim());
    return JSON.parse(text);
  }

  /** Undefined when Docker says that there is no such object. */
  async #find<T>(path: string, signal: AbortSignal | undefined): Promise<T | undefined> {
    try {
      return await this.#json<T>({ method: 'GET', path, signal });
    } catch (error) {
      if (error instanceof Refusal && error.status === 404) return undefined;
      throw error;
    }
  }

  // --- What the client can see

  async #containers(signal: AbortSignal | undefined, filters: Filters = {}, options: Record<string, string> = { all: '1' }): Promise<ContainerSummary[]> {
    const query = new URLSearchParams({ ...options, filters: labelled(filters) });
    return (await this.#json<ContainerSummary[]>({ method: 'GET', path: '/containers/json', query, signal })).filter(hasLabel);
  }

  async #networks(signal: AbortSignal | undefined, filters: Filters = {}): Promise<Network[]> {
    const query = new URLSearchParams({ filters: labelled(filters) });
    return (await this.#json<Network[]>({ method: 'GET', path: '/networks', query, signal })).filter(hasLabel);
  }

  async #volumes(signal: AbortSignal | undefined, filters: Filters = {}): Promise<Volume[]> {
    const query = new URLSearchParams({ filters: labelled(filters) });
    const { Volumes } = await this.#json<{ Volumes: Volume[] | null }>({ method: 'GET', path: '/volumes', query, signal });
    return (Volumes ?? []).filter(hasLabel);
  }

  /**
   * Turns the name in a request into a full id, or answers "no such ..." as Docker would.
   * It only looks among the objects that have the label. From then on the proxy works with
   * the id, so it does not matter when a name moves to another object.
   */
  async #resolve(kind: Kind, name: string, signal: AbortSignal | undefined): Promise<string> {
    switch (kind) {
      case 'container':
        return resolveId(name, await this.#containers(signal), (container) => isNamed(container, name), `No such container: ${name}`);
      case 'network':
        return resolveId(name, await this.#networks(signal), ({ Name }) => Name === name, `network ${name} not found`);
      case 'volume':
        if ((await this.#volumes(signal)).some(({ Name }) => Name === name)) return name;
        throw new Refusal(404, `get ${name}: no such volume`);
      case 'exec': {
        const exec = /^[0-9a-f]+$/.test(name) ? await this.#find<{ ID: string; ContainerID: string }>(`/exec/${name}/json`, signal) : undefined;
        if (exec && (await this.#containers(signal)).some(({ Id }) => Id === exec.ContainerID)) return exec.ID;
        throw new Refusal(404, `No such exec instance: ${name}`);
      }
      case 'image':
        return checkImageName(name);
    }
  }

  // --- The rules for each endpoint

  /** The path and the parameters have been checked, and nothing else goes on to Docker. */
  async forward({ method, path, query, upgrade, signal }: Call): Promise<ApiResponse> {
    return this.#send({ method, path, query, upgrade, signal });
  }

  async ping(call: Call): Promise<ApiResponse> {
    const response = await this.#send(call);
    // Clients choose their version based on this.
    return { ...response, headers: { ...response.headers, 'api-version': API_VERSION, ostype: 'linux' } };
  }

  async version(call: Call): Promise<ApiResponse> {
    return jsonResponse(200, { ...(await this.#json<Version>(call)), ApiVersion: API_VERSION, MinAPIVersion: API_VERSION });
  }

  async info(call: Call): Promise<ApiResponse> {
    const [info, containers] = await Promise.all([this.#json<Info>(call), this.#containers(call.signal)]);
    const running = containers.filter(({ State }) => State === 'running' || State === 'restarting').length;
    const paused = containers.filter(({ State }) => State === 'paused').length;
    return jsonResponse(200, {
      ...info,
      Containers: containers.length,
      ContainersRunning: running,
      ContainersPaused: paused,
      ContainersStopped: containers.length - running - paused,
    });
  }

  async events({ method, path, query, signal }: Call): Promise<ApiResponse> {
    // Docker has to send every kind of event, because the ones about new networks and
    // volumes are needed here even when the client does not want them.
    const { event: actions, ...filters } = readFilters(query);
    query.set('filters', JSON.stringify(filters));
    const response = await this.#send({ method, path, query, signal });
    if (response.status >= 400) return response;
    try {
      const body = await visibleEvents(response.body, actions, {
        current: async () => {
          const [containers, networks, volumes] = await Promise.all([this.#containers(signal), this.#networks(signal), this.#volumes(signal)]);
          return { container: containers.map(({ Id }) => Id), network: networks.map(({ Id }) => Id), volume: volumes.map(({ Name }) => Name) };
        },
        hasLabel: async (type, id) => hasLabel((await this.#find<{ Labels: Labels | null }>(`/${type}s/${encodeURIComponent(id)}`, signal)) ?? {}),
      });
      return { ...response, body };
    } catch (error) {
      await response.body.cancel();
      throw error;
    }
  }

  async listContainers({ query, signal }: Call): Promise<ApiResponse> {
    const filters = readFilters(query);
    // These name another container, and Docker's answer would tell whether it exists.
    for (const filter of ['before', 'since']) if (filters[filter]) throw new Refusal(400, `The filter ${filter} is not supported`);
    const { filters: _, ...options } = Object.fromEntries(query);
    return jsonResponse(200, await this.#containers(signal, filters, options));
  }

  async createContainer({ method, path, query, body, signal }: Call): Promise<ApiResponse> {
    const options = parseContainerOptions(body);
    const image = await this.#json<ImageDetails>({ method: 'GET', path: `/images/${checkImageName(options.Image)}/json`, signal });
    const warnings = publishPorts(options, image);
    await this.#checkNetworks(options, signal);
    await this.#prepareVolumes(options, image, signal);

    const response = await this.#send({ method, path, query, signal }, withLabel(options));
    const name = query.get('name');
    if (response.status === 409 && name && !(await this.#containers(signal)).some((container) => isNamed(container, name))) {
      // Docker's own message would contain the id of the other container.
      throw new Refusal(409, `The name ${name} is already in use by a container without the label ${LABEL_FILTER}`);
    }
    if (response.status >= 400 || warnings.length === 0) return response;
    const created: { Id: string; Warnings: string[] | null } = JSON.parse(await textOf(response));
    return jsonResponse(response.status, { ...created, Warnings: [...(created.Warnings ?? []), ...warnings] });
  }

  /** A container can use Docker's standard network, no network, or networks with the label. */
  async #checkNetworks({ HostConfig, NetworkingConfig }: CreateContainerOptions, signal: AbortSignal | undefined): Promise<void> {
    for (const name of [HostConfig?.NetworkMode, ...Object.keys(NetworkingConfig?.EndpointsConfig ?? {})]) {
      if (name && !['default', 'bridge', 'none'].includes(name)) await this.#resolve('network', name, signal);
    }
  }

  /**
   * Docker creates missing volumes on its own, without the label. So this creates the named
   * ones first, and turns the anonymous ones into mounts, which can carry the label.
   */
  async #prepareVolumes(options: CreateContainerOptions, image: ImageDetails, signal: AbortSignal | undefined): Promise<void> {
    const host = (options.HostConfig ??= {});
    const mounts = (host.Mounts ??= []);
    const binds = (host.Binds ?? []).map((bind) => bind.split(':') as [name: string, target: string]);

    const named = new Set([...binds.map(([name]) => name), ...mounts.map((mount) => (mount.Type === 'volume' ? mount.Source : undefined))]);
    for (const name of named) if (name) await this.#createVolume({ Name: name }, signal);

    const used = [...binds.map(([, target]) => target), ...mounts.map(({ Target }) => Target), ...Object.keys(host.Tmpfs ?? {})].map(cleanPath);
    const wanted = [...Object.keys(image.Config?.Volumes ?? {}), ...Object.keys(options.Volumes ?? {})].map(cleanPath);
    for (const target of new Set(wanted)) if (!used.includes(target)) mounts.push({ Type: 'volume', Target: target });
    for (const mount of mounts) if (mount.Type === 'volume') mount.VolumeOptions = withLabel(mount.VolumeOptions ?? {});
  }

  /** Returns the existing volume when there already is one with this name, as Docker does. */
  async #createVolume(options: CreateVolumeOptions, signal: AbortSignal | undefined): Promise<Volume> {
    const existing = options.Name ? await this.#find<Volume>(`/volumes/${encodeURIComponent(options.Name)}`, signal) : undefined;
    const volume = existing ?? (await this.#json<Volume>({ method: 'POST', path: '/volumes/create', signal }, withLabel(options)));
    if (!hasLabel(volume)) throw new Refusal(409, `The volume ${options.Name} already exists, but without the label ${LABEL_FILTER}`);
    return volume;
  }

  async removeContainer(call: Call): Promise<ApiResponse> {
    if (isTrue(call.query.get('v'))) {
      // Docker removes the anonymous volumes too. If the container was not created through
      // this proxy, they may not have the label.
      const { Mounts } = await this.#json<ContainerDetails>({ method: 'GET', path: `${call.path}/json`, signal: call.signal });
      const labelled = (await this.#volumes(call.signal)).map(({ Name }) => Name);
      const other = Mounts.find(({ Type, Name = '' }) => Type === 'volume' && /^[0-9a-f]{64}$/.test(Name) && !labelled.includes(Name));
      if (other) throw new Refusal(409, `This would also remove the volume ${other.Name}, which does not have the label ${LABEL_FILTER}. Remove the container without its volumes`);
    }
    return this.forward(call);
  }

  async createExec({ method, path, body, signal }: Call): Promise<ApiResponse> {
    return this.#send({ method, path, signal }, parseExecOptions(body));
  }

  async startExec({ method, path, body, upgrade, signal }: Call): Promise<ApiResponse> {
    return this.#send({ method, path, upgrade, signal }, parseExecStartOptions(body));
  }

  async pullImage({ method, path, query, headers, signal }: Call): Promise<ApiResponse> {
    const image = query.get('fromImage') ?? '';
    const tag = query.get('tag') ?? '';
    if (!tag && !/[@:][^/]+$/.test(image)) throw new Refusal(400, 'The image needs a tag. Without one, Docker would pull every tag there is');
    const name = checkImageName(tag ? `${image}${tag.includes(':') ? '@' : ':'}${tag}` : image);
    const images = await this.#json<ImageSummary[]>({ method: 'GET', path: '/images/json', query: new URLSearchParams({ all: '1' }), signal });

    const login = headers['x-registry-auth'];
    const response = await this.#send({ method, path, query, signal }, undefined, login ? { 'x-registry-auth': login } : {});
    if (response.status >= 400) return response;
    const remember = async () => {
      const pulled = await this.#find<ImageDetails>(`/images/${name}/json`, signal);
      if (pulled && !images.some(({ Id }) => Id === pulled.Id)) this.#pulledImages.add(pulled.Id);
    };
    return { ...response, body: response.body.pipeThrough(new TransformStream({ flush: remember })) };
  }

  async removeImage(call: Call): Promise<ApiResponse> {
    const { Id } = await this.#json<ImageDetails>({ method: 'GET', path: `${call.path}/json`, signal: call.signal });
    if (!this.#pulledImages.has(Id)) throw new Refusal(403, `The proxy only removes images that it pulled itself since it started, and ${call.id} is not one of them`);
    return this.forward(call);
  }

  async listNetworks({ query, signal }: Call): Promise<ApiResponse> {
    return jsonResponse(200, await this.#networks(signal, readFilters(query)));
  }

  async createNetwork({ method, path, body, signal }: Call): Promise<ApiResponse> {
    return this.#send({ method, path, signal }, withLabel(parseNetworkOptions(body)));
  }

  async inspectNetwork(call: Call): Promise<ApiResponse> {
    const [network, containers] = await Promise.all([this.#json<Network>(call), this.#containers(call.signal)]);
    const visible = Object.entries(network.Containers ?? {}).filter(([id]) => containers.some(({ Id }) => Id === id));
    return jsonResponse(200, { ...network, Containers: Object.fromEntries(visible) });
  }

  async removeNetwork(call: Call): Promise<ApiResponse> {
    const [network, containers] = await Promise.all([this.#json<Network>({ ...call, method: 'GET' }), this.#containers(call.signal)]);
    // Docker would refuse this too, but its message would contain the names of the containers.
    const others = Object.keys(network.Containers ?? {}).some((id) => !containers.some(({ Id }) => Id === id));
    if (others) throw new Refusal(403, `The network ${network.Name} is in use by a container without the label ${LABEL_FILTER}`);
    return this.forward(call);
  }

  async listVolumes({ query, signal }: Call): Promise<ApiResponse> {
    return jsonResponse(200, { Volumes: await this.#volumes(signal, readFilters(query)), Warnings: null });
  }

  async createVolume({ body, signal }: Call): Promise<ApiResponse> {
    return jsonResponse(201, await this.#createVolume(parseVolumeOptions(body), signal));
  }
}

// --- Endpoints

type Kind = 'container' | 'exec' | 'image' | 'network' | 'volume';

interface Route {
  method: string;
  path: string;
  pattern: RegExp;
  /** What the name in the path stands for. It is resolved before the rule runs, so no rule can forget it. */
  kind: Kind | undefined;
  /** The parameters that a client can use. */
  query: string[];
  rule: Rule;
}

const rule = Rules.prototype;

/** The endpoints of the first version in docs/docker-api.md. There are no others. */
export const routes: Route[] = [
  route('GET', '/_ping', [], rule.ping),
  route('HEAD', '/_ping', [], rule.ping),
  route('GET', '/version', [], rule.version),
  route('GET', '/info', [], rule.info),
  route('GET', '/events', ['since', 'until', 'filters'], rule.events),

  route('GET', '/containers/json', ['all', 'limit', 'size', 'filters'], rule.listContainers),
  route('POST', '/containers/create', ['name', 'platform'], rule.createContainer),
  route('GET', '/containers/:container/json', ['size'], rule.forward),
  route('POST', '/containers/:container/start', ['detachKeys'], rule.forward),
  route('POST', '/containers/:container/stop', ['t', 'signal'], rule.forward),
  route('POST', '/containers/:container/restart', ['t', 'signal'], rule.forward),
  route('POST', '/containers/:container/kill', ['signal'], rule.forward),
  route('POST', '/containers/:container/wait', ['condition'], rule.forward),
  route('POST', '/containers/:container/attach', ['logs', 'stream', 'stdin', 'stdout', 'stderr', 'detachKeys'], rule.forward),
  route('GET', '/containers/:container/logs', ['follow', 'stdout', 'stderr', 'since', 'until', 'timestamps', 'tail'], rule.forward),
  route('GET', '/containers/:container/stats', ['stream', 'one-shot'], rule.forward),
  route('GET', '/containers/:container/top', ['ps_args'], rule.forward),
  route('POST', '/containers/:container/resize', ['h', 'w'], rule.forward),
  route('DELETE', '/containers/:container', ['v', 'force'], rule.removeContainer),

  route('POST', '/containers/:container/exec', [], rule.createExec),
  route('POST', '/exec/:exec/start', [], rule.startExec),
  route('POST', '/exec/:exec/resize', ['h', 'w'], rule.forward),
  route('GET', '/exec/:exec/json', [], rule.forward),

  route('GET', '/images/json', ['all', 'filters', 'shared-size', 'digests'], rule.forward),
  route('POST', '/images/create', ['fromImage', 'tag', 'platform'], rule.pullImage),
  route('GET', '/images/search', ['term', 'limit', 'filters'], rule.forward),
  route('GET', '/images/:image/json', [], rule.forward),
  route('GET', '/images/:image/history', [], rule.forward),
  route('DELETE', '/images/:image', ['force', 'noprune'], rule.removeImage),

  route('GET', '/networks', ['filters'], rule.listNetworks),
  route('POST', '/networks/create', [], rule.createNetwork),
  route('GET', '/networks/:network', ['verbose', 'scope'], rule.inspectNetwork),
  route('DELETE', '/networks/:network', [], rule.removeNetwork),

  route('GET', '/volumes', ['filters'], rule.listVolumes),
  route('POST', '/volumes/create', [], rule.createVolume),
  route('GET', '/volumes/:volume', [], rule.forward),
  route('DELETE', '/volumes/:volume', ['force'], rule.forward),
];

function route(method: string, path: string, query: string[], rule: Rule): Route {
  const kind = /:(\w+)/.exec(path)?.[1] as Kind | undefined;
  // Only the names of images can contain slashes.
  const pattern = new RegExp(`^${path.replace(/:\w+/, kind === 'image' ? '(.+)' : '([^/]+)')}$`);
  return { method, path, pattern, kind, query, rule };
}

function findRoute(method: string, path: string): { route: Route; name: string } {
  for (const route of routes) {
    const match = route.method === method && route.pattern.exec(path);
    if (match) return { route, name: decode(match[1] ?? '') };
  }
  throw new Refusal(404, `${method} ${path} is not part of the first version of the API`);
}

function withoutVersion(path: string): string {
  const [, version, rest] = /^\/v(\d+\.\d+)(\/.*)$/.exec(path) ?? [];
  if (!version || !rest) return path;
  if (version !== API_VERSION) throw new Refusal(400, `API version ${version} is not supported. This proxy only offers version ${API_VERSION}`);
  return rest;
}

// --- Small helpers

function textOf(response: ApiResponse): Promise<string> {
  return new Response(response.body as ReadableStream<Uint8Array<ArrayBuffer>>).text();
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new Refusal(400, `${text} is not a valid name`);
  }
}

function splitOnce(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + separator.length)];
}

/** What Docker takes for yes: everything except these. */
function isTrue(value: string | null): boolean {
  return !['', '0', 'no', 'false', 'none'].includes((value ?? '').trim().toLowerCase());
}

function cleanPath(path: string | undefined): string {
  return posix.join('/', path ?? '').replace(/(.)\/$/, '$1');
}

function isNamed({ Names }: ContainerSummary, name: string): boolean {
  return !!Names?.includes(`/${name.replace(/^\//, '')}`);
}

/** The name becomes part of a path, so it must not be able to lead anywhere else. */
function checkImageName(name: unknown): string {
  if (typeof name === 'string' && /^[a-zA-Z0-9][\w.:@-]*(\/[a-zA-Z0-9][\w.:@-]*)*$/.test(name)) return name;
  throw new Refusal(400, `${JSON.stringify(name ?? '')} is not a valid image name`);
}

/** Looks in the same order as Docker: a full id, then a name, then the start of an id. */
function resolveId<T extends { Id: string }>(text: string, visible: T[], hasName: (object: T) => boolean, notFound: string): string {
  const exact = visible.find(({ Id }) => Id === text) ?? visible.find(hasName);
  if (exact) return exact.Id;
  const [match, another] = /^[0-9a-f]+$/.test(text) ? visible.filter(({ Id }) => Id.startsWith(text)) : [];
  if (another) throw new Refusal(400, `Multiple IDs found with provided prefix: ${text}`);
  if (!match) throw new Refusal(404, notFound);
  return match.Id;
}

/** Clients send filters as `{"label": ["a"]}` or, in an older format, as `{"label": {"a": true}}`. */
function readFilters(query: URLSearchParams): Filters {
  try {
    const filters: Record<string, string[] | Record<string, boolean>> = JSON.parse(query.get('filters') || '{}');
    return Object.fromEntries(Object.entries(filters).map(([name, values]) => [name, Array.isArray(values) ? values : Object.keys(values)]));
  } catch {
    throw new Refusal(400, 'The filters are not valid');
  }
}

/** Docker only returns objects that have every label in the list. */
function labelled(filters: Filters): string {
  return JSON.stringify({ ...filters, label: [...(filters.label ?? []), LABEL_FILTER] });
}

/** Docker would open ports to the whole network by default. This opens them on this PC only. */
function publishPorts({ HostConfig: host = {}, ExposedPorts }: CreateContainerOptions, image: ImageDetails): string[] {
  if (host.PublishAllPorts) {
    const exposed = Object.keys({ ...image.Config?.ExposedPorts, ...ExposedPorts });
    host.PortBindings = { ...Object.fromEntries(exposed.map((port) => [port, [{}]])), ...host.PortBindings };
    host.PublishAllPorts = false;
  }
  const bindings = Object.values(host.PortBindings ?? {}).flatMap((bindings) => bindings ?? []);
  const open = bindings.filter(({ HostIp }) => !HostIp);
  for (const binding of open) binding.HostIp = '127.0.0.1';
  return open.length > 0 ? ['Published ports can only be reached from this PC, at 127.0.0.1'] : [];
}
