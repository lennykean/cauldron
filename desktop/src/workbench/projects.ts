// The workbench uses scripted projects by default. `?real-projects` sends requests to the engine directly.
//
// `github.com/acme/shop` works, and others with this name show what can go wrong: `acme/broken` has a mistake in a
// Dockerfile, `acme/ends` stops at once, `acme/no-image` asks for one that does not exist, `acme/needs-env` waits for
// a file, `acme/port` wants the ports of the project before it, `acme/hollow` misses what a feature should have brought,
// `acme/offline` cannot be reached, and nobody may see `acme/secret` without the password `letmein`.

import {
  CAULDRON_PATH,
  CauldronClient,
  DockerClient,
  errorResponse,
  jsonResponse,
  type ApiRequest,
  type ApiResponse,
  type Connection,
  type CreateEnvironmentOptions,
  type Environment,
  type EnvironmentEvent,
  type EnvironmentTemplate,
} from '@cauldron/api-client';
import { DockerStore, messageOf, nameOf } from '@cauldron/shared';
import { statusOf } from '../model/status.ts';
import { AccessStandIn } from './access.ts';
import { ProjectStory, type NewEvent } from './project-story.ts';

const template = (id: string, title: string, images: string[]): EnvironmentTemplate => ({ id, title, text: '', images });

const TEMPLATES: EnvironmentTemplate[] = [
  { ...template('terminal', 'Linux (built in)', ['cauldron/terminal:latest']), text: 'Shell, Git and Vim. No download.' },
  template('python-node', 'Python and Node.js', ['python:3-slim', 'node:lts-slim']),
  template('python', 'Python', ['python:3-slim']),
  template('node', 'Node.js', ['node:lts-slim']),
  template('go', 'Go', ['golang:1']),
  template('rust', 'Rust', ['rust:1-slim']),
];

interface Entry {
  environment: Environment;
  story: ProjectStory;
  events: EnvironmentEvent[];
  listeners: Set<(event: EnvironmentEvent) => void>;
}

/** `pace` scales the delays in the project script. */
export function withProjects(connection: Connection, pace = 1): Connection {
  const projects = new Projects(connection, pace);
  return {
    async request(request) {
      const path = request.path.slice(CAULDRON_PATH.length);
      const [, what, name] = path.split('/');
      if (what === 'access' && name && projects.has(name)) return projects.answerAccess(request, name);
      return request.path.startsWith(`${CAULDRON_PATH}/environments`) ? projects.answer(request, new URL(path, 'http://x')) : connection.request(request);
    },
  };
}

class Projects {
  readonly #docker: DockerClient;
  readonly #cauldron: CauldronClient;
  readonly #pace: number;
  readonly #entries = new Map<string, Entry>();
  readonly #watchers = new Set<() => void>();
  #operations = 0;

  constructor(connection: Connection, pace: number) {
    this.#docker = new DockerClient(connection);
    this.#cauldron = new CauldronClient(connection);
    this.#pace = pace;
    const store = new DockerStore(this.#docker, ['container']);
    store.subscribe(() => {
      for (const container of store.getSnapshot().containers) {
        const isFailed = statusOf(container) === 'failed';
        for (const { story } of this.#entries.values()) story.follow(container.Id, container.State === 'running' ? 'running' : isFailed ? 'failed' : 'stopped', container.State === 'running' ? 'runs' : isFailed ? 'ended with code 1' : 'stopped');
      }
    });
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  async answerAccess(request: ApiRequest, name: string): Promise<ApiResponse> {
    const running = (await this.#docker.containers.list()).filter(({ Labels }) => Labels['com.docker.compose.project'] === name && !Labels['cauldron.environment']);
    return this.#access.answer(request, name, running.map(nameOf).sort());
  }
  readonly #access = new AccessStandIn();

  answer({ method, body, upgrade, signal }: ApiRequest, { pathname, searchParams }: URL): ApiResponse {
    const [, , what, id] = pathname.split('/');
    const list = () => [...this.#entries.values()].map(({ environment }) => environment);
    if (method === 'GET' && !what) {
      if (!searchParams.has('stream')) return jsonResponse(200, list());
      return lines(signal, (send) => {
        const tell = () => send(list());
        tell();
        this.#watchers.add(tell);
        return () => this.#watchers.delete(tell);
      });
    }
    if (what === 'sources') return jsonResponse(200, ['git', 'folder', 'template', 'image']);
    if (what === 'templates') return jsonResponse(200, TEMPLATES);
    if (method === 'GET' && what === 'operations') {
      const operations = list().flatMap(({ operation }) => operation ?? []);
      if (!id) return jsonResponse(200, operations);
      const entry = [...this.#entries.values()].find(({ environment }) => environment.operation?.id === id);
      return entry ? this.#follow(entry, signal) : errorResponse(404, `No such operation: ${id}`);
    }
    const { name, ...options } = JSON.parse(body ?? '{}');
    if (what === 'create') {
      const archive = upgrade ? new TransformStream<Uint8Array, Uint8Array>() : undefined;
      const answer = this.#follow(this.#create({ name, ...options }, archive?.readable), signal);
      return archive ? { ...answer, status: 101, input: archive.writable } : answer;
    }
    const entry = this.#entries.get(name);
    if (!entry) return errorResponse(404, `There is no environment ${name}.`);
    if (what === 'rebuild' && options.noCache) entry.story.buildAgain();
    if (what === 'open' || what === 'rebuild') this.#play(entry, what, async () => ((await this.#getFiles(entry, options)) ? entry.story.run() : undefined));
    if (what === 'stop') this.#play(entry, what, () => entry.story.stop());
    if (what === 'rm') {
      this.#entries.delete(name);
      void entry.story.remove(!!options.volumes);
      this.#tell();
    }
    return this.#follow(entry, signal);
  }

  #tell(): void {
    for (const tell of this.#watchers) tell();
  }

  #follow({ events, listeners }: Entry, signal: AbortSignal | undefined): ApiResponse {
    return lines(signal, (send, close) => {
      const listener = (event: EnvironmentEvent) => {
        send(event);
        if (event.type === 'end') close();
      };
      events.forEach(listener);
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
  }

  #create({ name: wanted, from, login, filesOnly = false }: CreateEnvironmentOptions, archive: ReadableStream<Uint8Array> | undefined): Entry {
    const address = 'git' in from ? addressOf(from.git) : undefined;
    const base = wanted ?? address?.split('/').at(-1) ?? ('folder' in from ? from.folder : 'template' in from ? from.template : 'project');
    let name = base;
    for (let number = 2; this.#entries.has(name); number++) name = `${base}-${number}`;
    const change = (more: Partial<Environment>) => {
      entry.environment = { ...entry.environment, ...more };
      this.#tell();
    };
    const tell = (event: NewEvent) => this.#record(entry, event, change);
    const story = new ProjectStory({ docker: this.#docker, cauldron: this.#cauldron, name, pace: this.#pace, number: this.#entries.size, tell, change }, address);
    const entry: Entry = { environment: newEnvironment(name, from), story, events: [], listeners: new Set() };
    this.#entries.set(name, entry);
    this.#play(entry, 'create', async () => {
      if (!(await this.#getFiles(entry, { login, archive }))) return;
      story.plan(filesOnly);
      if (filesOnly) tell({ type: 'end', code: 0 });
      else await story.run();
    });
    return entry;
  }

  /** Whatever is there already does not come again. */
  async #getFiles({ environment: { source, volume }, story }: Entry, { login, archive }: Pick<CreateEnvironmentOptions, 'login'> & { archive?: ReadableStream<Uint8Array> }): Promise<boolean> {
    if (volume || !source) return true;
    if ('git' in source) {
      const isThere = await story.clone(addressOf(source.git), { branch: source.branch ?? branchIn(source.git), password: login?.password });
      // It went on here with a login, so it still does not know what it needs.
      if (isThere && !archive && login && story.rows.length === 0) story.plan(false);
      return isThere;
    }
    if ('folder' in source) await story.copy(source.folder, archive, source.size);
    else await story.start('template' in source ? source.template : 'empty');
    return true;
  }

  #record(entry: Entry, event: NewEvent, change: (more: Partial<Environment>) => void): void {
    const full = { time: Date.now(), ...event } as EnvironmentEvent;
    entry.events.push(full);
    for (const listener of [...entry.listeners]) listener(full);
    if (full.type === 'containers') change({ containers: full.containers });
    if (full.type === 'end') change({ operation: { ...entry.environment.operation!, ended: Date.now(), code: full.code, error: full.error ?? null } });
  }

  #play(entry: Entry, command: string, work: () => Promise<void>): void {
    entry.events.length = 0;
    const id = `project-${++this.#operations}`;
    const project = entry.environment.name;
    const change = (more: Partial<Environment>) => {
      entry.environment = { ...entry.environment, ...more };
      this.#tell();
    };
    change({ operation: { id, command, project, started: Date.now(), ended: null, code: null, error: null } });
    this.#record(entry, { type: 'operation', id, command, project }, change);
    work().catch((error) => this.#record(entry, { type: 'end', code: 1, error: messageOf(error) }, change));
  }
}

/** `github.com/acme/shop`, from everything that Git takes, and from links to a branch. */
const addressOf = (text: string): string => (/^[\w-]+\/[\w.-]+$/.test(text) ? `github.com/${text}` : text.replace(/^\w+:\/\//, '')).replace(/(\.git|\/tree\/.*)$/, '');
const branchIn = (text: string): string | undefined => /\/tree\/(.+)$/.exec(text)?.[1];

const newEnvironment = (name: string, source: Environment['source']): Environment => ({
  name,
  container: null,
  state: null,
  image: null,
  folder: `/workspaces/${name}`,
  volume: null,
  volumePath: '/',
  project: name,
  service: null,
  source,
  configuration: null,
  user: null,
  variables: {},
  ports: [],
  start: [],
  needs: [],
  containers: [],
  text: null,
  git: null,
  created: Date.now(),
  used: null,
  took: null,
  operation: null,
  off: null,
});

/** A stream of JSON lines. `begin` returns how to end it. */
function lines(signal: AbortSignal | undefined, begin: (send: (value: unknown) => void, close: () => void) => () => void): ApiResponse {
  let end = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let isOpen = true;
      const close = () => {
        if (!isOpen) return;
        isOpen = false;
        controller.close();
        queueMicrotask(() => end());
      };
      const send = (value: unknown) => isOpen && controller.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`));
      end = begin(send, close);
      signal?.addEventListener('abort', close);
    },
    cancel: () => end(),
  });
  return { status: 200, headers: { 'content-type': 'application/x-ndjson' }, body };
}
