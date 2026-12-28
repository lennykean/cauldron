import type { Abortable, Api } from './api.ts';
import type { ApiRequest, Connection } from './connection.ts';
import type { ContainerAct, LoginAsker } from './login-types.ts';

/** What an agent wants to do with a container of its project. */
export interface AskToAct {
  /** What people call the agent: `Claude Code`. */
  agent: string;
  act: Exclude<ContainerAct, 'other'>;
  /** The name of a container, or the image for a new one. */
  what: string;
  /** For `run` and `create`, as somebody would type it. */
  command?: string;
  /** Comes back with the question as `asker.session`. */
  session?: string;
}

export type AccessState = 'never' | 'asks' | 'always';

/** Something that a project may use, or not. A page can show it without knowing what it is. */
export interface AccessLine {
  id: string;
  section: 'agents' | 'programs' | 'projects' | 'logins' | 'files';
  /** `Change containers`, or the name of another project. */
  what: string;
  /** What this means, if the name does not say it. */
  covers: string | null;
  state: AccessState;
  /** Those that make sense here. */
  states: AccessState[];
  /** The last time, in milliseconds since 1970. */
  used: { time: number; by: LoginAsker } | null;
}

/** What the programs of a project may use, and what they have done with it. */
export interface ProjectAccess {
  project: { id: string; name: string };
  /** In the order in which people see them. */
  lines: AccessLine[];
  /** The names of its containers that run, without the one to work in. */
  running: string[];
  /** Its containers that still run with something that was taken back. */
  leftovers: { container: string; kind: 'volume' | 'network'; what: string; project: { id: string; name: string } | null }[];
  /** What its programs have tried in vain, the newest first. */
  refused: { request: string; reason: string; by: LoginAsker; time: number; count: number }[];
}

/** What projects may use. Only people can see and change it. */
export class Access {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** By the name of the project, or its ID. */
  get(project: string, options?: Abortable): Promise<ProjectAccess> {
    return this.#api.json('GET', `/access/${encodeURIComponent(project)}`, options);
  }

  /**
   * Changes one line. It counts for every new request. To allow more, the window of Cauldron asks the person first,
   * unless the connection may answer itself. So this can take long, and rejects if they say no.
   */
  change(project: string, change: { id: string; state: AccessState }): Promise<ProjectAccess> {
    return this.#api.json('POST', `/access/${encodeURIComponent(project)}`, { body: change });
  }

  /**
   * Resolves when a person has allowed this, now or for good, and rejects if not. The connection has to be one of
   * `inContainer`.
   */
  ask(wish: AskToAct, { signal }: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/access/ask', { body: wish, signal });
  }
}

/** The same connection with the limits of a program in this container. */
export const inContainer = (connection: Connection, container: string): Connection => ({
  request: ({ headers, ...request }: ApiRequest) => connection.request({ ...request, headers: { ...headers, 'x-cauldron-as': container } }),
});
