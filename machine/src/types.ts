// The seam between the engine (core/) and the machine that runs containers.
//
// The engine has these as Rust traits: `Runtime` and `ImageStore` in
// core/crates/wci-core/src/host. This is their JavaScript side, and the comments
// there are the rules. Everything here can pass through a MessagePort, streams
// included: core/web/remote.ts does that.
//
// A method with a question mark can be missing. The engine then refuses the
// commands that need it, and says so. Nothing else changes. The name of the
// command is in its comment.

/** Bytes, as they come. Whoever gets one has to read it to the end, or cancel it. */
export type Bytes = ReadableStream<Uint8Array>;

export interface TerminalSize {
  width: number;
  height: number;
}

/** A program to start. The first argument is looked up in PATH if it has no slash. */
export interface Program {
  args: string[];
  env: string[];
  workingDir: string;
  /** `user`, `user:group` or numbers. Empty means root. */
  user: string;
  /** Groups that the user is in besides those in the image, as names or numbers. */
  groups?: string[];
  terminal: TerminalSize | null;
  input: boolean;
  /**
   * Git servers such as `github.com` where Cauldron signs in for this program, with the port if it is an
   * unusual one. Its requests to them leave the container without encryption, see git-requests.ts.
   */
  gitHosts?: string[];
}

export type Mount =
  | {
      type: 'volume';
      name: string;
      target: string;
      readOnly: boolean;
      /** Mount only this folder or file of the volume. */
      subpath: string | null;
      copy: boolean;
      /**
       * `subpath` is one file, and it does not have to exist. The mount stands for this name in its
       * folder: whoever creates or replaces the file, inside or outside, does it for all.
       */
      file?: boolean;
      /** Everything that belongs to root belongs to whoever looks, as with Docker Desktop. */
      fakeOwner?: boolean;
    }
  /** The files of an image, or a folder or file of it. All containers share them, and nobody can change them. */
  | { type: 'image'; /** Its ID. */ image: string; target: string; subpath: string | null }
  | {
      type: 'tmpfs';
      target: string;
      readOnly: boolean;
      size: number | null;
      mode: number | null;
      uid: number | null;
      gid: number | null;
    }
  /**
   * A socket where the engine answers, as Docker does at /var/run/docker.sock. See `nextClient`. With `open`, every user of
   * the container can use it, and not only root and its group.
   */
  | { type: 'api'; target: string; open?: boolean }
  /** The same for the agent of SSH, at SSH_AUTH_SOCK. */
  | { type: 'sshAgent'; target: string };

/** Files are none of its business: the network makes it, and the engine is at its other end. */
export const isSocket = ({ type }: Mount): boolean => type === 'api' || type === 'sshAgent';

export interface NetworkConnection {
  network: string;
  /** Containers are also found as `db.app_default`, with this after their own name. By default, it is `network`. */
  networkName?: string;
  address: string;
  prefixLength: number;
  gateway: string | null;
  mac: string;
  names: string[];
  /** What only this container calls others, each with one of their names in this network: `['db', 'shop-db-1']`. */
  links?: [name: string, other: string][];
}

export interface PublishedPort {
  protocol: 'tcp' | 'udp';
  containerPort: number;
  hostAddress: string;
  hostPort: number;
  /**
   * Somebody has chosen just this number. If the PC does not give it, the container runs anyway, and the port is only
   * in previews. Otherwise `start` fails with `portInUse`, and the engine tries another one.
   */
  fixed?: boolean;
}

/** What is null or left out has no limit. */
export interface Limits {
  memory?: number | null;
  memoryReservation?: number | null;
  memorySwap?: number | null;
  nanoCpus?: number | null;
  cpuShares?: number | null;
  /** Processes and threads together. */
  threads?: number | null;
  /** The numbers of the processors that it can use. None of them means all. */
  processors?: number[];
}

/** One of the limits of `setrlimit`, with the names of `docker run --ulimit`. -1 means that there is none. */
export interface Ulimit {
  name: string;
  soft: number;
  hard: number;
}

export interface ContainerSpec {
  id: string;
  /** The ID of the image, as the image store reported it. */
  image: string;
  program: Program;
  hostname: string;
  domainname: string;
  files: { path: string; text: string }[];
  mounts: Mount[];
  networks: NetworkConnection[];
  /**
   * `docker run --network container:NAME`. The ID of another container that runs. Both have the same
   * addresses, the same `localhost` and the same ports. `networks` and `ports` are empty then.
   */
  networkOf?: string;
  ports: PublishedPort[];
  /**
   * Somebody works in this container. Whatever its programs listen on is open in previews and on this PC, for as long
   * as they listen, at the same number if nobody else has that.
   */
  openPorts?: boolean;
  /**
   * Where nobody listens, `localhost` in it has what other containers publish, as in a terminal on a PC with Docker.
   * Without a wish, that is so if `openPorts` is.
   */
  seesPorts?: boolean;
  /**
   * Before a program in it reaches a port that another container publishes, the machine asks the engine, like a client
   * from this container: `POST /cauldron/v1/access/port`. The engine sets it for containers of projects.
   */
  asksForPorts?: boolean;
  /** The ID of its project. The views of extensions in the window of a project have it in their address, as a hash. */
  project?: string;
  limits: Limits;
  shmSize: number;
  /** What to write to files in `/proc/sys`. `net.core.somaxconn` is `net/core/somaxconn`. */
  sysctls?: Record<string, string>;
  /**
   * Signals also reach the main program if it has no handler, and nobody has to clean up after its
   * orphans. Docker starts a small program as process 1 for that, but the kernel can do it.
   */
  init: boolean;
  /** Programs cannot change the container's files, only what is mounted there. */
  readOnly?: boolean;
  /** For every program that starts in the container, instead of the usual ones. */
  ulimits?: Ulimit[];
  /** One bit for each of Linux's capabilities. Without it, those that Docker gives every container. */
  capabilities?: number;
  /** Nobody gets more rights by starting a program that belongs to another user. */
  noNewPrivileges?: boolean;
  /** The next process after the main program gets the number after this one, or 2 without it. */
  lastPid?: number;
}

export interface Exit {
  /** What the program returned, or 128 plus the signal that ended it. */
  code: number;
  outOfMemory: boolean;
  /** True only when killed by the container's own memory limit, not the whole tab running out of memory. */
  memoryLimit?: boolean;
}

/**
 * An error of the runtime. `kind` decides which status Docker's API returns.
 *
 * - `programNotFound`, `cannotRun`: for `start` and `exec`.
 * - `portInUse`: for `start`, if the PC does not give `port`, one of the published ones, and the user has not chosen
 *   just this one.
 * - `notFound`, `notDirectory`, `readOnly`, `taken`: for the methods about files. `taken` means something is already
 *   where a file should go, and it was not to be replaced.
 * - `damaged`: the files of a volume or a container do not make sense any more. See `rescueVolume`.
 */
export class RuntimeError extends Error {
  readonly kind: 'programNotFound' | 'cannotRun' | 'portInUse' | 'notFound' | 'notDirectory' | 'readOnly' | 'taken' | 'damaged' | 'failed';
  readonly port?: number;

  constructor(kind: RuntimeError['kind'], message: string) {
    super(message);
    this.name = 'RuntimeError';
    this.kind = kind;
  }
}

/** What can have happened to a file. See `Rescued`. */
export type Loss = 'incomplete' | 'missing' | 'uncertain';

/** What could still be read of a volume or a container that was damaged. */
export interface Rescued {
  /** When something was changed for the last time, in milliseconds since 1970. */
  until: number;
  /** The newest change that was found anywhere. If it is much later than `until`, what came in between is lost. */
  newest: number;
  /** Whether all files are as they were at that moment. If not, the other numbers say what is wrong. */
  isComplete: boolean;
  files: number;
  /** How many of them have lost their names, and are in `lost+found` now. */
  nameless: number;
  /** How many of them have lost some of their data. There are zeros in its place. */
  incomplete: number;
  /** Files of which only the name was left. They are gone. */
  missing: number;
  /**
   * How many files can have lost a change: a damaged one was about them, or a part of them has no data and
   * they were changed when something is missing.
   */
  uncertain: number;
  /** Which files these are, up to 200 of each kind. Those without a name can be seen in `lost+found`. */
  names: { loss: Loss; path: string }[];
  /**
   * When something is missing, in milliseconds since 1970: after `from`, or 0 if nobody knows, and before
   * `to`. At most `files` new files were made then that have left no trace. The oldest one comes first.
   */
  gaps: { from: number; to: number; files: number }[];
}

/** A piece of what a program has written. */
export interface Output {
  stream: 'stdout' | 'stderr';
  data: Uint8Array;
  /**
   * How many bytes came before it, in both streams together. If this is less than before, the
   * machine went back to an earlier moment, and the output goes on from there.
   */
  at: number;
}

export interface ProcessHandle {
  readonly pid: number;
  /** The machine's own number for it, which it never uses again. For `program`. */
  readonly run?: number;
  /** The next piece of output, or null when nobody can write any more. The program waits while nobody asks. */
  output(): Promise<Output | null>;
  /** Resolves when there is room for more. */
  input(data: Uint8Array): Promise<void>;
  endInput(): Promise<void>;
  signal(signal: number): Promise<void>;
  resize(size: TerminalSize): Promise<void>;
  exit(): Promise<Exit>;
  /** After exit, stop waiting for output from children that inherited the pipes. */
  release?(): void;
}

/** Guest resources shared by all containers. */
export interface MachineLimits {
  /** CPU time in whole cores. The processor numbers in cpusets stay the same. */
  cpus: number;
  /** Bytes, in whole MiB. */
  memory: number;
}

/** What the machine is, for `docker info` and for choosing images. */
export interface MachineInfo extends MachineLimits {
  /** Whose programs it can run, such as `linux/arm64`. The best one comes first. */
  platforms: string[];
  /** As `uname -r` prints it. */
  kernelVersion: string;
}

/** What a container uses. The first three are totals since it started. */
export interface Usage {
  /** CPU time of all its programs together, in nanoseconds. */
  cpuTime: number;
  disk: { read: number; written: number };
  networks: { network: string; received: Traffic; sent: Traffic }[];
  /** In bytes, at this moment. */
  memory: number;
  /** Programs and their threads, at this moment. */
  threads: number;
}

export interface Traffic {
  bytes: number;
  packets: number;
}

/** One side of a connection. */
export interface ConnectionEnd {
  /** The ID of the container, or null for the outside. */
  container: string | null;
  /** The process, as its container sees it. Null if it is outside, or if no program has accepted the connection yet. */
  pid: number | null;
  /** For a Unix socket, its path. */
  address: string;
  /** 0 for a Unix socket. */
  port: number;
  /** For a side that is outside: the name that the container looked up. */
  name: string | null;
}

/**
 * What carries something to the outside, or from there. Null if nothing does: it stays between
 * containers, comes from a preview, or went nowhere.
 */
export type Carrier = 'scry' | 'cauldron-bridge' | null;

/**
 * A connection to or from a program in a container, for the live view of the network. All times are
 * in milliseconds since 1970. Unix sockets are only there if they have a name.
 */
export interface ConnectionInfo {
  /** Never used again for another one. */
  id: number;
  protocol: 'tcp' | 'udp' | 'unix';
  /** The side that opened it. For UDP, the one that has sent the first packet. */
  client: ConnectionEnd;
  server: ConnectionEnd;
  /** The port on the PC, if it came in through a published one, also from a preview. */
  published: number | null;
  through: Carrier;
  opened: number;
  /** Null while it is open. UDP is over after 30 seconds without a packet. */
  closed: number | null;
  /** Why there was no connection, such as `ECONNREFUSED`. The program has got the same error. */
  error: string | null;
  /** Bytes from the client to the server. */
  sent: number;
  /** Bytes from the server to the client. */
  received: number;
  /** When each direction last carried something. */
  sentAt: number | null;
  receivedAt: number | null;
}

/** A program in a container, for `docker top` and the live view. */
export interface ProcessInfo {
  pid: number;
  parent: number;
  /** What Linux calls `comm`: the first 15 letters of the program's name. */
  name: string;
  uid: number;
  /** One letter, as in `ps`: `R` runs, `S` waits, `T` is stopped, `Z` has ended. */
  state: string;
  /** Milliseconds since 1970, with a fraction. With `pid`, this never means another process. */
  started: number;
  /** In nanoseconds. */
  cpuTime: number;
  /** In bytes. */
  memory: number;
  threads: number;
  /** For example `pts/0`. */
  terminal: string | null;
  args: string[];
  /** The ports that it waits on. */
  listening: { protocol: 'tcp' | 'udp'; address: string; port: number }[];
}

/** Something that happened to a process. Threads do not count. `time` is in milliseconds since 1970. */
export type ProcessEvent = { time: number; container: string; pid: number } & (
  | { type: 'fork'; parent: number }
  | { type: 'exec'; name: string; command: string }
  /** What the program returned, or 128 plus the signal that ended it. */
  | { type: 'exit'; code: number }
);

/** Everything that runs at one moment, for the live view. */
/** What is saved for this page, and how much it can save, in bytes. */
export interface Space {
  /** Whether a person set a limit. Otherwise the disk follows the host. */
  configured?: boolean;
  /** The chosen size or the current host capacity in bytes. */
  size: number;
  /** What files need, in blocks of 4 KB. What was deleted does not count from then on. */
  used: number;
  /** How much programs can still write: what is left of `size`, or less if the browser would not take that much. */
  free: number;
  /** How long the files are that the browser has for this. They have places for new files, so it can be more than `used`. */
  onDisk: number;
  /**
   * The largest size that makes sense now: what is used, and what the browser would still take. Null if nobody knows.
   * It is not exact, and the disk can be full long before: on a Mac, Chrome allows 60 % of the whole disk, whatever
   * else is on it. A page cannot see that.
   */
  most: number | null;
  /** The usual size, if more than that was in use when it was set for the first time. Null once somebody has chosen one. */
  raisedFrom: number | null;
  /** Whether the browser never deletes it on its own, for example when the PC's disk is full. */
  isKept: boolean;
  /** The disk has no room, although the browser would allow more. Programs get an error if they need more room. */
  isDiskFull: boolean;
  /** Null if the browser has not deleted anything since the start. */
  deletion: Deletion | null;
  /** Where the files are. In `memory` and when this is `unsure`, no store can be larger than 1 GB. */
  place: FilesPlace;
}

/**
 * The browser has deleted all files while the page is open, or somebody has in its settings. What containers have open can
 * still be read and changed, but not saved: `fsync` fails, and all of it is gone when the page closes. `saveAgain` of the
 * machine writes it to new files.
 */
export interface Deletion {
  /** When it was noticed, in milliseconds since 1970. */
  at: number;
  /** The volumes and containers that were open and are saved again: `volume-NAME` and `container-ID`. Null if that has not happened. */
  saved: string[] | null;
}

/** In a private window, they are in the memory of the browser, and gone when the window closes. */
export type FilesPlace = 'disk' | 'memory' | 'unsure';

/** A thing that takes room on the disk. */
export interface Stored {
  /**
   * `moments` is what was different at earlier moments, `programs` is translated code for the next visit, without what
   * the browser makes of it, and `other` has a store that belongs to none of these. `all` is not a thing: it is what the
   * browser counts for everything together, and `used` is the same without free places in files, as in `Space`. Both
   * were measured at the same moment as the others.
   */
  kind: 'container' | 'volume' | 'image' | 'layer' | 'moments' | 'programs' | 'other' | 'all' | 'used';
  /** What the engine calls it. For layers, this is the `diff_id`. For `other`, it is the name of the store. */
  id: string;
  /** In bytes. */
  size: number;
}

/** How many processes a browser has room for. Each container that runs counts like one more. */
export interface Programs {
  running: number;
  most: number;
  /** The browser gives no memory, although there should be room. Until something starts again. */
  isLost?: true;
  /** How large the memories of all programs and of the kernel are together, in bytes. Used or not: that is what the browser counts. */
  reserved: number;
  /** The most that `reserved` may become, in bytes. Not there if the browser has no limit. */
  limit?: number;
}

/** A program got no memory, because there was no room for it. */
export interface Refusal {
  /** The ID of the container. */
  container: string;
  /** Milliseconds since 1970. */
  at: number;
  /** `start` if the container has not begun to run because of it. A `program` got an error, and can go on. */
  what: 'start' | 'program';
  /** Which one. Not there if nobody knows. For a new process, this is its parent. */
  pid?: number;
  program?: string;
  /** How much it wanted, in bytes. Not there for a new process. */
  asked?: number;
}

export interface LivePicture {
  /** When this was true. This and all other times come from one clock, which never goes back. */
  time: number;
  /** What the kernel and all programs need together, in bytes. */
  memory: number;
  /** Null without a disk, and as long as nobody has looked. */
  space: Space | null;
  /** What the disk does, if others have to wait for it for longer than a moment: `deleting files`. */
  waitsFor: string | null;
  /** Null if there is no limit. */
  programs: Programs | null;
  /** Those with programs that run. The numbers mean the same as in `Usage`. */
  containers: { id: string; cpuTime: number; memory: number; /** Its part of `programs.reserved`. */ reserved: number; waitsFor?: string }[];
  /** Until the container starts again. The oldest one comes first. */
  refusals: Refusal[];
  /** `user` is the name that the container has for `uid`, or the number. */
  processes: (ProcessInfo & { container: string; user: string })[];
  /** Those that are open, and those that have ended since the last answer. */
  connections: ConnectionInfo[];
  /** What has happened since the last answer. The oldest one comes first. */
  events: ProcessEvent[];
  /** How many events and ended connections are missing, because there were too many, or because nobody asked for too long. */
  missed: number;
  /** For the next call. */
  next: number;
}

/** Whose files these are: a container's, with its volumes in place, or those of a volume. */
export type Place = { container: string } | { volume: string };

/** A move requires an absent target. An exchange checks both existing names. */
export type FileEdit = 'check' | 'remove' | { moveTo: string } | { exchangeWith: string };

/** What is at a path. */
export interface FileInfo {
  /** Linux's `st_mode`: the kind of the file and its permissions. */
  mode: number;
  uid: number;
  gid: number;
  size: number;
  /** Milliseconds since 1970. */
  modified: number;
  /** Inode number, when the runtime knows it. Changes when a file is replaced by a new one. */
  ino?: number;
  /** Where a symlink leads. Null for everything else. */
  target: string | null;
}

/** Something in a folder. `targetMode` is for a symlink: `st_mode` of what is there. Null if there is nothing. */
export type FolderEntry = FileInfo & { name: string; targetMode: number | null };

export interface FileChange {
  kind: 'changed' | 'added' | 'deleted' | 'moved';
  path: string;
}

/** A connection to a program in a container. It is over when both directions have ended. */
export interface PortConnection {
  readable: Bytes;
  writable: WritableStream<Uint8Array>;
}

/** Where a server waits that is outside of a container: at the path of a Unix socket, or on a port of 127.0.0.1. */
export type ServerPlace = { path: string; mode: number; uid: number; gid: number } | { port: number };

/** A socket in a container whose server is outside of it. */
export interface SocketServer {
  /** Null for a Unix socket. */
  port: number | null;
  /** The next program that connects. Null when the socket is closed, or the container is gone. */
  next(): Promise<PortConnection | null>;
  /** Also removes the file. Connections go on. */
  close(): void;
}

/** A program that has connected to the engine. What it can reach depends on its container. */
export interface Client extends PortConnection {
  /** The ID of the container. */
  container: string;
  /** With the numbers in the container. The kernel says them, not the program. */
  program: { pid: number; uid: number; gid: number };
  /**
   * What it has connected to, if it is not a mount of the type `api`. With `signIn`, the network has connected and not a
   * program: Git needs a login for a server outside.
   */
  to?: 'signIn' | 'sshAgent';
}

/** Runs containers. `Machine` implements it. */
export interface RuntimeHost {
  /** The engine asks once, before everything else. */
  info(): Promise<MachineInfo>;
  machineLimits?(): Promise<MachineLimits>;
  /** False leaves both limits unchanged. Null restores the unconfigured machine. */
  setMachineLimits?(limits: MachineLimits | null): Promise<boolean>;
  create(container: ContainerSpec): Promise<void>;
  start(container: ContainerSpec): Promise<ProcessHandle>;
  exec(container: string, program: Program): Promise<ProcessHandle>;
  /**
   * Mounts something more in a container. Programs that run see it from now on, and `docker cp` and
   * the editor as well. The place is created if it is missing. The next `start` mounts what its
   * `ContainerSpec` says, so the engine has to add it there too.
   */
  mount(container: string, mount: Mount): Promise<void>;
  /** Takes away what is mounted at a place. Files that are open there stay usable. */
  unmount(container: string, target: string): Promise<void>;
  remove(container: string): Promise<void>;
  removeVolume(volume: string): Promise<void>;
  /** The names of all volumes that have files. */
  storedVolumes(): Promise<string[]>;
  /**
   * Gives a volume that does not exist yet exactly the files that another one has at this moment.
   * Or a container that has never run, before or after `create`, those of another one from the same
   * image. Programs can go on using the first one. If one of them has only written a half of
   * something, the copy has this half, as after a power failure. Nobody may use `to` before this is
   * done.
   */
  copyFiles(from: Place, to: Place): Promise<void>;
  /**
   * Makes a new volume of what can still be read of one that is damaged. Whatever needs that one
   * fails with the kind `damaged`. It stays as it is, until somebody removes it. If it is not
   * damaged, this makes a complete copy.
   */
  rescueVolume(from: string, to: string): Promise<Rescued>;
  /**
   * Keeps a volume of the engine's own, whose name begins with a dot, encrypted on the disk from now on. The key has 64
   * bytes. After each start, the volume cannot be used until this was called with the same key again. With null, it is
   * not encrypted any more. Programs that use the volume notice nothing.
   */
  sealVolume?(volume: string, key: Uint8Array | null): Promise<void>;
  /** Sets a disk limit, or clears it with null. A limit below current use leaves the disk unchanged. */
  setDiskSize?(size: number | null): Promise<Space>;
  /** Writes what containers have open to new files, after the browser has deleted the old ones. See `Deletion`. */
  saveAgain?(): Promise<Space>;
  /**
   * The same as `rescueVolume` for the files of a container that does not run. It can start again after that. This keeps
   * nothing of the damaged files: what is important in a container is in its image and its volumes.
   */
  rescueContainer(container: string): Promise<Rescued>;
  /** The next program that connects to a socket of the mounts with the type `api`. The engine asks all the time. */
  nextClient?(): Promise<Client>;

  // --- A container that runs -------------------------------------------------------

  /** `docker pause`. Resolves when none of its programs runs any more. */
  pause?(container: string): Promise<void>;
  unpause?(container: string): Promise<void>;
  /** `docker update`. The limits from now on. */
  update?(container: string, limits: Limits): Promise<void>;
  /**
   * `docker network connect`. If the container is in the network already, this changes its names.
   * This also counts for the containers that have the network of this one. With one of those, it fails.
   */
  joinNetwork?(container: string, connection: NetworkConnection): Promise<void>;
  /** `docker network disconnect`. */
  leaveNetwork?(container: string, network: string): Promise<void>;
  /** `docker stats`. */
  usage?(container: string): Promise<Usage>;
  /** `docker top`. */
  processes?(container: string): Promise<ProcessInfo[]>;
  /**
   * For published ports and previews. Fails if no program waits on this port. `loopback` also
   * tries programs that only listen on 127.0.0.1, which Docker does not do.
   */
  connect?(container: string, port: number, options?: { loopback?: boolean }): Promise<PortConnection>;
  /**
   * Opens a socket in a container that runs. If a Unix socket is at this path already, it goes away, and `mode` and the
   * owner say who can connect. Port 0 means any that is free. Fails with the `code` EADDRINUSE if somebody has the port,
   * or if there is another file.
   */
  listen?(container: string, place: ServerPlace): Promise<SocketServer>;
  /**
   * The live view: everything that runs. With the `next` of the last answer, also what has happened
   * since then, so that nothing is missed. The machine only takes note of that while somebody calls
   * this at least every ten seconds.
   */
  live?(after?: number): Promise<LivePicture>;

  // --- Files. These also work while the container is stopped ------------------------
  //
  // Paths are absolute, and go through volumes, as in the container. Symlinks on the way are
  // followed, but not one at the end. A link never leads out of the container or the volume.

  /** `docker cp`. Null if there is nothing at this path. */
  stat?(place: Place, path: string): Promise<FileInfo | null>;
  /** For editors: everything that is directly in a folder. */
  listFiles?(place: Place, path: string): Promise<FolderEntry[]>;
  /**
   * `docker cp` and `docker export`. A file, or a folder with everything in it, as a tar archive.
   * In the archive, `name` takes the place of the path: `/etc/ssl` as `ssl` has `ssl/` and
   * `ssl/certs/`. With an empty name, a folder's contents are at the top.
   */
  readFiles?(place: Place, path: string, name: string): Promise<Bytes>;
  /**
   * `docker cp` and `COPY` in a Dockerfile. Unpacks a tar archive in a folder that exists. The
   * files get the owners from the archive. With `keepKind`, it fails instead of putting a file in
   * place of a folder, or the other way round.
   */
  writeFiles?(place: Place, path: string, archive: Bytes, options: { keepKind: boolean; rollback?: boolean }): Promise<void>;
  /**
   * For editors. Replaces the contents of a file, which keeps its owner and its permissions.
   * Programs that have it open see the new contents. If there is no file, this creates one with
   * the permissions 0644 that belongs to `owner`.
   */
  writeFile?(place: Place, path: string, data: Bytes, owner: { uid: number; gid: number }): Promise<void>;
  /** For editors. Returns the name containing a mount instead of acting, or null on success. */
  editFiles?(place: Place, path: string, edit: FileEdit): Promise<string | null>;
  /** Are these the same file, nested folders, on one mount, or in different places? */
  compareFiles?(place: Place, path: string, target: Place, to: string, moving?: boolean): Promise<'same' | 'overlap' | 'rename' | 'copy'>;
  /** Linux rename, optionally refusing an existing name or exchanging two existing names. */
  moveFile?(place: Place, path: string, to: string, how?: 'replace' | 'refuse' | 'exchange'): Promise<void>;
  /** For editors. Removes a file, or a folder with everything in it. */
  removeFiles?(place: Place, path: string): Promise<void>;
  /**
   * For editors: in which folders something changes from now on, whoever does that. Goes on until
   * somebody cancels it. Each piece is a line of JSON, for example `{"paths":["/src"]}`: something
   * directly in this folder is new, gone, renamed or has other contents. After `{"paths":null}`,
   * everything can be different. The first line comes at once, without paths.
   */
  followFiles?(place: Place, options?: { files?: boolean }): Promise<Bytes>;
  /** `docker diff`. What is different from the image, sorted by path. */
  changes?(container: string): Promise<FileChange[]>;
  /**
   * `docker commit` and `docker build`. The writable layer in the format of image layers: a tar
   * archive where `.wh.NAME` stands for a file that is gone, and `.wh..wh..opq` for a folder that
   * hides the one below it. Without volumes, and without the files that the engine provides.
   */
  readLayer?(container: string): Promise<Bytes>;
  /** `docker ps --size`. The size of the writable layer in bytes. */
  size?(container: string): Promise<number>;
  /** `docker system df`. */
  volumeSize?(volume: string): Promise<number>;
  /**
   * What takes the room on the disk. `size` and `volumeSize` count what is in the files. This has the real lengths of all
   * stores, with their lists of changes and the free room inside of them. Null if this machine keeps nothing.
   */
  stored?(): Promise<Stored[] | null>;
  /** Deletes the translated code of programs. Those that run go on, and the next ones need a while longer again. */
  forgetPrograms?(): Promise<void>;

  /**
   * `ADD https://…` in a Dockerfile. Fetches a file from the web. It follows redirects, and the same
   * rules as the connections of containers. With `HEAD`, it only asks the server about the file.
   */
  download?(url: string, method: 'GET' | 'HEAD', signal?: AbortSignal): Promise<WebFile>;

  // --- Durable checkpoints (Suspend and Resume) -------------------------------------

  beginCheckpoint?(options?: BeginCheckpointOptions): Promise<PreparedCheckpoint | null>;
  commitCheckpoint?(id: number, engine?: Uint8Array | null): Promise<SavedCheckpoint>;
  abortCheckpoint?(id: number): Promise<void>;
  saveCheckpoint?(options?: SaveCheckpointOptions): Promise<SavedCheckpoint | null>;
  restoreCheckpoint?(options?: RestoreCheckpointOptions): Promise<RestoredCheckpoint>;
  finishRestore?(): Promise<void>;
  abortRestore?(): Promise<void>;
  probeCheckpoint?(options?: ProbeCheckpointOptions): Promise<CheckpointProbe>;
  /** Reattaches a `ProcessHandle` to a restored run by its `run` ID and `pid`. */
  program?(run: number, pid: number): Promise<ProcessHandle>;
}

/** Exact disk state captured at a checkpoint boundary over `goesBack` stores. */
export interface DiskStamp {
  diskId: string;
  epoch: number;
  stores: [name: string, size: number][];
  /** Immutable disk image bound to the memory of one durable checkpoint. */
  snapshot?: { generation: number; sha256: string };
}

export interface BuildIdentity {
  kernel: string;
  emulators: Record<string, string>;
  /** Engine checkpoint schema version bound into the same committed generation. */
  engineFormatVersion?: number;
  /** Optional engine wasm/build identity bound into the same committed generation. */
  engine?: string;
}

export type CheckpointProbe =
  | { status: 'ready'; generation: number; savedAt: number; build: BuildIdentity; disk: DiskStamp }
  | { status: 'none' }
  | { status: 'disk-newer'; generation: number; savedAt: number; reason: string }
  | { status: 'incompatible'; generation: number; savedAt: number; reason: string }
  | { status: 'damaged'; reason: string };

export type CheckpointFailureStatus = 'none' | 'disk-newer' | 'incompatible' | 'damaged';

export interface BeginCheckpointOptions {
  /** True for manual Suspend: hold guest and disk writers through durable commit. */
  freeze?: boolean;
  /** Skip periodic capture if total container cpuTime (ns) has not advanced and there is no new input. */
  unlessStill?: number;
  /** Engine checkpoint format version bound into `BuildIdentity`. */
  engineFormatVersion?: number;
  /** Optional engine build/wasm digest bound into `BuildIdentity`. */
  engineBuild?: string;
}

export interface PreparedCheckpoint {
  id: number;
  generation: number;
  cpuTime: number;
  /** Container and program identities at the capture boundary, before the engine commits. */
  containers: string[];
  runs: RestoredRun[];
}

export interface SaveCheckpointOptions extends BeginCheckpointOptions {
  /** Optional opaque engine state committed atomically in the same generation. */
  engine?: Uint8Array | null;
}

export interface SavedCheckpoint {
  generation: number;
  savedAt: number;
  size: number;
  pause: number;
  cpuTime: number;
  /** Present if post-commit cleanup of obsolete generations failed; the new checkpoint is still committed. */
  cleanupError?: string;
}

export interface RestoreCheckpointOptions {
  expectedGeneration?: number;
  engineFormatVersion?: number;
  engineBuild?: string;
  /** Keep guest workers frozen until `finishRestore()` / `abortRestore()` (default `true`). */
  keepFrozen?: boolean;
}

export interface ProbeCheckpointOptions {
  engineFormatVersion?: number;
  engineBuild?: string;
  verifyPayload?: boolean;
}

export interface RestoredRun {
  run: number;
  container: string;
  pid: number;
}

export interface RestoredCheckpoint {
  generation: number;
  savedAt: number;
  pause: number;
  containers: string[];
  runs: RestoredRun[];
  /** Always empty for a complete checkpoint. */
  lost: number[];
  engine: Uint8Array | null;
}

/** What a web server says about a file, and the file. */
export interface WebFile {
  /** Of HTTP. */
  status: number;
  /** Changes whenever the file does. Not every server has one. */
  etag: string | null;
  /** In milliseconds since 1970. */
  modified: number | null;
  /** In bytes. */
  size: number;
  data: Bytes;
}

export interface Layer {
  /** `sha256:` and the digest of the tar archive, not compressed. An image's config calls it a `diff_id`. */
  digest: string;
  /** In bytes, not compressed. */
  size: number;
}

export interface Image {
  /** `sha256:` and the digest of the config file. */
  id: string;
  names: string[];
  digests: string[];
  /** The lowest one comes first. */
  layers: Layer[];
  /** The image's config file, with exactly the bytes that belong to the ID. */
  config: string;
  /** A part of a layer is missing. `complete` downloads it again. */
  is_damaged?: true;
}

export type PullProgress = { layer: string } & (
  /** The image has this layer. All layers are reported before the first download, with its size. */
  | { step: 'found'; size: number }
  | { step: 'exists' | 'downloaded' | 'finished' }
  | { step: 'downloading' | 'unpacking'; done: number; total: number }
);

/** News about one layer of a push. `layer` is its digest in the image, not compressed. */
export type PushProgress = { layer: string } & (
  /** The image has this layer. All layers are reported before the first upload. */
  | { step: 'found' }
  /** The registry has it already. Nothing else follows. */
  | { step: 'exists' }
  /** The registry has taken it over from another repository, such as `docker.io/library/alpine`. */
  | { step: 'mounted'; from: string }
  | { step: 'uploading'; done: number; total: number }
  | { step: 'finished' }
);

/** An error of the image store. `denied`: the registry wants a login or does not take it, or it does not say that there is no such image. */
export class ImageError extends Error {
  readonly kind: 'notFound' | 'denied' | 'failed';

  constructor(kind: ImageError['kind'], message: string) {
    super(message);
    this.name = 'ImageError';
    this.kind = kind;
  }
}

export interface PullWanted {
  name: string;
  /** Begins with the best one. The first one that the image has counts. */
  platforms: string[];
  login: string | null;
  /** Whose name the image gets, instead of one for everybody: `OWNER!docker.io/library/nginx:latest`. */
  owner?: string | null;
}

/** What a registry says about an image. */
export interface ImageLook {
  /** Its config file. */
  config: string;
  /** How much a pull would download, in bytes. Layers that are here already do not count. */
  download: number;
}

/** An archive from a registry that is no image, such as a feature of dev containers. */
export interface Artifact {
  /** Of its manifest: what the name stands for now. */
  digest: string;
  /** In Base64. */
  data: string;
}

/** Downloads images and keeps them. Names are only text here: the engine puts owners in front of them. */
/** What a search finds. The names are the short ones, such as `nginx`. */
export interface ImageInRegistry {
  name: string;
  description: string;
  stars: number;
  /** Docker looks after it. */
  isOfficial: boolean;
}

export interface ImageStoreHost {
  list(): Promise<Image[]>;
  /** Comes after the one of the machine. Afterwards, `list` only has the images that containers use. */
  saveAgain?(): Promise<void>;
  pull(
    request: PullWanted,
    progress: (news: PullProgress) => void,
    signal?: AbortSignal,
  ): Promise<Image>;
  /**
   * For `docker build --check`, and before somebody runs an image. Asks the registry for the config,
   * which is a few kilobytes, but not for the layers. Nothing is kept.
   */
  look?(request: PullWanted, signal?: AbortSignal): Promise<ImageLook>;
  /** Downloads something small that is no image. Nothing is kept, and the platforms do not matter. */
  artifact?(request: PullWanted, signal?: AbortSignal): Promise<Artifact>;
  /** Downloads those layers of an image again that are damaged, if a registry has them. */
  complete?(id: string, signal?: AbortSignal): Promise<void>;
  untag(name: string): Promise<void>;
  /** Returns the digests of the layers that are gone. */
  remove(id: string): Promise<string[]>;

  /** `docker tag` and `docker build`. The name belongs to this image from now on, and to no other. */
  tag?(id: string, name: string): Promise<void>;
  /** `docker save`. The layer's archive, with exactly the bytes that belong to its digest. */
  readLayer?(digest: string): Promise<Bytes>;
  /**
   * `docker load`, `docker commit` and `docker build`. Keeps a layer for `addImage`. The archive
   * can be compressed with gzip or zstd. The store deletes layers that no image uses the next time
   * it opens, so that a build which was interrupted leaves nothing behind.
   */
  addLayer?(archive: Bytes): Promise<Layer>;
  /** Makes an image. Its config names the layers in `rootfs.diff_ids`, and all of them are there. */
  addImage?(config: string): Promise<Image>;
  /**
   * `docker push`. Uploads an image, so that others can pull it under this name. Returns what
   * clients show at the end: the digest and the size of its manifest. From then on, the image also
   * has the name with this digest.
   */
  push?(
    request: { id: string; name: string; login: string | null },
    progress: (news: PushProgress) => void,
    signal?: AbortSignal,
  ): Promise<{ digest: string; size: number }>;
  /**
   * `docker login`. Asks a registry, such as `ghcr.io`, whether it accepts this user. `login` is as in
   * `pull`. Some registries have a token that replaces the password from then on. Otherwise it is empty.
   * If the registry's server for tokens refuses the user, this fails with an `ImageError` of the kind `denied`.
   */
  checkLogin?(request: { registry: string; login: string }, signal?: AbortSignal): Promise<{ identityToken: string }>;
  /** `docker search`: the images of a registry, such as `docker.io`, whose names or descriptions have this word. */
  search?(request: { registry: string; term: string; limit: number }, signal?: AbortSignal): Promise<ImageInRegistry[]>;
}
