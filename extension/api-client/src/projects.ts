import { ApiError, type Abortable, type Api } from './api.ts';
import { Operations } from './operations.ts';
import type {
  ContainerEvent,
  CreateProjectOptions,
  DownOptions,
  LogEvent,
  ProjectCheck,
  ProjectConfig,
  ProjectConfigOptions,
  ProjectContainer,
  ProjectContainerEvent,
  ProjectEvent,
  ProjectExecOptions,
  ProjectFiles,
  ProjectImage,
  ProjectLogOptions,
  ProjectProcesses,
  ProjectReference,
  ProjectSummary,
  RunOptions,
  ServiceOptions,
  UpOptions,
} from './project-types.ts';
import { jsonLines } from './streams.ts';
import type { Volume } from './types.ts';

/** What a method returns that changes a project. It fails if the files are wrong, before anything has happened. */
type Events = Promise<ReadableStream<ProjectEvent>>;

/** Compose projects. Every method does what the command of Docker Compose with its name does. */
export class Projects extends Operations<ProjectEvent> {
  readonly #api: Api;

  constructor(api: Api) {
    super(api, '/projects');
    this.#api = api;
  }

  // What there is

  /** All projects that have containers, networks or volumes, or an operation that goes on. */
  list(options: Abortable = {}): Promise<ProjectSummary[]> {
    return this.#api.json('GET', '/projects', options);
  }

  /** The complete list now, and again after each change. */
  async followList({ signal }: Abortable = {}): Promise<ReadableStream<ProjectSummary[]>> {
    const { body } = await this.#api.send('GET', '/projects', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  ps(project: ProjectReference, options: ServiceOptions & { /** Also those that have stopped. */ all?: boolean; orphans?: boolean } & Abortable = {}): Promise<ProjectContainer[]> {
    return this.#json('ps', project, options);
  }

  images(project: ProjectReference, options: ServiceOptions & Abortable = {}): Promise<ProjectImage[]> {
    return this.#json('images', project, options);
  }

  volumes(project: ProjectReference, options: ServiceOptions & Abortable = {}): Promise<Volume[]> {
    return this.#json('volumes', project, options);
  }

  top(project: ProjectReference, options: ServiceOptions & Abortable = {}): Promise<ProjectProcesses[]> {
    return this.#json('top', project, options);
  }

  /** Where a port of a service is open. */
  port(project: ProjectReference, options: { service: string; port: number; protocol?: string; index?: number } & Abortable): Promise<{ address: string; port: number }> {
    return this.#json('port', project, options);
  }

  // The files

  /** Reads the files and says everything that is wrong with them. It only fails if there are no files. */
  check(project: ProjectFiles, options: Abortable = {}): Promise<ProjectCheck> {
    return this.#json('check', project, options);
  }

  /** The project after all files, variables and defaults. */
  config(project: ProjectFiles, options: ProjectConfigOptions & Abortable = {}): Promise<ProjectConfig> {
    return this.#json('config', project, options);
  }

  // Output

  /** With `follow`, it goes on until all containers have stopped. */
  logs(project: ProjectReference, options: ProjectLogOptions & Abortable = {}): Promise<ReadableStream<{ time: number } & (LogEvent | ContainerEvent)>> {
    return this.#stream('logs', project, options);
  }

  /** `since` and `until` are dates or how long ago: `42m`. */
  events(project: ProjectReference, options: ServiceOptions & { since?: string; until?: string } & Abortable = {}): Promise<ReadableStream<ProjectContainerEvent>> {
    return this.#stream('events', project, options);
  }

  // Operations

  create(project: ProjectFiles, options: CreateProjectOptions & Abortable = {}): Events {
    return this.#stream('create', project, options);
  }

  up(project: ProjectFiles, options: UpOptions & Abortable = {}): Events {
    return this.#stream('up', project, options);
  }

  down(project: ProjectReference, options: DownOptions & Abortable = {}): Events {
    return this.#stream('down', project, options);
  }

  start(project: ProjectReference, options: ServiceOptions & { wait?: boolean; waitTimeout?: number } & Abortable = {}): Events {
    return this.#stream('start', project, options);
  }

  /** `timeout` is how many seconds the programs get before they are killed. */
  stop(project: ProjectReference, options: ServiceOptions & { timeout?: number } & Abortable = {}): Events {
    return this.#stream('stop', project, options);
  }

  restart(project: ProjectReference, options: ServiceOptions & { timeout?: number; noDeps?: boolean } & Abortable = {}): Events {
    return this.#stream('restart', project, options);
  }

  pause(project: ProjectReference, options: ServiceOptions & Abortable = {}): Events {
    return this.#stream('pause', project, options);
  }

  unpause(project: ProjectReference, options: ServiceOptions & Abortable = {}): Events {
    return this.#stream('unpause', project, options);
  }

  /** `killSignal` is `SIGKILL` unless it says something else. */
  kill(project: ProjectReference, { killSignal, signal, ...options }: ServiceOptions & { killSignal?: string; removeOrphans?: boolean } & Abortable = {}): Events {
    return this.#lines('kill', { project, ...options, signal: killSignal }, signal);
  }

  /** Removes containers that have stopped. */
  rm(project: ProjectReference, options: ServiceOptions & { /** Stop them first. */ stop?: boolean; /** Also their anonymous volumes. */ volumes?: boolean } & Abortable = {}): Events {
    return this.#stream('rm', project, options);
  }

  /** `scale` has the number of containers by service. */
  scale(project: ProjectFiles, options: { scale: Record<string, number>; noDeps?: boolean } & Abortable): Events {
    return this.#stream('scale', project, options);
  }

  pull(project: ProjectFiles, options: ServiceOptions & { includeDeps?: boolean; ignoreBuildable?: boolean; ignorePullFailures?: boolean; policy?: 'missing' | 'always'; quiet?: boolean } & Abortable = {}): Events {
    return this.#stream('pull', project, options);
  }

  /** With `check`, it only looks for mistakes in the Dockerfiles. If there are any, the code is 1. */
  build(project: ProjectFiles, options: ServiceOptions & { buildArg?: string[]; noCache?: boolean; pull?: boolean; withDependencies?: boolean; check?: boolean } & Abortable = {}): Events {
    return this.#stream('build', project, options);
  }

  /**
   * Prepares a container for one command. The event `ready` names it. Then attach to it and start
   * it with `DockerClient`, unless `detach` is set.
   */
  run(project: ProjectFiles, options: RunOptions & Abortable): Events {
    return this.#stream('run', project, options);
  }

  /** Prepares a program in a container that runs. Start it with `DockerClient.exec`. */
  exec(project: ProjectReference, options: ProjectExecOptions & Abortable): Promise<{ exec: string; container: string }> {
    return this.#json('exec', project, options);
  }

  /** Waits until a container of these services stops. The code is what its program returned. */
  wait(project: ProjectReference, options: ServiceOptions & { /** Then remove the project. */ downProject?: boolean } & Abortable = {}): Events {
    return this.#stream('wait', project, options);
  }

  /** Copies changed files into containers, or makes them anew, as `develop.watch` in the files says. */
  watch(project: ProjectFiles, options: ServiceOptions & { noUp?: boolean; prune?: boolean; /** Go on without a client until the project stops. */ stays?: boolean; /** Files that have changed since then count, too. */ since?: number } & Abortable = {}): Events {
    return this.#stream('watch', project, options);
  }

  async #json<T>(command: string, project: ProjectReference, { signal, ...options }: Abortable): Promise<T> {
    return this.#api.json('POST', `/projects/${command}`, { body: { project, ...options }, signal });
  }

  #stream<T>(command: string, project: ProjectReference, { signal, ...options }: Abortable): Promise<ReadableStream<T>> {
    return this.#lines(command, { project, ...options }, signal);
  }

  async #lines<T>(command: string, request: object, signal?: AbortSignal): Promise<ReadableStream<T>> {
    const { body } = await this.#api.send('POST', `/projects/${command}`, { body: request, signal });
    return jsonLines(body);
  }
}

/** What is wrong with the files, if a request failed because of that. */
export function problemsIn(error: unknown): ProjectCheck['problems'] {
  const problems = error instanceof ApiError ? error.details['problems'] : undefined;
  return Array.isArray(problems) ? problems : [];
}
