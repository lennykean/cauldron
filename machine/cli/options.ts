// The options of `machine/cli.ts run`. The names are those of `docker run`.

import type { PublishedPort } from '../src/types.ts';

export interface RunOptions {
  image: string;
  command: string[];
  terminal: boolean;
  input: boolean;
  env: string[];
  volumes: string[];
  ports: PublishedPort[];
  /** Is it in a network, from where it reaches the internet? */
  network: boolean;
  workingDir?: string;
  user?: string;
  hostname?: string;
  entrypoint?: string;
  stats: boolean;
  /** Where the trace goes: a file, or '' for stderr. */
  strace?: string;
  traceJit: boolean;
  debug: boolean;
  /** Seconds. */
  timeout?: number;
  /** How large all memories may be together, in MB. */
  memoryLimit?: number;
  repeat: number;
  /** In a page of a headless Chrome instead of in Node. */
  chrome: boolean;
  /** The files of the container are on a disk instead of in memory. */
  disk: boolean;
}

/** An option that takes a value has a name for it here. */
const OPTIONS: { name: string; short?: string; value?: string; isOptional?: boolean; help: string }[] = [
  { name: 'interactive', short: 'i', help: 'Pass input to the program' },
  { name: 'tty', short: 't', help: 'Give the program a terminal' },
  { name: 'env', short: 'e', value: 'NAME=VALUE', help: 'Set a variable. Without a value, take the one from here' },
  { name: 'volume', short: 'v', value: 'FROM:TO', help: 'Copy a file or folder into the container before the start' },
  { name: 'publish', short: 'p', value: 'PORT:PORT', help: 'Open a port on 127.0.0.1 for a port of the container. /udp for UDP' },
  { name: 'network', value: 'NAME', help: '`none` for a container without a network' },
  { name: 'workdir', short: 'w', value: 'DIR', help: 'The working directory' },
  { name: 'user', short: 'u', value: 'USER[:GROUP]', help: 'Names or numbers' },
  { name: 'hostname', short: 'h', value: 'NAME', help: 'The host name of the container' },
  { name: 'entrypoint', value: 'PROGRAM', help: "Replaces the image's entry point" },
  { name: 'rm', help: 'Has no effect. Containers never stay' },
  { name: 'stats', help: 'Show times, processes and translated code at the end' },
  { name: 'strace', value: 'FILE', isOptional: true, help: 'Log every Linux call, on stderr or in a file' },
  { name: 'trace-jit', help: 'Log every translated module' },
  { name: 'debug', help: 'Show a stack trace when a program breaks' },
  { name: 'timeout', value: 'SECONDS', help: 'Give up after that, with exit code 124' },
  { name: 'memory-limit', value: 'MB', help: 'All programs together get no more, as in a browser with such a limit' },
  { name: 'chrome', help: 'Do all this in a page of a headless Chrome instead of in Node' },
  { name: 'disk', help: 'Keep the files on a disk, as in the product. Without this, they are in memory' },
  { name: 'repeat', value: 'COUNT', help: 'Run the program several times in the same machine, and show the times' },
];

export const HELP = `Runs a program in a container on the machine of this folder.

  node machine/cli.ts run [OPTIONS] IMAGE [COMMAND] [ARGUMENTS...]
  node machine/cli.ts images

IMAGE is a tar file with the files of the container, or a name from \`images\`. If
there is a file with the same name and the ending .json, it has the settings of the
image: Env, Entrypoint, Cmd, WorkingDir and User.

${OPTIONS.map(({ name, short, value, isOptional, help }) => {
  const text = `${short ? `-${short}, ` : '    '}--${name}${value ? (isOptional ? `[=${value}]` : ` ${value}`) : ''}`;
  return `  ${text.padEnd(28)}${help}`;
}).join('\n')}

The exit code is that of the program, or as in Docker: 125 if the machine failed, 126
if the program cannot run, 127 if it does not exist. With a terminal, pressing Ctrl-]
three times ends everything.`;

/** A mistake in the command line. */
export class UsageError extends Error {}

/** Reads `8080:80`, `127.0.0.1:8080:80` or `5353:53/udp`. */
function parsePort(text: string): PublishedPort {
  const [, host, container, protocol = 'tcp'] = /^(?:127\.0\.0\.1:)?(\d+):(\d+)(?:\/(tcp|udp))?$/.exec(text) ?? [];
  if (!(Number(host) > 0 && Number(host) < 65536 && Number(container) > 0 && Number(container) < 65536)) {
    throw new UsageError(`Not a port to publish: ${text}. It looks like 8080:80`);
  }
  return {
    protocol: protocol as PublishedPort['protocol'],
    hostAddress: '127.0.0.1',
    hostPort: Number(host),
    containerPort: Number(container),
  };
}

/** Reads what comes after `run`. The first argument that is not an option is the image. */
export function parseOptions(args: string[]): RunOptions {
  const found = new Map<string, string[]>();
  let at = 0;
  const add = (name: string, value: string) => found.set(name, [...(found.get(name) ?? []), value]);
  const next = (option: string): string => {
    if (at >= args.length) throw new UsageError(`${option} needs a value`);
    return args[at++];
  };
  while (at < args.length && args[at].startsWith('-') && args[at] !== '-') {
    const text = args[at++];
    if (text === '--') break;
    if (text.startsWith('--')) {
      const [name, ...rest] = text.slice(2).split('=');
      const option = OPTIONS.find((option) => option.name === name);
      if (!option) throw new UsageError(`Unknown option --${name}`);
      if (!option.value && rest.length) throw new UsageError(`--${name} takes no value`);
      if (rest.length) add(name, rest.join('='));
      else add(name, option.value && !option.isOptional ? next(text) : '');
      continue;
    }
    for (let index = 1; index < text.length; index++) {
      const option = OPTIONS.find(({ short }) => short === text[index]);
      if (!option) throw new UsageError(`Unknown option -${text[index]}`);
      if (!option.value) {
        add(option.name, '');
        continue;
      }
      // The value is the rest of this argument, or the next one.
      add(option.name, text.slice(index + 1).replace(/^=/, '') || next(`-${text[index]}`));
      break;
    }
  }
  if (at >= args.length) throw new UsageError('Which image?');
  const last = (name: string) => found.get(name)?.at(-1);
  const number = (name: string): number | undefined => {
    const text = last(name);
    if (text === undefined) return undefined;
    if (!(Number(text) > 0)) throw new UsageError(`--${name} needs a positive number`);
    return Number(text);
  };
  return {
    image: args[at],
    command: args.slice(at + 1),
    terminal: found.has('tty'),
    input: found.has('interactive'),
    env: found.get('env') ?? [],
    volumes: found.get('volume') ?? [],
    ports: (found.get('publish') ?? []).map(parsePort),
    network: last('network') !== 'none',
    memoryLimit: number('memory-limit'),
    workingDir: last('workdir'),
    user: last('user'),
    hostname: last('hostname'),
    entrypoint: last('entrypoint'),
    stats: found.has('stats'),
    strace: last('strace'),
    traceJit: found.has('trace-jit'),
    debug: found.has('debug'),
    timeout: number('timeout'),
    repeat: number('repeat') ?? 1,
    chrome: found.has('chrome'),
    disk: found.has('disk'),
  };
}
