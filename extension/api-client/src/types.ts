// The part of Docker's API, version 1.45, that wci's first version supports.
// Names are Docker's own. Options that wci does not support are left out on purpose.

export type Labels = Record<string, string>;

/** For example `{ label: ['app=web'], status: ['running'] }`. */
export type Filters = Record<string, string[]>;

// System

export interface Version {
  Version: string;
  ApiVersion: string;
  MinAPIVersion?: string;
  Os: string;
  Arch: string;
}

export interface Info {
  ID: string;
  Containers: number;
  ContainersRunning: number;
  ContainersPaused: number;
  ContainersStopped: number;
  Images: number;
  ServerVersion: string;
  OperatingSystem: string;
  OSType: string;
  Architecture: string;
  NCPU: number;
  MemTotal: number;
}

export interface DockerEvent {
  /** `daemon` only sends `reload`, after which everything can be different. */
  Type: 'container' | 'image' | 'network' | 'volume' | 'daemon' | 'cauldron';
  /** For example `start`, `die`, `destroy` or `exec_start: sh`. */
  Action: string;
  Actor: { ID: string; Attributes: Record<string, string> };
  time: number;
  timeNano: number;
}

// Containers

/** What somebody has asked for, or a restart policy, and what is not done yet. */
export type Doing = 'starting' | 'stopping' | 'restarting';
export type ContainerState = 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';

export interface Port {
  IP?: string;
  PrivatePort: number;
  /** Missing when the port is not published. */
  PublicPort?: number;
  Type: 'tcp' | 'udp' | 'sctp';
}

export interface MountPoint {
  Type: 'volume' | 'tmpfs' | 'bind';
  Name?: string;
  Source: string;
  Destination: string;
  RW: boolean;
}

/** Only names, because a value can be a password. */
export interface Changed {
  Env: string[];
  /** Those on the PC. */
  Ports: string[];
}

export interface ContainerSummary {
  Id: string;
  /** With a leading slash, for example `/web`. Null for a moment while Docker removes the container. */
  Names: string[] | null;
  Image: string;
  ImageID: string;
  Command: string;
  /** In seconds since 1970. */
  Created: number;
  /** Null instead of an empty list. */
  Ports: Port[] | null;
  Labels: Labels;
  State: ContainerState;
  /** For people, for example `Exited (0) 3 minutes ago`. */
  Status: string;
  /** Only wci says this, and only if the program has not ended by itself: somebody has asked for it, or the engine has stopped. */
  EndedBy?: 'user' | 'engine';
  /** Only wci says this, and only as long as it goes on. Docker calls a container running until its program has ended, which can take ten seconds. */
  Doing?: Doing;
  /** Only wci says this: somebody has changed its variables or ports, and it has not run well with them yet. */
  Changed?: Changed;
  Mounts: MountPoint[];
  HostConfig?: Pick<HostConfig, 'NetworkMode'>;
  NetworkSettings: { Networks: Record<string, NetworkEndpoint> };
}

/** How a container is connected to one network. */
export interface NetworkEndpoint {
  NetworkID: string;
  /** Empty while the container does not run. */
  IPAddress: string;
  Gateway: string;
  MacAddress: string;
  Aliases: string[] | null;
}

export interface HealthCheck {
  /** `['CMD', 'curl', ...]`, `['CMD-SHELL', 'curl ...']` or `['NONE']`. */
  Test?: string[];
  /** Times are in nanoseconds. */
  Interval?: number;
  Timeout?: number;
  Retries?: number;
  StartPeriod?: number;
  StartInterval?: number;
}

export interface ContainerConfig {
  Image: string;
  Cmd?: string[];
  Entrypoint?: string[];
  /** For example `['LANG=C']`. */
  Env?: string[];
  WorkingDir?: string;
  User?: string;
  Tty?: boolean;
  OpenStdin?: boolean;
  /** Ends the standard input when the first client that sent input leaves. */
  StdinOnce?: boolean;
  AttachStdin?: boolean;
  AttachStdout?: boolean;
  AttachStderr?: boolean;
  Labels?: Labels;
  Hostname?: string;
  Domainname?: string;
  /** For example `{ '80/tcp': {} }`. */
  ExposedPorts?: Record<string, {}>;
  /** Anonymous volumes, for example `{ '/data': {} }`. */
  Volumes?: Record<string, {}>;
  Healthcheck?: HealthCheck;
  StopSignal?: string;
  /** In seconds. */
  StopTimeout?: number;
}

export interface PortBinding {
  HostIp?: string;
  HostPort?: string;
}

export type Mount =
  | {
      Type: 'volume';
      /** Without a name, Docker creates an anonymous volume. */
      Source?: string;
      Target: string;
      ReadOnly?: boolean;
      VolumeOptions?: { NoCopy?: boolean; Labels?: Labels; /** A folder inside the volume. */ Subpath?: string };
    }
  | { Type: 'tmpfs'; Target: string; TmpfsOptions?: { SizeBytes?: number; Mode?: number } };

export interface HostConfig {
  /** For example `{ '80/tcp': [{ HostPort: '8080' }] }`. */
  PortBindings?: Record<string, PortBinding[]>;
  PublishAllPorts?: boolean;
  /**
   * Only Cauldron has this: somebody works in the container. Whatever its programs listen on is open on this PC, and
   * `localhost` in it also has what other containers publish.
   */
  OpenPorts?: boolean;
  /** A network, or `none`. */
  NetworkMode?: string;
  /** For example `['db:10.0.0.5']`. */
  ExtraHosts?: string[];
  /** Named volumes, for example `['data:/var/lib/data:ro']`. */
  Binds?: string[];
  Mounts?: Mount[];
  /** For example `{ '/run': 'size=64m' }`. */
  Tmpfs?: Record<string, string>;
  /** In bytes. */
  Memory?: number;
  MemoryReservation?: number;
  MemorySwap?: number;
  /** One CPU is 1,000,000,000. */
  NanoCpus?: number;
  CpuShares?: number;
  CpuPeriod?: number;
  CpuQuota?: number;
  /** The size of `/dev/shm`, in bytes. */
  ShmSize?: number;
  RestartPolicy?: { Name: '' | 'no' | 'always' | 'unless-stopped' | 'on-failure'; MaximumRetryCount?: number };
  AutoRemove?: boolean;
  /** Process 1 is a small program that passes on signals and cleans up. */
  Init?: boolean;
  /** The size of the terminal, so that it is right when the program looks at it for the first time. */
  ConsoleSize?: [height: number, width: number];
}

export interface CreateContainerOptions extends ContainerConfig {
  HostConfig?: HostConfig;
  NetworkingConfig?: { EndpointsConfig?: Record<string, { Aliases?: string[] }> };
}

export interface ContainerDetails {
  Id: string;
  Name: string;
  Created: string;
  Path: string;
  Args: string[];
  Image: string;
  RestartCount: number;
  State: {
    Status: ContainerState;
    Running: boolean;
    Paused: boolean;
    Restarting: boolean;
    OOMKilled: boolean;
    /** Only wci says this, and only when the container hit its own memory limit (not tab-wide OOM). */
    MemoryLimit?: boolean;
    Dead: boolean;
    Pid: number;
    ExitCode: number;
    Error: string;
    StartedAt: string;
    FinishedAt: string;
    /** Only wci says this, and only if the program has not ended by itself: somebody has asked for it, or the engine has stopped. */
    EndedBy?: 'user' | 'engine';
    Doing?: Doing;
    Health?: {
      Status: 'none' | 'starting' | 'healthy' | 'unhealthy';
      FailingStreak: number;
      /** The last results, the oldest first. Null before the first one. */
      Log?: { Start: string; End: string; ExitCode: number; Output: string }[] | null;
    };
  };
  Config: ContainerConfig;
  HostConfig: HostConfig;
  Mounts: MountPoint[];
  NetworkSettings: {
    Ports: Record<string, PortBinding[] | null>;
    Networks: Record<string, NetworkEndpoint>;
  };
}

/** Everything that counts up is a total since the container started. A container that does not run has empty parts. */
export interface ContainerStats {
  /** For example `2026-12-23T14:02:31.123456789Z`. */
  read: string;
  cpu_stats: {
    /** In nanoseconds. */
    cpu_usage: { total_usage: number };
    online_cpus?: number;
  };
  memory_stats: {
    usage?: number;
    limit?: number;
    /** `inactive_file` is memory that Linux only uses as long as nobody else needs it. */
    stats?: Record<string, number>;
  };
  /** By the name of the network interface, such as `eth0`. */
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats: { io_service_bytes_recursive?: { op: string; value: number }[] | null };
  pids_stats: { current?: number };
}

/** Each process has as many texts as there are titles. */
export interface ContainerProcesses {
  Titles: string[];
  Processes: string[][];
}

// Exec

export interface ExecOptions {
  Cmd: string[];
  Env?: string[];
  WorkingDir?: string;
  User?: string;
  Tty?: boolean;
  AttachStdin?: boolean;
  AttachStdout?: boolean;
  AttachStderr?: boolean;
  /** Of the terminal, from the start. */
  ConsoleSize?: [height: number, width: number];
}

export interface ExecDetails {
  ID: string;
  ContainerID: string;
  Running: boolean;
  /** Null while the command runs. */
  ExitCode: number | null;
  Pid: number;
}

// Images

export interface ImageSummary {
  Id: string;
  RepoTags: string[] | null;
  RepoDigests: string[] | null;
  Created: number;
  Size: number;
  Labels: Labels | null;
}

export interface ImageDetails {
  Id: string;
  RepoTags: string[] | null;
  RepoDigests: string[] | null;
  Created?: string;
  Architecture: string;
  Variant?: string;
  Os: string;
  Size: number;
  Config: Partial<ContainerConfig>;
  /** The digests of the unpacked layers, the lowest one first. */
  RootFS?: { Type: string; Layers?: string[] | null };
}

/** A step that made an image. Many only change settings, and those have no size. */
export interface ImageStep {
  /** `<missing>` for images that come from a registry. */
  Id: string;
  /** In seconds since 1970. */
  Created: number;
  CreatedBy: string;
  Tags: string[] | null;
  Size: number;
  Comment: string;
}

/** An image that a search has found. */
export interface FoundImage {
  name: string;
  description: string;
  star_count: number;
  is_official: boolean;
}

export type RemovedImage = { Untagged: string } | { Deleted: string };

/** One line of a pull. Lines about a layer have its short name in `id`. */
export interface PullMessage {
  id?: string;
  status?: string;
  /** wci says the `size` of a layer already with `Pulling fs layer`. Docker does not say it at all. */
  progressDetail?: { current?: number; total?: number; size?: number };
  error?: string;
}

// Networks and volumes

export interface Network {
  Id: string;
  Name: string;
  Created: string;
  Driver: string;
  Internal: boolean;
  /** Null for the networks `host` and `none`. */
  IPAM?: { Config: { Subnet?: string; Gateway?: string }[] | null };
  Labels: Labels;
  /** Only when a single network was asked for. */
  Containers?: Record<string, { Name: string; MacAddress: string; IPv4Address: string; IPv6Address: string }>;
}

export interface CreateNetworkOptions {
  Name: string;
  Driver?: 'bridge';
  /** No way out to other networks. */
  Internal?: boolean;
  Labels?: Labels;
}

export interface Volume {
  Name: string;
  Driver: string;
  Mountpoint: string;
  CreatedAt?: string;
  Labels: Labels | null;
  /** Only from `diskUsage`. The size is -1 if Docker does not know it. */
  UsageData?: { Size: number; RefCount: number } | null;
}

/** What is on the disk. Each list is only there if it was asked for. */
export interface DiskUsage {
  Volumes?: Volume[] | null;
}

export interface CreateVolumeOptions {
  /** Without a name, Docker chooses one. */
  Name?: string;
  Driver?: 'local';
  /** `rescue` is the name of a damaged volume. The new one gets what can still be read of it. */
  DriverOpts?: { rescue: string };
  Labels?: Labels;
}
