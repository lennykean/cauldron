// What Cauldron adds to Docker's API. docs/docker-api.md describes the requests.
//
// All times are in milliseconds since 1970, and all sizes in bytes. In the machine, times have a
// fraction: a request can pass through several containers within one millisecond.

// The machine

import type { ContainerSummary } from './types.ts';

/** Everything that runs, at one moment. One line of `GET /cauldron/v1/machine`. */
export interface Machine {
  time: number;
  /** How many CPUs programs can use. */
  cpus: number;
  /** `used` is what the kernel and all programs need together. */
  memory: { used: number; total: number };
  /** Null if nobody has measured it yet. */
  space?: MachineSpace | null;
  /** What the disk does, if others have to wait for it for longer than a moment: `deleting files`. */
  waitsFor?: string;
  /**
   * How many processes a browser has room for. Each container that runs counts like one more. Without a limit, this is
   * not there. With `isLost`, the browser gives this tab nothing more, and nothing new can start until somebody opens
   * Cauldron in another one.
   */
  programs?: {
    running: number;
    most: number;
    isLost?: boolean;
    /** How large the memories of all programs are together, used or not. That is what the browser counts. */
    reserved?: number;
    /** The most that `reserved` may become. Not there if the browser has no limit, as on a Mac. */
    limit?: number;
  };
  /** Who got no memory because there was no room, the oldest first. Without any, this is not there. */
  refusals?: MachineRefusal[];
  /** The downloads of images that go on, the oldest first. Without any, this is not there. */
  pulls?: MachinePull[];
  /** Those with programs that run. */
  containers: MachineContainer[];
  processes: MachineProcess[];
  connections: MachineConnection[];
  /** What has happened since the line before, the oldest first. The first line has none. */
  events: MachineEvent[];
  /**
   * How many events and ended connections are missing since the line before, because there were too
   * many for one line, or because the client was too slow.
   */
  missed: number;
}

/** An entry goes when its container starts again. */
export interface MachineRefusal {
  /** The ID of the container. */
  container: string;
  at: number;
  /** `start` if the container has not begun to run because of it. A `program` got an error, and can go on. */
  what: 'start' | 'program';
  /** Which program. Not there if nobody knows. For a new process, this is its parent. */
  pid?: number;
  program?: string;
  /** How much it wanted. Not there for a new process. */
  asked?: number;
}

/** An image on its way here. `done` and `total` are without the layers that are here already, and 0 as long as nobody knows them. */
export interface MachinePull {
  image: string;
  /** The ID of the container with the program that wants it. Null for people, and for the page. */
  by: string | null;
  done: number;
  total: number;
}

/** CPU cores and memory in bytes shared by all containers. */
export interface MachineLimits {
  cpus: number;
  memory: number;
  /** False when these numbers describe the initial machine without an enforced budget. */
  readonly configured?: boolean;
}

/** Cauldron's disk. */
export interface MachineSpace {
  /** True for a chosen size, false for host capacity. Older engines omit it. */
  configured?: boolean;
  /** The chosen size or the current capacity of the host. */
  size?: number;
  /** What files need. What was deleted does not count from then on. */
  used: number;
  /** How much programs can still write. It is less than what is left of `size` if the browser does not have that much. */
  free: number;
  /** How long the files are that the browser has for this. They have places for new files, so it can be more than `used`. */
  onDisk?: number;
  /** The largest size that makes sense now, not exactly. Null if nobody knows. */
  most?: number | null;
  /** The usual size, if more was in use when Cauldron got a size. Null once somebody has chosen one. */
  raisedFrom?: number | null;
  /** Whether the browser never deletes it on its own, for example when the PC's disk is full. */
  isKept?: boolean;
  /** The disk of the PC has no room, whatever the browser allows. */
  isDiskFull?: boolean;
  /**
   * The browser has deleted everything while the page is open. What containers have open can still be read until the page
   * closes, but not saved. `saved` names what is in new files since then: `volume-NAME` and `container-ID`.
   */
  deletion?: { at: number; saved: string[] | null } | null;
  /** In a private window it is `memory`, and all is gone when it closes. There, and if it is `unsure`, no store can be larger than 1 GB. */
  place?: 'disk' | 'memory' | 'unsure';
}

/** The same numbers as in `docker stats`. */
export interface MachineContainer {
  id: string;
  /** CPU time that all of its programs have used since it started, in milliseconds. Those that have ended count as well. */
  cpu: number;
  /** What several programs share counts once. */
  memory: number;
  /** Its part of `programs.reserved`. */
  reserved?: number;
  /** Why its programs do not go on, if that is not their own doing: `the browser is still tidying up`. */
  waitsFor?: string;
}

/** A container, its `pid` and `started` together never mean another process. */
export interface MachineProcess {
  /** The ID of the container. */
  container: string;
  /** As the container sees it. The first process is 1. */
  pid: number;
  /** 0 for a process that the engine has started. */
  parent: number;
  /** Short, as in `top`: `nginx`. */
  name: string;
  /** With its arguments, as in `ps`. Programs can change it: `nginx: worker process`. */
  command: string;
  user: string;
  state: 'running' | 'sleeping' | 'stopped' | 'zombie';
  threads: number;
  started: number;
  /** CPU time that it has used since it started, in milliseconds. */
  cpu: number;
  /** Memory that is really in use. */
  memory: number;
  /** Ports that it waits on. */
  listening: { protocol: 'tcp' | 'udp'; address: string; port: number }[];
}

export interface MachineConnection {
  /** Never used again for another one. */
  id: number;
  protocol: 'tcp' | 'udp' | 'unix';
  /** The end that opened it. */
  client: ConnectionEnd;
  server: ConnectionEnd;
  /** The port on the PC, if it came in through a published one, also from a preview. */
  published: number | null;
  /**
   * What carries it to the outside, or from there. Null if nothing does: it stays between
   * containers, comes from a preview, or went nowhere.
   */
  through: 'scry' | 'cauldron-bridge' | null;
  opened: number;
  /** A connection that has ended is in one more line, and then gone. */
  closed: number | null;
  /** Why there was no connection, such as `ECONNREFUSED`. The program has got the same error. */
  error: string | null;
  /** From the client to the server. */
  sent: number;
  /** From the server to the client. */
  received: number;
  /** When each direction last carried something. */
  sentAt: number | null;
  receivedAt: number | null;
}

export interface ConnectionEnd {
  /** Null if this end is outside of all containers. */
  container: string | null;
  /** Null if it is outside, or if no program has accepted the connection yet. */
  pid: number | null;
  /** The path, for a Unix socket. */
  address: string;
  /** 0 for a Unix socket. */
  port: number;
  /** For an end outside: the name that the container looked up. */
  name: string | null;
}

/** `pid` is the process that it happened to. For `fork`, that is the new one. */
export type MachineEvent = { time: number; container: string; pid: number } & (
  | { type: 'fork'; parent: number }
  | { type: 'exec'; name: string; command: string }
  /** `code` is what the program returned, or 128 plus the signal that ended it. */
  | { type: 'exit'; code: number }
);

// What is outside

/** How containers reach what is outside. One line of `GET /cauldron/v1/network`. */
export interface NetworkState {
  /** Whether the engine has a route to external image registries. */
  canPull?: boolean;
  /** Where the page with the engine is from. cauldron-bridge has to allow it. Null outside of a browser. */
  origin: string | null;
  /** The server of the page has started a cauldron-bridge. It is on from the start, and needs no token. */
  own: boolean;
  /** Null while nobody wants to use cauldron-bridge. */
  bridge: Bridge | null;
  /** The TCP ports that lead into containers now, by `hostPort`. */
  ports: OpenPort[];
  /** Requested forwards, including idle ones. Only unsaved if the machine could not undo a failed save. */
  requested?: (Pick<OpenPort, 'container' | 'port'> & { unsaved?: true })[];
  /** Current published port failures and up to 100 other refusals, oldest first. */
  refused: Refusal[];
}

/** A TCP port that leads into a container: at `localhost:hostPort` on this PC, and in previews. */
export interface OpenPort {
  /** The ID. */
  container: string;
  /** What the program listens on. */
  port: number;
  /** The number outside. Without a wish, it is another one if somebody else has the same. */
  hostPort: number;
  /**
   * - `settings`: the container publishes it, as with `docker run -p`.
   * - `request`: a client has opened it with `openPort`, and `closePort` closes it.
   * - `program`: somebody works in the container, and a program listens there.
   *
   * Those of the last two kinds are only here while a program listens.
   */
  openedBy: 'settings' | 'request' | 'program';
  /** `inUse` means that another program on this PC has the port, and `off` that cauldron-bridge is off. Previews work anyway. */
  onThisPc: 'open' | 'inUse' | 'off';
}

export interface Bridge {
  status: 'connecting' | 'on' | 'off';
  /** Why it is off. After `wrongToken` and `wrongVersion`, it does not try again. */
  problem: 'unreachable' | 'wrongToken' | 'wrongVersion' | 'tooManyClients' | 'broken' | 'closed' | null;
  /** The same for a person to read. */
  message: string;
  /** It is the one that the page's server has started. */
  own: boolean;
  /** Null for `own`, and at its usual address. Whoever is at another one gets everything that containers send. */
  url: string | null;
}

/** Something that a container could not do because of the network. */
export interface Refusal {
  time: number;
  /** The ID. */
  container: string;
  /** The name of the project that it belongs to. Only for `otherProject`. */
  project?: string | null;
  /** The name that the program looked up, or the address if there was no name. */
  host: string;
  /** Null if the program did not say. */
  port: number | null;
  /** Which published port did not open, for portInUse. */
  protocol?: 'tcp' | 'udp';
  /**
   * - `bridgeOff`: only cauldron-bridge can do this.
   * - `blocked`: the rules of the bridge forbid it.
   * - `siteRefuses`: the site does not let web pages read this.
   * - `noNetwork`: this PC itself does not reach anything.
   * - `portInUse`: a published port did not open on the PC.
   * - `otherProject`: the port belongs to a container that this one may not reach. Access can allow it.
   */
  reason: 'bridgeOff' | 'blocked' | 'siteRefuses' | 'noNetwork' | 'portInUse' | 'otherProject';
  /** The rule that forbids it, and the option of cauldron-bridge that allows it. Null if nothing can be there. */
  blocked: { address: string; what: string; option: string | null } | null;
  /** What happened, such as "This app tried to reach api.stripe.com." */
  message: string;
  /** What the user can do, such as "Turn on cauldron-bridge to allow it." */
  advice: string;
}

// Saving and rewinding

/** The state of the whole machine at one point in time. */
export interface Moment {
  id: string;
  /** The one that the machine went on from. Two moments with the same parent are two branches. */
  parent: string | null;
  /** Later moments always have a higher one, also after going back. */
  time: number;
  /** Why there is one: the machine saves on its own, somebody has asked for it, the machine went back right after it, or it is from a file. */
  cause: 'time' | 'request' | 'restore' | 'file';
  /** Moments with a name stay. The others are removed little by little as they get older. */
  name: string | null;
  /** What only this moment needs. */
  size: number;
  /** How long all programs stood still while it was saved, in milliseconds. */
  pause: number;
  /** How much CPU time all programs have used since the parent, in milliseconds. */
  cpu: number;
  /** What has happened since the parent, the oldest first. When a moment is removed, its events and its CPU time move to the ones that go on from it. */
  events: MomentEvent[];
}

/** An event of Docker, with only what people want to know. Health checks are left out. */
export interface MomentEvent {
  time: number;
  type: 'container' | 'image' | 'volume' | 'network';
  /** In Docker's words: `start`, `die`, `destroy`, `pull` or `exec_start: npm run migrate`. */
  action: string;
  /** Of the container, also for a program that somebody has started in it. */
  id: string;
  name: string;
  /** The Compose project that it belongs to. */
  project: string | null;
  /** Only for `die` and `exec_die`. */
  exitCode: number | null;
  /** Only for `exec_start` and `exec_die`: the same for both, so that they can be put together. */
  exec: string | null;
}

export interface MomentDetails extends Moment {
  /** What `GET /containers/json?all=1` answered at that time. */
  containers: ContainerSummary[];
  /** The names of everything else that there was. */
  images: string[];
  volumes: string[];
  networks: string[];
}

/** What going back has done. */
export interface Restored {
  /** The machine as it was right before. Going back to it undoes everything. Null if the request did not want it. */
  saved: Moment | null;
  /** How long all programs stood still, in milliseconds. */
  pause: number;
}

/** One line of `GET /cauldron/v1/state`. The first one has everything, later ones only what is new. */
export interface TimelineNews {
  /** The moment that the present goes on from. Null if there is none yet. */
  current: string | null;
  /** Moments that are new or have changed. */
  moments: Moment[];
  /** The IDs of moments that are gone. */
  removed: string[];
  /** What all moments need together, and how much they may. */
  size: number;
  limit: number;
  /** Whether the machine saves moments on its own. */
  automatic: boolean;
}

// Files

export type FileType = 'file' | 'directory' | 'symlink' | 'device' | 'pipe' | 'socket';

export interface EntryChange {
  kind: 'added' | 'changed' | 'deleted' | 'moved';
  path: string;
}

/** Folders in which something is new, gone, renamed or has other contents. Null means that it can be anywhere. */
export interface FileNews {
  paths: string[] | null;
}

/** Entries that changed, when requested with `files: true`, or folder paths from an engine that only reports folders. */
export interface FileEntryNews {
  paths?: string[] | null;
  entries?: EntryChange[] | null;
  /** Deleted paths kept by the kernel when a batch overflows `entries` to `null` (omitted if deletions also overflowed). */
  deleted?: string[];
}

export interface FileEntry {
  name: string;
  type: FileType;
  size: number;
  /** The permissions, for example 0o644. */
  mode: number;
  user: number;
  group: number;
  modified: number;
  /** Inode number, when known. Changes when a file is replaced by a new one. */
  ino?: number;
  /** Only for a symlink: where it leads, and what is there. Null if there is nothing. */
  target?: string;
  targetType?: FileType | null;
}

export interface FileDetails extends FileEntry {
  /** Only with `follow`: where the file really is, without any links. */
  path?: string;
}
