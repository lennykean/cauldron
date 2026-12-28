import type { ProjectContainerState, ProjectEvent, ProjectOperation, TextRange } from './project-types.ts';

/** Container and volume labels identify the environment by name. */
export interface Environment {
  name: string;
  /** Dev container ID, null before creation or after removal. With the volume intact, `open` can recreate it. */
  container: string | null;
  /** Dev container state, or the combined service state for `runsOnly`. Null without containers. */
  state: ProjectContainerState | null;
  /** Image reference, null without a dev container. */
  image: string | null;
  /** Project path in the container. May be provisional during setup. */
  folder: string;
  /** Null during transfer or when the project has no volume. */
  volume: string | null;
  /** Path of `folder` within the volume, usually `/`. */
  volumePath: string;
  /** Compose project and dev service names, when applicable. */
  project: string | null;
  service: string | null;
  /** Services only. With the project volume intact, `open` with `work: true` can add a dev container. */
  runsOnly?: boolean;
  /** The project volume is missing. Existing containers can run but cannot be rebuilt. */
  filesGone?: boolean;
  /** Null if the original source is unknown. */
  source: EnvironmentSource | null;
  /** Configuration path relative to the project folder, or null if absent. */
  configuration: string | null;
  /** Null uses the container's default user. */
  user: string | null;
  /** Extra variables for programs launched in the environment. */
  variables: Record<string, string>;
  /** The personal settings chosen at creation, retained when the container is rebuilt. */
  home?: EnvironmentHome;
  /** Declared ports only. */
  ports: EnvironmentPort[];
  /** Default attributes for ports not listed in `ports`, from `otherPortsAttributes` in `devcontainer.json`. */
  otherPortsAttributes?: EnvironmentPortAttributes | null;
  /**
   * Empty until setup succeeds and requirements are met. Each command gets a terminal.
   * Editor windows use `name` and `used` to claim these commands once per environment start.
   */
  start: {
    name: string | null;
    /** A string is shell code. An array supplies the executable and literal arguments. */
    command: string | string[];
    /** Project file or `devcontainer.metadata`. Older records omit this. */
    from?: string;
  }[];
  /** The dev container comes first unless `runsOnly` is set. */
  containers: EnvironmentContainer[];
  /** Files and variables requested by the project. */
  needs: EnvironmentNeed[];
  /** Feature scripts run as root during the image build. */
  features?: string[];
  /** Rebuilding with `noCache` can retry a failed feature install. */
  imageProblem?: { text: string; detail?: string };
  /** Extension IDs suggested by the project or image. The engine does not install them. */
  extensions?: string[];
  /** Shell environment for programs launched outside a shell. Defaults to `loginInteractiveShell`. */
  userEnvProbe?: 'none' | 'loginShell' | 'interactiveShell' | 'loginInteractiveShell';
  /** Configuration entries skipped during setup. */
  leftOut?: EnvironmentLeftOut[];
  /** Status summary, null when there is no update or problem to report. */
  text: string | null;
  /** Null if no repository was detected. */
  git: { /** URL of `origin` without the password. */ address: string | null; /** Null if no branch is checked out. */ branch: string | null } | null;
  created: number;
  /** When `runsOnly` last applied the configuration. Later edits require a rebuild. */
  applied?: number;
  /** Latest container start or stop time in milliseconds, null if unknown. */
  used: number | null;
  /** Previous environment name. */
  was?: string;
  /** Last startup duration in milliseconds. */
  took: number | null;
  /** Latest operation since engine startup, or null if none. */
  operation: ProjectOperation | null;
  /** Why the dev container is off. Null while an operation is in progress. */
  off: EnvironmentOff | null;
}

export interface EnvironmentOff {
  /** Null if nobody knows. */
  since: number | null;
  /** `stopped` by somebody, `ended` by itself, with the `engine`, for `memory`, or somebody has `removed` the container. */
  why: 'stopped' | 'engine' | 'ended' | 'memory' | 'removed';
  /** The name of the container in which somebody has typed a command that stopped it. */
  from?: string;
  /** Of its main program, if that has ended by itself. */
  exitCode?: number;
  /** What went wrong, in a sentence. */
  error?: string;
}

/** What Cauldron leaves out of a file of the project. The container is there without it. */
export interface EnvironmentLeftOut {
  /** The file, from the folder of the project. */
  from: string;
  /** For people: `features`, `workspaceFolder /app`. */
  parts: string[];
}

/** Something that people have to bring along for a project. */
export interface EnvironmentNeed {
  kind: 'variable' | 'file';
  /** `STRIPE_KEY`, or a path such as `~/.aws`. */
  name: string;
  /** What it is for, in the words of the project. It can be empty. */
  why: string;
  /** Everything works without it, too. */
  isOptional: boolean;
  /** Its value if nobody gives another one. */
  default: string | null;
  /** Whether the project may change the file. */
  write: boolean;
  /**
   * `given` means that the file `.env` of the project has it. `offered` means that the person has it, and nobody has
   * said yet that this project may have it, and `skipped` that it has to work without.
   */
  state: 'missing' | 'offered' | 'allowed' | 'skipped' | 'given' | 'default';
  /** What is in the person's folder with this name: `config, credentials and 3 more`. */
  contents?: string;
  /** The file of the project that says it, from its folder. */
  from?: string;
}

/** One of these. */
export type EnvironmentSource =
  | { /** The address of a repository. */ git: string; branch?: string; /** Only this folder of the repository is the project. */ path?: string }
  | {
      /** The name of a folder on the PC. The client sends what is in it. */
      folder: string;
      /** How long this archive is, in bytes, for the progress. */
      size?: number;
      /** What of the folder is not in it. At most 50 entries and 4 KB. */
      left?: { path: string; reason: string }[];
      /** By this, whoever has sent the files knows the same ones again. */
      mark?: string;
    }
  | { template: string }
  /** The folder of the project is empty, unless the image has files in its working directory. */
  | { image: string }
  /** The files are there already, in this volume. */
  | { volume: string };

/** The words are those of `portsAttributes` / `otherPortsAttributes` in `devcontainer.json`. */
export interface EnvironmentPortAttributes {
  label: string | null;
  protocol: 'http' | 'https' | null;
  onAutoForward: 'notify' | 'openBrowser' | 'openBrowserOnce' | 'openPreview' | 'silent' | 'ignore' | null;
}

/** The words are those of `portsAttributes` in `devcontainer.json`. */
export interface EnvironmentPort extends EnvironmentPortAttributes {
  port: number;
  /** Inclusive end of a port range (`"3000-9999"`), if this entry describes a range. */
  endPort?: number | null;
  /** The service it belongs to, if it is not the one to work in. */
  service: string | null;
}

/** A container of an environment, and what happens to it. */
export interface EnvironmentContainer {
  /** `shop-dev` for the one to work in, and otherwise the name of the service. */
  name: string;
  /** The service of the Compose project. Null if the container is none of them. */
  service: string | null;
  /** Whether this is the one to work in. */
  isEnvironment: boolean;
  /** The image that it runs, as the project names it. Null if a Dockerfile builds it. */
  image: string | null;
  /** The Dockerfile that builds it, from the folder of the project: `web/Dockerfile`. */
  dockerfile: string | null;
  /** A Dockerfile that Compose does not use, because it takes a finished image. */
  unusedDockerfile: string | null;
  /** For the one to work in: the languages that it has the tools for, such as `Python` and `Node.js`. */
  languages?: string[];
  /** Its ID, as soon as it is there. */
  container: string | null;
  /** `done` has done what it is for, and has ended. `stopped` means that somebody has stopped it. */
  state: 'waiting' | 'working' | 'running' | 'done' | 'failed' | 'stopped';
  /** `downloading python:3.13-slim`, `step 5 of 8: npm ci`, `waits for db`, `runs`. */
  text: string;
  /** How much is downloaded, in bytes. */
  current?: number;
  total?: number;
  /** While it is downloaded: its layers, with their bytes if somebody knows them. While it is built: the steps. `cached` was there already. */
  parts?: { state: 'waiting' | 'working' | 'done' | 'cached'; current?: number; total?: number }[];
  /** The last line that the program has written that works on it, such as `npm ci`. */
  line?: string;
  /** When this text has begun to be true. */
  since: number;
  /** How long it took until it was ready, in milliseconds. */
  took?: number;
  /** The services that have to be ready first. */
  waitsFor?: string[];
  /** Why it still runs with older settings: what the files say now could not start. */
  kept?: string;
  /** What people have to bring along first: `STRIPE_KEY`, `~/.aws`. */
  lacks?: string[];
  /** Others wait until it has done its work, such as preparing a database. So it is right if it ends. */
  isTask?: boolean;
  /** Not there if it starts with the project. The others are right to be off, and `open` with `containers` starts them. */
  starts?: 'onDemand' | 'byHand';
  /** What is wrong with it. It can run in spite of this, for example without its packages. */
  problem?: {
    text: string;
    /** The place in a file of the project that it is about. */
    range: TextRange | null;
    /** The end of what a program has written, line by line. */
    output: string[];
    /** A file that is not in the repository. As soon as it is there, this goes on by itself. Paths start in the project's folder. */
    missing: { /** `.env` */ file: string; /** `.env.example` */ example: string | null } | null;
  };
}

export interface EnvironmentTemplate {
  /** For `{ template }`. */
  id: string;
  title: string;
  text: string;
  /** What it will download. */
  images: string[];
}

/** Which of several possibilities to take. Without them, wci decides, and says what and why. */
export interface EnvironmentChoice {
  /** A file as in `Environment.configuration`. */
  configuration?: string;
  /** For a Compose file: the service to work in. */
  service?: string;
}

/** What could say what an environment needs, the best one first. */
export interface EnvironmentConfiguration {
  file: string;
  kind: 'cauldron' | 'devcontainer' | 'compose' | 'dockerfile' | 'language';
  /** The name that the file gives it. */
  name: string | null;
  /** For a Compose file: the services that one can work in, the best one first. */
  services: string[];
}

/** References only. The engine checks project access when resolving each one. */
export interface EnvironmentHome {
  variables: string[];
  bindings: { source: string; target: string; readOnly: boolean }[];
}

export interface CreateEnvironmentOptions extends EnvironmentChoice {
  /** Without one, it comes from the source, with a number if it is taken. */
  name?: string;
  from: EnvironmentSource;
  /** Applies to the work container. Empty lists select nothing. Omit for legacy behavior. */
  home?: EnvironmentHome;
  /** For a repository that not everybody can read. wci uses it once and does not keep it. */
  login?: { username: string; /** Or a token. */ password: string };
  /** Get the files and see what they need, but run nothing. `open` does the rest. */
  filesOnly?: boolean;
  /** Run what the Compose file or `.cauldron` describes, without a container to work in. */
  runsOnly?: boolean;
  ifMissing?: IfMissing;
}

/** Data that an earlier project has left when somebody removed it. */
export interface LeftData {
  /** The name of the earlier one. The new one needs it to have the data. */
  project: string;
  /** `volume` is what the Compose file calls it. */
  volumes: { name: string; volume: string }[];
  /** Where the files of the earlier one came from. Null if nobody knows. */
  from: EnvironmentSource | null;
  /** Both come from the same place, or have the same files. */
  isSame: boolean;
  /** A name for the new one if it begins empty. */
  free: string;
}

/** What the files of a project start, and what they need that is not there. */
export interface EnvironmentLook {
  /** What the files call the project, if they do. */
  name: string | null;
  /** The first file: `compose.yaml`. */
  file: string;
  /** Why nobody can read them, and where. Then there is nothing else. */
  mistake: string | null;
  range: TextRange | null;
  containers: LookContainer[];
  /** What the files name, and what is not there. */
  absent: LookAbsent[];
  /** What people have to bring along for these containers, as `.cauldron` says it. */
  needs: EnvironmentNeed[];
  /** `.cauldron` also describes a container to work in. */
  hasWork: boolean;
}

export interface LookContainer {
  name: string;
  /** Null if it is built. */
  image: string | null;
  /** The folder with its Dockerfile, or an address. */
  build: string | null;
  starts: 'always' | 'onDemand' | 'byHand';
  waitsFor: string[];
  /** `outside` is a number, or a range of which one is taken. Null means any port that is free. */
  ports: { inside: number; outside: string | null; hostIp: string | null; protocol: string }[];
  /** The names of the volumes in the file. */
  volumes: string[];
  /** What it gets of Cauldron's own files, such as `/var/run/docker.sock`. */
  outside: string[];
}

export interface LookAbsent {
  /** `variables` is a file with variables, such as `.env`, and `variable` is one of them. */
  kind: 'folder' | 'file' | 'variables' | 'variable';
  /** A path from the folder of the project, or the name of a variable. */
  name: string;
  /** The file that shows what has to be in it. */
  example: string | null;
  /** Whoever needs it cannot start without it. */
  isRequired: boolean;
  /** Those that need it. Without any, nobody can say who does. */
  containers: string[];
}

/**
 * What happens without something from `needs`. Without this, `ask`: somebody gets a question, and what needs it waits.
 * If nobody can be asked, that is the same as `refuse`: nothing starts, and the error has the names of everything.
 * `warn` starts everything, and a message has the names.
 */
export type IfMissing = 'ask' | 'warn' | 'refuse';

/**
 * One line of an operation on an environment. They are the same as for projects, and three more.
 *
 * `step` is for people. The steps come in this order, but only those that are needed, and
 * everything until the next one belongs to the last one.
 */
export type EnvironmentEvent =
  | ProjectEvent
  | ({ time: number } & EnvironmentStep)
  /** All containers of the environment, again after each change. */
  | { time: number; type: 'containers'; containers: EnvironmentContainer[] }
  /** It can be opened now. The commands of the project can still go on. */
  | { time: number; type: 'environment'; environment: Environment };

export interface ProjectChanges {
  /** Display paths (up to 200; ignored folders without a trailing slash). */
  paths: string[];
  /** True when more than 200 entries were found. */
  hasMore?: boolean;
  /** True when files changed in a folder copy without newer timestamps (e.g. `cp -p`, `tar`, `mv`, or copy). */
  otherChanged?: boolean;
  /** Unpushed commits (branches, worktree HEADs, and local tags in HEAD's reflog). */
  commits?: number;
  /** Stash entries in `refs/stash`. */
  stashes?: number;
  /** SHA-256 hex over the full sorted list of names (paths, commit hashes, stash hashes). */
  namesSum?: string;
  /** SHA-256 hex over the full sorted list of entries including sizes, times, and content hashes. */
  allSum?: string;
  /** Set when the engine could not determine what changed. */
  unknown?: string;
}

export interface SeenChanges {
  /** Either `allSum` (first click / first question) or `namesSum` (from the second question on). */
  sum: string;
  /** True from the second question on so a program writing to an already-listed file still ends. */
  namesOnly?: boolean;
}

export interface EnvironmentStep {
  type: 'step';
  step: 'files' | 'configuration' | 'image' | 'containers' | 'commands' | 'services';
  status: 'working' | 'done' | 'error';
  /** What happens: `Cloning github.com/acme/shop`. For `configuration`, what it is and why. */
  text: string;
  /** How far it is, if somebody knows. */
  current?: number;
  total?: number;
  /** Why it has failed, if a client can do something about it. `login`: there is no such repository, or it wants another login. Servers do not say which. */
  reason?: 'login' | 'branch' | 'network' | 'changed' | 'unknown';
  /** Fresh project changes when removal was refused because files changed or could not be checked. */
  changes?: ProjectChanges;
  /** Containers or Compose projects that could not be started again after a refused removal. */
  restartErrors?: string[];
}
