// Where a window is: in a container, or on Cauldron itself. The page finds out, and the container tools ask it.

import { CauldronClient, DockerClient, isUnsupported, type Environment } from '@cauldron/api-client';
import { askLoginShell, joinPaths, type Probe } from './login.ts';
import { filesOf, whenItRuns, type Tell } from './project.ts';
import { READY } from './ready/programs.ts';
import { textOf } from './src/programs.ts';

/** Dev environment labels from docs/docker-api.md#environments. */
export const ENVIRONMENT = 'cauldron.environment';
export const FOLDER = 'cauldron.environment.folder';

/** Cauldron's own tools, in all containers that have them. */
const TOOLS = '/opt/cauldron/bin';
/** What people type to start an agent. These find the real program and tell it where the editor is. */
export const STARTERS = '/opt/cauldron/starters';
/** What a program starts to show somebody a page, for `BROWSER`. */
export const OPENER = `${TOOLS}/xdg-open`;

export interface Clients {
  docker: DockerClient;
  cauldron: CauldronClient;
  /** Ends when their engine is gone. There is another one after that, with other clients. */
  gone?: AbortSignal;
  /** Present while this engine is suspending or waiting for Resume. Aborted if the same engine continues. */
  readonly suspension?: AbortSignal;
}

/** What somebody wants to open: a project by its name, or any container by its ID or name. */
export interface Wanted {
  environment?: string;
  container?: string;
  /** The address of a file or folder, for the window of Cauldron itself: see `goToFiles` in src/folders.ts. */
  files?: string;
}

export interface Place {
  /** The one that everything shows to people. */
  name: string;
  /** Whether it is a project, with a container to work in. All other containers can be opened in the same way. */
  isEnvironment: boolean;
  folder: string;
  /** What `~` stands for in the names of files. Nobody waits for the container to know it, so it is a guess. */
  home: string;
  /** The name of the container, for its terminals. */
  containerName: string;
  /** The ID. A project is open before it has a container. */
  container?: string;
  /** Until then, its files are here: `path` of this volume is `folder`. */
  volume?: { name: string; path: string };
  /** The container does not run, and nothing is about to start it. Then nobody can work here. */
  isOff: boolean;
}

/** What programs have in the container. */
export interface Surroundings {
  /** The ID. */
  container: string;
  user: string;
  /** Only if it is not the one that the container has for all its programs. */
  runAs?: string;
  home: string;
  /** For terminals. */
  shell: string;
  env: Record<string, string>;
  /** Where the project is now. Its files can move it when its container is made. */
  folder?: string;
  /** How to ask the person's shell for more, see `withLogin`. Only in a project, and not if its files say no. */
  login?: { probe: Exclude<Probe, 'none'>; /** They win over those of the shell. */ variables: Record<string, string> };
  /** Why `env` is without what the shell would add, if somebody can do something about it. */
  noLogin?: string;
}

/** The address of a page says it like this: `?project=shop` or `?container=web`. */
export function wantedIn(search: string): Wanted | undefined {
  const parameters = new URLSearchParams(search);
  const environment = parameters.get('project') || parameters.get('environment') || undefined;
  const container = parameters.get('container') || undefined;
  return environment ? { environment } : container ? { container } : undefined;
}

/** `?files=volume:/notes`. Whoever makes such a link only chooses what is shown, and only to the person who follows it. */
export const FILES = 'files';

export const addressOf = ({ name, isEnvironment }: Pick<Place, 'name' | 'isEnvironment'>): string =>
  `?${new URLSearchParams({ [isEnvironment ? 'project' : 'container']: name })}`;

/** Waits until its files are there, see `filesOf`. Fails if there is no such place. */
export async function findPlace({ docker, cauldron, gone }: Clients, { environment, container }: Wanted, { tell }: { tell?: Tell } = {}): Promise<Place> {
  if (environment) {
    try {
      const project = await filesOf(cauldron, environment, { signal: gone, tell });
      return {
        name: project.name,
        isEnvironment: true,
        folder: project.folder,
        home: homeOf(project.user, project.variables.HOME),
        containerName: project.containers.find(({ isEnvironment }) => isEnvironment)?.name ?? `${project.name}-dev`,
        container: project.container ?? undefined,
        volume: project.volume ? { name: project.volume, path: project.volumePath || '/' } : undefined,
        isOff: !!project.off,
      };
    } catch (error) {
      if (!isUnsupported(error)) throw error;
    }
    // A real Docker only has the container.
    const [found] = await docker.containers.list({ all: true, filters: { label: [`${ENVIRONMENT}=${environment}`] } });
    if (!found) throw new Error(`There is no environment with the name ${environment}`);
    container = found.Id;
  }
  const { Id, Name, Config, State } = await docker.containers.inspect(container!);
  const name = Config.Labels?.[ENVIRONMENT];
  const user = Config.User?.split(':')[0];
  return {
    name: name ?? Name.replace(/^\//, ''),
    isEnvironment: !!name,
    folder: Config.Labels?.[FOLDER] || Config.WorkingDir || '/',
    home: homeOf(user, Config.Env?.find((entry) => entry.startsWith('HOME='))?.slice(5)),
    containerName: Name.replace(/^\//, ''),
    container: Id,
    isOff: !State.Running,
  };
}

const homeOf = (user: string | null | undefined, home?: string): string => home || (!user || user === 'root' || user === '0' ? '/root' : `/home/${user}`);

/** Looks what programs have in the container. That of a project can still be on its way, and `onProblem` says why that takes longer. Fails if it is off. */
export async function enterPlace(clients: Clients, { name, isEnvironment, container }: Place, onProblem: (reason: string) => void = () => {}): Promise<Surroundings> {
  if (isEnvironment) {
    try {
      const project = await whenItRuns(clients.cauldron, name, onProblem, clients.gone);
      const around = await lookAround(clients, project.container!, project);
      const { userEnvProbe: probe = 'loginInteractiveShell', variables, folder } = project;
      return { ...around, env: { ...around.env, PATH: `${around.env.PATH}:${READY}` }, folder, login: probe === 'none' ? undefined : { probe, variables } };
    } catch (error) {
      if (!isUnsupported(error)) throw error;
    }
  }
  const { State } = await clients.docker.containers.inspect(container!);
  if (!State.Running) throw new Error(`${name} does not run. Start it first.`);
  return lookAround(clients, container!);
}

/**
 * Adds what the login shell sets, for all programs that no shell starts. This takes as long as the person's own files, so
 * a terminal that opens now does not wait for it. In a container without a project, nothing starts that nobody has asked for.
 */
export async function withLogin({ docker, cauldron }: Clients, around: Surroundings): Promise<Surroundings> {
  const { container, runAs, shell, env, folder } = around;
  if (!around.login) return around;
  const { probe, variables } = around.login;
  const path = env.PATH!.split(':').filter((folder) => ![STARTERS, TOOLS, READY].includes(folder)).join(':');
  let [login, noLogin]: [Record<string, string>, string | undefined] = [{}, undefined];
  try {
    login = await askLoginShell(docker, cauldron, { container, user: runAs, folder, shell, probe, env: { ...env, PATH: path } });
  } catch (error) {
    // An image does not need to have a shell.
    if (!(error instanceof Error && 'code' in error)) noLogin = error instanceof Error ? error.message : String(error);
  }
  // What the project's files say is meant for this project, so it wins over the person's shell.
  const PATH = [STARTERS, joinPaths(login.PATH ?? '', path), TOOLS, READY].join(':');
  return { ...around, env: { ...env, ...login, ...variables, HOME: env.HOME!, PATH }, login: undefined, noLogin };
}

/** All of it is in files, so this starts nothing in the container. */
async function lookAround({ docker, cauldron }: Clients, container: string, { user: runAs, variables }: Pick<Environment, 'user' | 'variables'> = { user: null, variables: {} }): Promise<Surroundings> {
  const read = async (path: string) => {
    try {
      return new TextDecoder().decode(await cauldron.files.read({ container }, path));
    } catch (error) {
      // An image does not need to have them.
      return isUnsupported(error) ? ((await textOf(docker, cauldron, { container, command: ['cat', path] })) ?? '') : '';
    }
  };
  const [{ Config }, users, shells] = await Promise.all([docker.containers.inspect(container), read('/etc/passwd'), read('/etc/shells')]);
  const [id = '0'] = (runAs ?? (Config.User || '0')).split(':');
  // `node:x:1000:1000::/home/node:/bin/bash`
  const [name = id === '0' ? 'root' : id, , , , , itsHome, itsShell] = users.split('\n').map((line) => line.split(':')).find(([name, , number]) => name === id || number === id) ?? [];
  const own = Object.fromEntries((Config.Env ?? []).map((entry) => [entry.split('=', 1)[0]!, entry.slice(entry.indexOf('=') + 1)]));
  const env = { ...own, ...variables };
  const home = env.HOME || itsHome || (name === 'root' ? '/root' : '/');
  const path = env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  return {
    container,
    user: name,
    runAs: runAs ?? undefined,
    home,
    shell: shellOf(itsShell, shells),
    // The container's own programs come first.
    env: { ...(!env.LC_ALL && { LANG: 'C.UTF-8' }), ...env, HOME: home, PATH: [STARTERS, ...path.split(':').filter((folder) => folder !== TOOLS), TOOLS].join(':') },
  };
}

/** Many images give their users `sh`, although they have something better. Keep in sync with `shell_of` in `core/crates/environments/src/login.rs`. */
function shellOf(chosen: string | undefined, installed: string): string {
  if (chosen && !/\/(sh|ash|dash|false|nologin)$/.test(chosen)) return chosen;
  return installed.split('\n').includes('/bin/bash') ? '/bin/bash' : '/bin/sh';
}
