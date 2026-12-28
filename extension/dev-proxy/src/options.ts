// Which options a client may use when it creates something.
//
// These are lists of what is allowed. Anything else is refused by name, also options that
// Docker adds later. The result is a new object with only the allowed options, because
// Docker ignores upper and lower case in names: it would accept `privileged` too.

import type { CreateContainerOptions, CreateNetworkOptions, CreateVolumeOptions } from '@cauldron/api-client';

/** The proxy does not pass on a request. Becomes an error in Docker's format. */
export class Refusal extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Returns what to send to Docker for an option, or throws a `Refusal`. */
type Check = (value: unknown, name: string) => unknown;

function refuse(name: string, reason = 'is not supported'): never {
  throw new Refusal(400, `${name} ${reason}`);
}

/** Clients such as `docker` send every option they know, most of them empty. */
function isUnset(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object' && value !== null) return Object.values(value).every(isUnset);
  return value === undefined || value === null || value === false || value === 0 || value === '';
}

/** Options where an empty value means something, so that only these values mean "not set". */
const unsetValues: Record<string, unknown[]> = {
  MemorySwappiness: [null, -1],
  // An empty list would show the container parts of /proc that Docker normally hides.
  MaskedPaths: [null],
  ReadonlyPaths: [null],
  EnableIPv4: [null, true],
};

const any: Check = (value) => value;

const text: Check = (value, name) => (value === null || typeof value === 'string' ? value : refuse(name, 'must be a string'));

function options(allowed: Record<string, Check>): Check {
  return (value, name) => {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object' || Array.isArray(value)) refuse(name || 'The request', 'must be an object');
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const path = name ? `${name}.${key}` : key;
      if (Object.hasOwn(allowed, key)) result[key] = allowed[key]!(item, path);
      else if (Object.hasOwn(unsetValues, key) ? !unsetValues[key]!.includes(item) : !isUnset(item)) refuse(path);
    }
    return result;
  };
}

function listOf(check: Check): Check {
  return (value, name) => {
    if (value === null || value === undefined) return value;
    if (!Array.isArray(value)) refuse(name, 'must be a list');
    return value.map((item, index) => check(item, `${name}[${index}]`));
  };
}

function mapOf(check: Check): Check {
  return (value, name) => {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object' || Array.isArray(value)) refuse(name, 'must be an object');
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, check(item, `${name}["${key}"]`)]));
  };
}

/** Docker's own rule for the names of volumes. Everything else is a path on the PC. */
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

const volumeName: Check = (value, name) => {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !VOLUME_NAME.test(value)) refuse(name, 'is not the name of a volume. Paths on the PC are not supported');
  return value;
};

/** `volume:/path` or `volume:/path:ro`. */
const bind: Check = (value, name) => {
  const [source = '', target = '', mode, ...rest] = typeof value === 'string' ? value.split(':') : [];
  if (!VOLUME_NAME.test(source)) refuse(name, 'does not start with the name of a volume. Paths on the PC are not supported');
  if (!target.startsWith('/') || rest.length > 0 || !/^[a-zA-Z,]*$/.test(mode ?? '')) refuse(name, 'must look like volume:/path or volume:/path:ro');
  return value;
};

const volumeMount = options({
  Type: any,
  Source: volumeName,
  Target: text,
  ReadOnly: any,
  // Without DriverConfig, because the local driver can use it to mount a path on the PC.
  VolumeOptions: options({ NoCopy: any, Labels: any, Subpath: any }),
});

const tmpfsMount = options({ Type: any, Target: text, TmpfsOptions: options({ SizeBytes: any, Mode: any }) });

const mount: Check = (value, name) => {
  const type = (value as { Type?: unknown } | null)?.Type;
  if (type === 'volume') return volumeMount(value, name);
  if (type === 'tmpfs') return tmpfsMount(value, name);
  if (type === 'bind' || type === 'npipe') refuse(name, 'is a path on the PC, which is not supported');
  refuse(`${name}.Type`, `must be volume or tmpfs`);
};

const portBinding = options({
  // Other addresses would open the port to the network. The caller fills in an empty one.
  HostIp: (value, name) => (value === null || value === '' || value === '127.0.0.1' ? value : refuse(name, 'must be 127.0.0.1')),
  HostPort: text,
});

/** Whether the network exists and has the label is up to the caller. */
const networkName: Check = (value, name) => {
  if (value === 'host') refuse(name, 'is host, but host networking is not supported');
  if (typeof value === 'string' && value.startsWith('container:')) refuse(name, 'is the network of another container, which is not supported');
  return text(value, name);
};

const containerOptions = options({
  Image: text,
  Cmd: any,
  Entrypoint: any,
  Env: any,
  WorkingDir: any,
  User: any,
  Tty: any,
  OpenStdin: any,
  StdinOnce: any,
  AttachStdin: any,
  AttachStdout: any,
  AttachStderr: any,
  Labels: any,
  Hostname: any,
  Domainname: any,
  ExposedPorts: mapOf(any),
  Volumes: mapOf(any),
  Healthcheck: any,
  StopSignal: any,
  StopTimeout: any,
  HostConfig: options({
    PortBindings: mapOf(listOf(portBinding)),
    PublishAllPorts: any,
    NetworkMode: networkName,
    ExtraHosts: any,
    Binds: listOf(bind),
    Mounts: listOf(mount),
    Tmpfs: mapOf(text),
    Memory: any,
    MemoryReservation: any,
    MemorySwap: any,
    NanoCpus: any,
    CpuShares: any,
    CpuPeriod: any,
    CpuQuota: any,
    ShmSize: any,
    RestartPolicy: any,
    AutoRemove: any,
    Init: any,
    // The size of the terminal.
    ConsoleSize: any,
  }),
  NetworkingConfig: options({
    EndpointsConfig: (value, name) => {
      for (const network of Object.keys(value ?? {})) networkName(network, name);
      return mapOf(options({ Aliases: any }))(value, name);
    },
  }),
});

const execOptions = options({
  Cmd: any,
  Env: any,
  WorkingDir: any,
  User: any,
  Tty: any,
  AttachStdin: any,
  AttachStdout: any,
  AttachStderr: any,
  DetachKeys: any,
  ConsoleSize: any,
});

const execStartOptions = options({ Detach: any, Tty: any, ConsoleSize: any });

const networkOptions = options({
  Name: text,
  // Other drivers, such as host and macvlan, connect containers to the PC's network.
  Driver: (value, name) => (value === null || value === '' || value === 'default' || value === 'bridge' ? value : refuse(`${name} "${value}"`)),
  Internal: any,
  Labels: any,
  // Ignored by Docker, but older clients send it.
  CheckDuplicate: any,
  IPAM: options({ Driver: (value, name) => (value === null || value === '' || value === 'default' ? value : refuse(name)) }),
  Scope: (value, name) => (value === null || value === '' || value === 'local' ? value : refuse(name)),
});

const volumeOptions = options({
  Name: volumeName,
  // Without DriverOpts, because the local driver can use it to mount a path on the PC.
  Driver: (value, name) => (value === null || value === '' || value === 'local' ? value : refuse(`${name} "${value}"`)),
  Labels: any,
});

function parse<T>(check: Check): (body: string | undefined) => T {
  return (body) => {
    let value: unknown;
    try {
      value = JSON.parse(body || '{}');
    } catch {
      throw new Refusal(400, 'The body is not valid JSON');
    }
    return (check(value, '') ?? {}) as T;
  };
}

export const parseContainerOptions = parse<CreateContainerOptions>(containerOptions);
export const parseNetworkOptions = parse<CreateNetworkOptions>(networkOptions);
export const parseVolumeOptions = parse<CreateVolumeOptions>(volumeOptions);
export const parseExecOptions = parse<object>(execOptions);
export const parseExecStartOptions = parse<{ Detach?: boolean }>(execStartOptions);
