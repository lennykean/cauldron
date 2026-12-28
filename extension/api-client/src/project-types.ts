// Compose projects. docs/docker-api.md describes the requests.
//
// All times are in milliseconds since 1970, unless a comment says something else.

import type { BuildNews } from './build-types.ts';
import type { FilePlace } from './cauldron.ts';

// What a request says

/**
 * Where the files of a project are, and how to read them.
 *
 * Paths mean what they mean in the container or in the volume. They can be relative to `folder`.
 */
export type ProjectFiles = FilePlace & {
  /** Where the command runs. Without `files`, wci looks for `compose.yaml` here and in the folders above. */
  folder: string;
  /** `--file`. A later one changes what the ones before it say. */
  files?: string[];
  /** `--project-directory`. Relative paths in the files start here. Without it, that is the folder of the first file. */
  directory?: string;
  /** `--project-name` */
  name?: string;
  /** `--profile` */
  profiles?: string[];
  /** `--env-file`. Without it, wci reads `.env` next to the first file. */
  envFiles?: string[];
  /** The variables of the shell. They win over the ones in `.env`, and `COMPOSE_FILE` and others work too. */
  environment?: Record<string, string>;
  /** `--all-resources` */
  allResources?: boolean;
  /** `--compatibility` */
  compatibility?: boolean;
  /**
   * Text that counts instead of what is in a file, by path. This is for changes that an editor has
   * not saved yet, and for the file `-`, which is the standard input of the command.
   */
  contents?: Record<string, string>;
  /** Files of the person that the project does without, such as `~/.aws`. Containers start without these mounts. */
  without?: string[];
};

/** A name is enough for commands that only need what exists, such as `stop`, `logs` and `down`. */
export type ProjectReference = ProjectFiles | { name: string };

export interface ServiceOptions {
  /** Without it, all services. */
  services?: string[];
}

/** The answers to questions such as whether a volume with data may be removed. */
export interface QuestionOptions {
  /** Yes to everything, as `--yes` does. */
  yes?: boolean;
  /** Ask with an event of the type `question`, and wait for the answer. Without both, the answer is the default. */
  ask?: boolean;
}

export type PullPolicy = 'always' | 'missing' | 'never' | 'build';

export interface CreateProjectOptions extends ServiceOptions, QuestionOptions {
  build?: boolean;
  noBuild?: boolean;
  pull?: PullPolicy;
  /** Leave out what a pull says about the layers of an image. */
  quietPull?: boolean;
  forceRecreate?: boolean;
  noRecreate?: boolean;
  removeOrphans?: boolean;
  /** How many containers a service gets, by its name. */
  scale?: Record<string, number>;
}

export interface UpOptions extends CreateProjectOptions {
  /** End when everything has started. Without it, `up` goes on with the output of the containers until all of them have stopped. */
  detach?: boolean;
  noStart?: boolean;
  noDeps?: boolean;
  alwaysRecreateDeps?: boolean;
  renewAnonVolumes?: boolean;
  /** In seconds, before a container that has to stop is killed. */
  timeout?: number;
  /** End when all services are running, and healthy if they have a health check. */
  wait?: boolean;
  /** In seconds. */
  waitTimeout?: number;
  /** Only the output of these services. */
  attach?: string[];
  noAttach?: string[];
  attachDependencies?: boolean;
  abortOnContainerExit?: boolean;
  abortOnContainerFailure?: boolean;
  /** Implies `abortOnContainerExit`. */
  exitCodeFrom?: string;
  /** Adds `timestamp` to all output. */
  timestamps?: boolean;
  /** Also do what `watch` does. */
  watch?: boolean;
  /**
   * Start each new service as soon as its own image and its dependencies are there. Without this,
   * everything waits for all images, as in Docker Compose. Only with `detach`.
   */
  early?: boolean;
  /** For so many seconds after its start, an unhealthy container can still get ready. */
  patience?: number;
}

export interface DownOptions extends ServiceOptions {
  /** Also the named volumes of the project, with all their data. */
  volumes?: boolean;
  removeOrphans?: boolean;
  /** `local` only removes images that have no name of their own in the Compose file. */
  rmi?: 'local' | 'all';
  /** In seconds. */
  timeout?: number;
}

export interface RunOptions extends QuestionOptions {
  service: string;
  command?: string[];
  /** Also start it. Without it, the client attaches to the container and starts it, with Docker's API. */
  detach?: boolean;
  /** Remove the container when it has ended. */
  rm?: boolean;
  /** Whether it gets a terminal. False is `--no-tty`. */
  tty?: boolean;
  interactive?: boolean;
  /** `NAME=value`, or only `NAME` for the value in the shell. */
  env?: string[];
  envFromFile?: string[];
  entrypoint?: string;
  user?: string;
  workdir?: string;
  name?: string;
  label?: string[];
  /** As in `docker run`: `8080:80`. */
  publish?: string[];
  servicePorts?: boolean;
  useAliases?: boolean;
  /** As in `docker run`: `./data:/data`. */
  volume?: string[];
  capAdd?: string[];
  capDrop?: string[];
  build?: boolean;
  pull?: PullPolicy;
  quietPull?: boolean;
  noDeps?: boolean;
  noRecreate?: boolean;
  removeOrphans?: boolean;
}

export interface ProjectExecOptions {
  service: string;
  command: string[];
  /** Which one, if the service has several containers. */
  index?: number;
  detach?: boolean;
  tty?: boolean;
  /** `NAME=value`, or only `NAME` for the value in the shell. */
  env?: string[];
  user?: string;
  workdir?: string;
  privileged?: boolean;
}

export interface ProjectLogOptions extends ServiceOptions {
  follow?: boolean;
  /** How many lines of each container to start with. */
  tail?: number;
  /** A date such as `2026-01-02T13:23:37Z`, or how long ago: `42m`. */
  since?: string;
  until?: string;
  /** Which one, if the service has several containers. */
  index?: number;
  timestamps?: boolean;
}

export interface ProjectConfigOptions extends ServiceOptions {
  format?: 'yaml' | 'json';
  /** Print only this about the project, one per line. */
  only?: 'services' | 'volumes' | 'networks' | 'models' | 'images' | 'profiles' | 'environment' | 'variables';
  /** The hash of the settings of these services, or of all of them for `*`. */
  hash?: string;
  noInterpolate?: boolean;
  noNormalize?: boolean;
  noConsistency?: boolean;
  noPathResolution?: boolean;
  noEnvResolution?: boolean;
  resolveImageDigests?: boolean;
  lockImageDigests?: boolean;
}

// What wci answers

/** What is wrong with the files of a project, and what is in them. */
export interface ProjectCheck {
  /** Null if the files do not get far enough to have one. */
  name: string | null;
  /** The first ones are the most important. There can be services although there are problems. */
  problems: ProjectProblem[];
  /** In the order of the files. */
  services: ServiceOutline[];
  /** Everything that was read, also `.env` and included files. Check again when one of them changes. */
  files: string[];
}

/** Lines and columns start at 1. Columns count UTF-16 units, as JavaScript does. */
export interface TextRange {
  /** The path, as the container or the volume sees it. */
  file: string;
  line: number;
  column: number;
  /** The first place that no longer belongs to it. */
  endLine: number;
  endColumn: number;
}

export interface ProjectProblem {
  /** With an error, nothing can start. */
  severity: 'error' | 'warning';
  /** In the words of Docker Compose, if it checks this too. */
  message: string;
  /** For example `services.web.ports[0]`. Null if it is about a whole file. */
  field: string | null;
  /** Null if it is not about something in a file. */
  range: TextRange | null;
}

/** What a file says about a service. */
export interface ServiceOutline {
  name: string;
  /** Its name in the first file that has it. */
  range: TextRange;
  /** Null if it is built. */
  image: string | null;
  profiles: string[];
  /** Whether `up` starts it with the profiles of this request. */
  enabled: boolean;
  /** How many containers it gets. */
  scale: number;
  dependsOn: { service: string; condition: DependencyCondition; required: boolean }[];
  /** `published` is null if any free port will do. It can be a range: `8000-8010`. */
  ports: { address: string; published: string | null; target: number; protocol: string }[];
}

export type DependencyCondition = 'service_started' | 'service_healthy' | 'service_completed_successfully';

/** The project after all files, variables and defaults, as text. */
export interface ProjectConfig {
  text: string;
  /** For example about variables that have no value. */
  warnings: string[];
}

export interface ProjectSummary {
  name: string;
  /** As in `docker compose ls`: `running(2), exited(1)`. Empty without containers. */
  status: string;
  /** What reads its files again, for example for another `up`. Null if its containers do not say it. */
  files: ProjectFiles | null;
  containers: ProjectContainer[];
  /** What is happening to it right now. */
  operations: ProjectOperation[];
}

export type ProjectContainerState = 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';

export interface ProjectContainer {
  id: string;
  /** `counter-web-1` */
  name: string;
  /** Without the project in front, as in front of its output: `web-1`. */
  shortName: string;
  service: string;
  /** The number in its name. Null for a container that `run` has made. */
  number: number | null;
  image: string;
  command: string;
  created: number;
  state: ProjectContainerState;
  /** For people: `Up 2 minutes (healthy)`. */
  status: string;
  /** Null without a health check. */
  health: 'starting' | 'healthy' | 'unhealthy' | null;
  /** 0 as long as it runs. */
  exitCode: number;
  /** `published` is null if the port is not open outside of the network. */
  ports: { address: string; published: number | null; target: number; protocol: string }[];
  networks: string[];
  /** The names of volumes, and paths. */
  mounts: string[];
  labels: Record<string, string>;
}

export interface ProjectImage {
  /** The container that uses it. */
  container: string;
  id: string;
  repository: string;
  tag: string;
  platform: string;
  size: number;
  created: number | null;
  /** When it got its name here, by a download or a build. */
  lastTagTime: number | null;
}

/** The processes of one container, as `ps` in Docker prints them. */
export interface ProjectProcesses {
  container: string;
  name: string;
  service: string;
  /** What each column means: `UID`, `PID`, ... */
  titles: string[];
  processes: string[][];
}

/** One line of `events`. */
export interface ProjectContainerEvent {
  time: number;
  /** `create`, `start`, `die`, ... as Docker calls them. */
  action: string;
  container: string;
  service: string;
  /** `image`, `name`, and all labels. */
  attributes: Record<string, string>;
}

// Operations

/** A command that changes a project. It goes on when the client that started it leaves. */
export interface ProjectOperation {
  id: string;
  /** `up`, `down`, `pull`, ... */
  command: string;
  project: string;
  started: number;
  /** Null as long as it goes on. */
  ended: number | null;
  /** As in the event `end`. Null as long as it goes on. */
  code: number | null;
  error: string | null;
}

/** One line of an operation. The first is always `operation`, and the last `end`. */
export type ProjectEvent = { time: number } & (
  | { type: 'operation'; id: string; command: string; project: string }
  | ProgressEvent
  | BuildEvent
  /** What Docker Compose writes as a log line, for example that a variable has no value. */
  | { type: 'message'; level: 'info' | 'warning' | 'error'; text: string }
  | QuestionEvent
  /** Somebody has answered a question, so nobody else has to. */
  | { type: 'answer'; question: number; yes: boolean }
  /** From here on comes the output of these containers. The names are the ones in `log`. */
  | { type: 'attach'; names: string[] }
  | LogEvent
  | ContainerEvent
  /** `run` has made this container, and it waits for the client to start it. */
  | { type: 'ready'; container: string; name: string }
  /** `code` is what the command returns. `error` says why, if the containers do not. */
  | { type: 'end'; code: number; error?: string }
);

/** Something has a new state. Events with the same `id` are about the same thing, so they share a line. */
export interface ProgressEvent {
  type: 'progress';
  /** As Docker Compose shows it: `Container counter-web-1`, or the ID of a layer. */
  id: string;
  /** For a layer: the `id` of its image. */
  parent?: string;
  kind: 'container' | 'network' | 'volume' | 'image' | 'layer' | 'project';
  /** Without the kind in front: `counter-web-1`. */
  name: string;
  /** For containers and images. */
  service?: string;
  status: 'working' | 'done' | 'warning' | 'error';
  /** `Creating`, `Created`, `Waiting`, `Healthy`, ... */
  text: string;
  details?: string;
  /** In bytes. */
  current?: number;
  total?: number;
  percent?: number;
  /** Nothing is wrong with this one. It has not started because something else has failed. */
  isGivenUp?: boolean;
  /** The container goes on as before, because the one that the files ask for now could not start. */
  isKept?: boolean;
}

/**
 * An image is being built. A command can build several at the same time. The names of the steps start
 * with the service then, as in `[web 2/4] RUN make`. Every `digest` is the one of the same step in the
 * whole operation.
 */
export interface BuildEvent extends BuildNews {
  type: 'build';
  service: string;
  /** What the build does after this news, for a display with one line for each image. */
  now?: StepAtWork;
}

/** The step of a build that is at work. Of several, the one that something was heard of last. */
export interface StepAtWork {
  /** `[2/4] RUN make` */
  name: string;
  /** In milliseconds since 1970. */
  started: number;
  /** The last line that its program has printed. */
  output?: string;
}

/** Nothing goes on before the answer. Send it with `answer`. */
export interface QuestionEvent {
  type: 'question';
  question: number;
  text: string;
  default: boolean;
}

/**
 * A line of output, without the end of the line. What `watch` does comes with the name `#watch`, and
 * an empty `container` and `service`.
 */
export interface LogEvent {
  type: 'log';
  container: string;
  /** What Docker Compose writes in front of it: `web-1`. */
  name: string;
  service: string;
  stream: 'stdout' | 'stderr';
  text: string;
  /** To the nanosecond, if the request asks for it: `2026-01-02T13:23:37.123456789Z`. */
  timestamp?: string;
}

/** A container whose output is shown has started or stopped. */
export interface ContainerEvent {
  type: 'container';
  container: string;
  name: string;
  service: string;
  state: 'created' | 'started' | 'restarted' | 'stopped' | 'recreated' | 'exited';
  /** What its program returned, for `exited`. */
  code?: number;
  /** For `exited`: the restart policy starts it again. */
  restarting?: boolean;
}
