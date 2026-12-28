// What `cauldron run` needs to know, in three forms: the fields that people fill in, the command that
// does the same, and the request to the engine.

import type { ContainerDetails, CreateContainerOptions, HostConfig, ImageDetails, MountPoint } from '@cauldron/api-client';
import { parsePorts, splitCommand } from '@cauldron/shared';
import { isSecret } from './password.ts';

/** All texts are as somebody has typed them, and an empty one stands for the default. */
export interface RunOptions {
  image: string;
  name: string;
  /** A pasted command keeps Docker's restart policy even after editing or restoring the form. */
  commandOrigin?: boolean;
  /** In the words of a shell. Replaces the command of the image. */
  command: string;
  /** `80` or `53/udp` inside, and outside `8080`, `0.0.0.0:8080` or nothing for any port. */
  ports: { outside: string; inside: string }[];
  /** A volume such as `data`, one file or folder in it such as `data/config.json`, or a place in `ON_PC`. Without a source, the volume has no name. */
  volumes: { source: string; target: string; readOnly: boolean; home?: boolean }[];
  environment: Pair[];
  network: string;
  /** For example `unless-stopped` or `on-failure:3`. */
  restart: string;
  /** Removes the container when it ends. */
  remove: boolean;
  /** The form selects -it together. Commands and existing containers can have either flag alone. */
  terminal: boolean;
  terminalFlag?: 'i' | 't';
  attach?: { stdin: boolean; stdout: boolean; stderr: boolean };
  stdinOnce?: boolean;
  /** Overrides the form's default (-it in a terminal, -d otherwise). */
  detached?: boolean;
  createOnly?: boolean;
  pull?: 'always' | 'missing' | 'never';
  entrypoint: string;
  user: string;
  workingDir: string;
  hostname: string;
  /** For example `512m`. */
  memory: string;
  /** For example `1.5`. */
  cpus: string;
  init: boolean;
  labels: Pair[];
  platform: string;
}

export interface Pair {
  name: string;
  value: string;
  /** An explicit -e NAME is distinct from -e NAME=. */
  nameOnly?: boolean;
  /** The view was restored without a password that was typed into it. */
  needsValue?: boolean;
}

export const homeReference = (name: string) => '${cauldron:' + name + '}';
export const hasSecretValue = ({ name, value, needsValue }: Pair) =>
  !!needsValue || (!!value && (!name || isSecret(name)) && !/^\$\{cauldron:[\w.-]+\}$/.test(value));

export function runDraft(options: RunOptions): RunOptions {
  return { ...options, environment: options.environment.map((pair) => hasSecretValue(pair) ? { name: pair.name, value: '', needsValue: true } : pair) };
}

export function formOptions(image: string | undefined, saved?: RunOptions): RunOptions {
  const command = image && isCommand(image);
  if (saved) return { ...emptyRun(image), ...saved, ...(command && { commandOrigin: true }) };
  // The first page also takes whole commands.
  try {
    if (image && command) return { ...fromCommand(image), commandOrigin: true };
  } catch {
    // Then it stays what it is, and the field says what is wrong with it.
  }
  return emptyRun(image);
}

const envPair = (text: string): Pair => text.includes('=') ? pairOf(text) : { name: text, value: '', nameOnly: true };
const envText = ({ name, value, nameOnly }: Pair) => nameOnly && !value ? name : `${name}=${value}`;

// The engine resolves ~ using the container's passwd file and checks the grant at start.
const FILES = 'cauldron.files';
const homePath = (path: string) => /^(?:\/root|~)\/[^/]/.test(path) && !/(^|\/)\.{1,2}(\/|$)|\/\/|[\0\r\n]/.test(path);
const fileTarget = (target: string) => /^(?:~)?\/[^/]/.test(target) && !/(^|\/)\.{1,2}(\/|$)|\/\/|[\0\r\n]/.test(target);

export function labelsOf({ volumes, labels }: RunOptions): Pair[] {
  const files = volumes.filter((row) => row.home).map(({ source, target, readOnly }) => ({ name: source, to: target, write: !readOnly }));
  if (!files.length) return labels;
  return [...labels, { name: FILES, value: JSON.stringify(files) }];
}

function homeRows(text: string | undefined): RunOptions['volumes'] {
  if (!text) return [];
  let files: unknown;
  try {
    files = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(files)) return [];
  const rows: RunOptions['volumes'] = [];
  for (const file of files) {
    const source = file?.name;
    const target = file?.to ?? source;
    if (typeof source !== 'string' || !homePath(source) || typeof target !== 'string' || !fileTarget(target)) return [];
    if (file.write !== undefined && typeof file.write !== 'boolean') return [];
    rows.push({ source, target, readOnly: file.write !== true, home: true });
  }
  return rows;
}

/** `NAME=value`, or only the name. */
function pairOf(text: string): Pair {
  const at = text.indexOf('=');
  return at < 0 ? { name: text, value: '' } : { name: text.slice(0, at), value: text.slice(at + 1) };
}

export const emptyRun = (image = ''): RunOptions => ({
  image,
  name: '',
  command: '',
  ports: [],
  volumes: [],
  environment: [],
  network: '',
  restart: '',
  remove: false,
  terminal: false,
  entrypoint: '',
  user: '',
  workingDir: '',
  hostname: '',
  memory: '',
  cpus: '',
  init: false,
  labels: [],
  platform: '',
});

// The command

const SAFE = /^[\w@%+=:,./-]+$/;

/** For a shell. Most texts do not need quotes. */
export const quote = (text: string): string => (SAFE.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

const portText = ({ outside, inside }: RunOptions['ports'][number]) => (outside ? `${outside}:${inside}` : inside);
const volumeText = ({ source, target, readOnly }: RunOptions['volumes'][number]) => `${source ? `${source}:` : ''}${target}${readOnly ? ':ro' : ''}`;

/** The name of the volume, and what is wanted from it. */
function partOf(source: string): [name: string, path: string] {
  const at = source.indexOf('/');
  return at < 1 ? [source, ''] : [source.slice(0, at), source.slice(at + 1)];
}

function volumeOption(volume: RunOptions['volumes'][number]): string {
  const { source, target, readOnly } = volume;
  const [name, path] = partOf(source);
  if (!path) return `-v ${quote(volumeText(volume))}`;
  // `-v` has no way to say this.
  const fields = ['type=volume', `src=${name}`, `dst=${target}`, `volume-subpath=${path}`, ...(readOnly ? ['readonly'] : [])];
  return `--mount ${quote(fields.map((field) => (/[",]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field)).join(','))}`;
}

/** Whether somebody means a whole command, and not the name of an image. */
export const isCommand = (text: string): boolean => /^\s*(\$\s+)?(sudo\s+)?(docker|cauldron|podman)\s/.test(text);

/** Published ports normally get a row. Explicit -d wins even with -it. */
export function inTerminal(options: RunOptions): boolean {
  return !options.createOnly && !runsDetached(options) && (!!options.attach || options.terminal || options.ports.length === 0);
}

const runsDetached = ({ detached, terminal }: RunOptions) => detached ?? !terminal;

function terminalOptions(interactive = false, tty = false): Pick<RunOptions, 'terminal' | 'terminalFlag'> {
  if (interactive === tty) return { terminal: interactive };
  return { terminal: true, terminalFlag: interactive ? 'i' : 't' };
}

export function terminalConfig(options: RunOptions) {
  const { terminal, terminalFlag, attach } = options;
  const input = terminal && terminalFlag !== 't';
  const connected = !!options.createOnly || inTerminal(options);
  const AttachStdin = connected && (attach?.stdin ?? input);
  return {
    ...(terminal && terminalFlag !== 'i' && { Tty: true }),
    ...(input && { OpenStdin: true }),
    ...((terminal || attach || connected || options.stdinOnce !== undefined) && {
      AttachStdin,
      AttachStdout: connected && (attach?.stdout ?? true),
      AttachStderr: connected && (attach?.stderr ?? true),
      StdinOnce: options.stdinOnce ?? (input && AttachStdin),
    }),
  };
}

/** The CLI always attaches stdin once with -i unless detached. */
function missingStreamFlags({ OpenStdin, AttachStdin, AttachStdout, AttachStderr, StdinOnce }: ReturnType<typeof terminalConfig>): string[] {
  const input = !!OpenStdin && !(AttachStdin === false && AttachStdout === false && AttachStderr === false);
  return [
    ...(input && AttachStdin === false ? ['--attach'] : []),
    ...(StdinOnce !== undefined && StdinOnce !== input ? ['StdinOnce'] : []),
  ];
}

function attachFlags(options: RunOptions): string[] {
  const { attach, terminal, terminalFlag, ports } = options;
  if (!attach || (!options.createOnly && runsDetached(options))) return [];
  const input = terminal && terminalFlag !== 't';
  if (attach.stdout && attach.stderr && (input || !attach.stdin) && (terminal || !ports.length)) return [];
  return [
    ...(attach.stdin && (!input || (!attach.stdout && !attach.stderr)) ? ['-a stdin'] : []),
    ...(attach.stdout ? ['-a stdout'] : []),
    ...(attach.stderr ? ['-a stderr'] : []),
  ];
}

/** The command that does the same, as parts that stay together: an option and its value, or the image and its command. */
function commandParts(options: RunOptions, program: 'cauldron' | 'docker' = 'cauldron'): string[] {
  const { image, command, ports, volumes, environment, network, restart, remove, terminal, entrypoint, user, workingDir, hostname, memory, cpus, init, platform } = options;
  const option = (flag: string, value: string) => (value ? [`${flag} ${quote(value)}`] : []);
  // While somebody still writes a command into the field for the image, there is none.
  const name = image && !isCommand(image) ? quote(image) : 'IMAGE';
  const verb = options.createOnly ? 'create' : 'run';
  const flags = (!options.createOnly && runsDetached(options) ? 'd' : '') + (terminal ? options.terminalFlag ?? 'it' : '');
  return [
    `${program} ${verb}${flags ? ' -' + flags : ''}${remove ? ' --rm' : ''}${init ? ' --init' : ''}`,
    ...attachFlags(options),
    ...option('--pull', options.pull ?? ''),
    ...option('--name', options.name),
    ...ports.filter(({ inside }) => inside).flatMap((port) => option('-p', portText(port))),
    ...volumes.filter(({ target, home }) => target && !home).map(volumeOption),
    ...environment.filter(({ name }) => name).flatMap((pair) => option('-e', envText(pair))),
    ...option('--network', network),
    ...option('--restart', restart),
    ...option('--entrypoint', entrypoint),
    ...option('--user', user),
    ...option('--workdir', workingDir),
    ...option('--hostname', hostname),
    ...option('--memory', memory),
    ...option('--cpus', cpus),
    ...labelsOf(options).filter(({ name }) => name).flatMap(({ name, value }) => option('--label', `${name}=${value}`)),
    ...option('--platform', platform),
    `${name}${command.trim() ? ` ${command.trim()}` : ''}`,
  ];
}

/** Editing or running a partial command would change how the container handles input. */
export function commandText(options: RunOptions, width = 90, program?: 'cauldron' | 'docker'): string | undefined {
  if (missingStreamFlags(terminalConfig(options)).length) return undefined;
  const parts = commandParts(options, program);
  const line = parts.join(' ');
  return line.length <= width ? line : parts.join(' \\\n  ');
}

const SHORT: Record<string, string> = { d: 'detach', i: 'interactive', t: 'tty', a: 'attach', p: 'publish', v: 'volume', e: 'env', u: 'user', w: 'workdir', h: 'hostname', m: 'memory', l: 'label' };
const SWITCHES = new Set(['detach', 'interactive', 'tty', 'rm', 'init']);

/** Reads a run or create command. Throws with an explanation if it cannot. */
export function fromCommand(text: string): RunOptions {
  const words = splitCommand(text.replace(/\\\r?\n/g, ' ').trim().replace(/^(\$\s+)?(sudo\s+)?/, ''));
  if (/^(docker|cauldron|podman)$/.test(words[0] ?? '')) words.shift();
  if (words[0] === 'container') words.shift();
  const kind = words.shift();
  if (kind !== 'run' && kind !== 'create') throw new Error('This is not a command that runs an image, such as "docker run nginx"');
  const options = emptyRun();
  const switches = { detach: false, interactive: false, tty: false };
  for (let word = words[0]; word && /^-./.test(word); word = words[0]) {
    words.shift();
    if (word === '--') break;
    for (const [flag, value] of flagsIn(word, words)) {
      if (flag === 'detach' || flag === 'interactive' || flag === 'tty') switches[flag] = switchValue(flag, value);
      else apply(options, flag, value);
    }
  }
  const { detach, interactive, tty } = switches;
  if (options.attach && detach) throw new Error('--attach conflicts with --detach.');
  if (options.attach && interactive) options.attach.stdin = true;
  Object.assign(options, terminalOptions(interactive, tty));
  if (kind === 'create') options.createOnly = true;
  else if (detach !== runsDetached(options)) options.detached = detach;
  options.image = words.shift() ?? '';
  if (!options.image) throw new Error('The command has no image');
  options.command = words.map(quote).join(' ');
  return options;
}

/** Whether this is a whole command, with nothing left to ask about. */
export function isReady(text: string): boolean {
  try {
    return Object.keys(problemsIn(fromCommand(text))).length === 0;
  } catch {
    return false;
  }
}

/** `-it`, `-p8080:80`, `-p 8080:80`, `--publish 8080:80` and `--publish=8080:80`. */
function* flagsIn(word: string, words: string[]): Generator<[flag: string, value: string]> {
  const next = (flag: string) => {
    const value = words.shift();
    if (value === undefined) throw new Error(`${flag} has no value`);
    return value;
  };
  if (word.startsWith('--')) {
    const at = word.indexOf('=');
    const flag = word.slice(2, at < 0 ? undefined : at);
    if (at >= 0) yield [flag, word.slice(at + 1)];
    else yield [flag, SWITCHES.has(flag) || flag === 'publish-all' ? 'true' : next(word)];
    return;
  }
  for (let i = 1; i < word.length; i++) {
    const flag = SHORT[word[i]!];
    if (!flag) throw new Error(`-${word[i]} is not supported here`);
    if (SWITCHES.has(flag) && word[i + 1] === '=') return yield [flag, word.slice(i + 2)];
    if (SWITCHES.has(flag)) yield [flag, 'true'];
    else return yield [flag, word.slice(i + 1).replace(/^=/, '') || next(`-${word[i]}`)];
  }
}

function switchValue(flag: string, value: string): boolean {
  if (/^(1|t|T|true|True|TRUE)$/.test(value)) return true;
  if (/^(0|f|F|false|False|FALSE)$/.test(value)) return false;
  throw new Error(`Invalid --${flag} value`);
}

function apply(options: RunOptions, flag: string, value: string): void {
  switch (flag) {
    case 'attach': {
      const stream = value.toLowerCase();
      if (stream !== 'stdin' && stream !== 'stdout' && stream !== 'stderr') throw new Error('Invalid --attach stream.');
      options.attach ??= { stdin: false, stdout: false, stderr: false };
      options.attach[stream] = true;
      return;
    }
    case 'rm':
      options.remove = switchValue(flag, value);
      return;
    case 'init':
      options.init = switchValue(flag, value);
      return;
    case 'publish': {
      const at = value.lastIndexOf(':');
      options.ports.push({ outside: value.slice(0, Math.max(0, at)), inside: value.slice(at + 1) });
      return;
    }
    case 'volume': {
      const parts = value.split(':');
      const mode = parts.length > 2 ? parts.pop()! : '';
      const target = parts.pop()!;
      const source = parts.join(':');
      if (partOf(source)[1] && !source.startsWith('.')) throw new Error(`${source} is not the name of a volume. For a part of one, use --mount with volume-subpath`);
      options.volumes.push({ source, target, readOnly: mode.split(',').includes('ro') });
      return;
    }
    case 'mount':
      options.volumes.push(mountOf(value));
      return;
    case 'env':
      options.environment.push(envPair(value));
      return;
    case 'label': {
      const label = pairOf(value);
      const files = label.name === FILES ? homeRows(label.value) : [];
      if (files.length) options.volumes.push(...files);
      else options.labels.push(label);
      return;
    }
    case 'net':
    case 'network':
      options.network = value;
      return;
    case 'workdir':
      options.workingDir = value;
      return;
    case 'name':
    case 'restart':
    case 'entrypoint':
    case 'user':
    case 'hostname':
    case 'memory':
    case 'cpus':
    case 'platform':
      options[flag] = value;
      return;
    case 'pull':
      if (value !== 'always' && value !== 'missing' && value !== 'never') throw new Error('Invalid --pull policy');
      options.pull = value;
      return;
  }
  throw new Error(`--${flag} is not supported here. Use the terminal for it`);
}

/** `type=volume,src=data,dst=/data`. What has a comma in it is in quotes. */
function mountOf(text: string): RunOptions['volumes'][number] {
  let [name, path, target, readOnly] = ['', '', '', false];
  for (const [, quoted, plain] of text.matchAll(/(?:"((?:[^"]|"")*)"|([^,]+))(?:,|$)/g)) {
    const field = quoted?.replace(/""/g, '"') ?? plain!;
    const { name: key, value } = pairOf(field);
    if (key === 'src' || key === 'source') name = value;
    else if (key === 'dst' || key === 'target' || key === 'destination') target = value;
    else if (key === 'volume-subpath') path = value;
    else if (key === 'readonly' || key === 'ro') readOnly = !/^(false|0)$/.test(value);
    else if (field !== 'type=volume') throw new Error(`A mount with ${field} is not supported here`);
  }
  return { source: path ? `${name}/${path}` : name, target, readOnly };
}

// The request

/** What there is at paths of the PC: the engine itself, and the insides of volumes. */
const ON_PC = /^\/var\/(run\/docker\.sock$|lib\/docker\/volumes\/.)/;

/** What is wrong with a field, by its name. For a list, the name has the number of the row: `ports.0`. */
export type Problems = Record<string, string>;

export function problemsIn(options: RunOptions): Problems {
  const problems: Problems = {};
  const image = options.image.trim();
  if (!image) problems.image = 'Enter the name of an image';
  else if (isCommand(image)) check(problems, 'image', () => fromCommand(image));
  else if (!/^[\w.:/@-]+$/.test(image)) problems.image = 'This is not the name of an image';
  if (options.name && !/^[a-zA-Z0-9][\w.-]+$/.test(options.name)) problems.name = 'A name has at least two letters or digits, and can also contain . _ and -';
  options.ports.forEach((port, i) => {
    if (!port.inside && port.outside) problems[`ports.${i}`] = 'Which port of the container?';
    else if (port.inside) check(problems, `ports.${i}`, () => parsePorts(portText(port)), 'Ports look like 8080 and 80');
  });
  const targets = new Set<string>();
  options.volumes.forEach(({ source, target, home }, i) => {
    if (target && targets.has(target)) problems[`volumes.${i}`] = 'Duplicate mount path';
    targets.add(target);
    if (home) {
      if (!homePath(source)) problems[`volumes.${i}`] = 'Invalid home path';
      else if (!fileTarget(target)) problems[`volumes.${i}`] = 'Invalid mount path';
      return;
    }
    const [name, path] = partOf(source);
    const isOnPc = ON_PC.test(source);
    if (/^[/.~]/.test(source) && !isOnPc) problems[`volumes.${i}`] = 'There are no folders of the PC here. Enter the name of a volume';
    else if (name && !isOnPc && !/^[a-zA-Z0-9][\w.-]*$/.test(name)) problems[`volumes.${i}`] = 'The name of a volume can contain letters, digits, . _ and -';
    else if (source !== name && !isOnPc && /^$|^\/|(^|\/)\.\.(\/|$)/.test(path)) problems[`volumes.${i}`] = 'A file or folder in a volume looks like data/config.json';
    else if (target ? !target.startsWith('/') : source) problems[`volumes.${i}`] = 'The path in the container starts with /';
  });
  const names = new Set<string>();
  options.environment.forEach(({ name, value, needsValue }, i) => {
    if (needsValue) problems[`environment.${i}`] = 'Value required';
    if (!name && value) problems[`environment.${i}`] = 'Variable name required';
    if (/[=\0\r\n]/.test(name)) problems[`environment.${i}`] = 'Invalid variable name';
    if (name && names.has(name)) problems[`environment.${i}`] = 'Duplicate variable';
    names.add(name);
  });
  if (options.volumes.some((row) => row.home)) {
    options.labels.forEach(({ name }, i) => {
      if (name === FILES) problems[`labels.${i}`] = 'Duplicate bind mounts';
    });
  }
  if (options.restart && !/^(no|always|unless-stopped|on-failure(:\d+)?)$/.test(options.restart)) problems.restart = 'Use always, unless-stopped or on-failure';
  if (options.restart && options.restart !== 'no' && options.remove) problems.restart = 'A container that is removed when it ends cannot start again';
  if (options.memory) check(problems, 'memory', () => bytesOf(options.memory));
  if (options.cpus && !(Number(options.cpus) > 0)) problems.cpus = 'A number such as 0.5 or 2';
  check(problems, 'command', () => splitCommand(options.command));
  return problems;
}

function check(problems: Problems, field: string, parse: () => unknown, text?: string): void {
  try {
    parse();
  } catch (error) {
    problems[field] = text ?? (error as Error).message;
  }
}

/** `512m`, `1.5g` or `64000000`. */
function bytesOf(text: string): number {
  const [, value, unit = 'b'] = /^(\d+(?:\.\d+)?)\s*([bkmg])?i?b?$/i.exec(text.trim()) ?? [];
  if (!value) throw new Error('Memory looks like 512m or 1.5g');
  return Math.floor(Number(value) * 1024 ** 'bkmg'.indexOf(unit.toLowerCase()));
}

/** Expects options without problems. */
export function toRequest(options: RunOptions): { name?: string; platform?: string } & CreateContainerOptions {
  if (options.volumes.some((row) => row.home) && options.labels.some(({ name }) => name === FILES)) throw new Error('Duplicate bind mounts.');
  const pairs = (list: Pair[]) => list.filter(({ name }) => name);
  const ports = parsePorts(options.ports.filter(({ inside }) => inside).map(portText).join(' '));
  const [policy, retries] = options.restart.split(':');
  const command = splitCommand(options.command);
  const text = <T>(value: string, read: (value: string) => T) => (value.trim() ? read(value.trim()) : undefined);
  const mounts = options.volumes.filter(({ target, home }) => target && !home);
  const isOnPc = ({ source }: RunOptions['volumes'][number]) => source.startsWith('/');
  return withoutEmpty({
    name: text(options.name, String),
    platform: text(options.platform, String),
    Image: options.image.trim(),
    Cmd: command.length ? command : undefined,
    Entrypoint: text(options.entrypoint, splitCommand),
    Env: pairs(options.environment).map(envText),
    Labels: Object.fromEntries(pairs(labelsOf(options)).map(({ name, value }) => [name, value])),
    User: text(options.user, String),
    WorkingDir: text(options.workingDir, String),
    Hostname: text(options.hostname, String),
    ...terminalConfig(options),
    ExposedPorts: Object.fromEntries(Object.keys(ports).map((port) => [port, {}])),
    HostConfig: withoutEmpty({
      PortBindings: ports,
      Binds: mounts.filter(isOnPc).map(volumeText),
      Mounts: mounts.filter((volume) => !isOnPc(volume)).map(({ source, target, readOnly }) => {
        const [name, path] = partOf(source);
        return withoutEmpty({ Type: 'volume' as const, Source: name || undefined, Target: target, ReadOnly: readOnly || undefined, VolumeOptions: path ? { Subpath: path } : undefined });
      }),
      NetworkMode: text(options.network, String),
      RestartPolicy: policy && policy !== 'no' ? withoutEmpty({ Name: policy as 'always', MaximumRetryCount: retries ? Number(retries) : undefined }) : undefined,
      AutoRemove: options.remove || undefined,
      Memory: text(options.memory, bytesOf),
      NanoCpus: text(options.cpus, (cpus) => Math.round(Number(cpus) * 1e9)),
      Init: options.init || undefined,
    }),
  });
}

/** The part that a container can get while it stays the same one. */
export const toChange = (values: Pick<RunOptions, 'environment' | 'ports'>): { Env: string[]; PortBindings: NonNullable<HostConfig['PortBindings']> } => {
  const { Env = [], HostConfig } = toRequest({ ...emptyRun(), ...values });
  return { Env, PortBindings: HostConfig?.PortBindings ?? {} };
};

function withoutEmpty<T extends object>(object: T): T {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && !(typeof value === 'object' && value !== null && Object.keys(value).length === 0))) as T;
}

// From a container

/** The options that make another container like this one. What comes from the image is left out. */
export function fromContainer(details: ContainerDetails, image: ImageDetails | undefined): RunOptions {
  const { Id, Name, Config, HostConfig, Mounts } = details;
  const own = image?.Config ?? {};
  const differs = (value: string[] | undefined, inherited: string[] | undefined) => (value?.length && JSON.stringify(value) !== JSON.stringify(inherited ?? []) ? value.map(quote).join(' ') : '');
  const nameless = ({ Type, Name = '' }: MountPoint) => Type === 'volume' && /^[0-9a-f]{64}$/.test(Name);
  const home = homeRows(Config.Labels?.[FILES]);
  // Inspect also lists active grants as resolved binds. Copy only their references.
  const given = ({ Type, Source, Destination }: MountPoint) => Type === 'bind' && home.some(({ source, target }) =>
    source.replace(/^~/, '/root') === Source && (target === Destination || (target.startsWith('~/') && Destination.endsWith(target.slice(1)))));
  const policy = HostConfig.RestartPolicy;
  const { NetworkMode: network = '', Memory: memory = 0, NanoCpus: cpus = 0 } = HostConfig;
  // A detached run clears all three streams. Incomplete inspect data keeps the form default.
  const { AttachStdin: stdin, AttachStdout: stdout, AttachStderr: stderr, StdinOnce } = Config;
  return {
    ...emptyRun(Config.Image),
    name: Name.replace(/^\//, ''),
    command: differs(Config.Cmd, own.Cmd),
    entrypoint: differs(Config.Entrypoint, own.Entrypoint),
    ports: Object.entries(HostConfig.PortBindings ?? {}).flatMap(([inside, bindings]) =>
      (bindings ?? []).map(({ HostIp, HostPort = '' }) => ({ outside: HostIp && HostIp !== '127.0.0.1' ? `${HostIp}:${HostPort}` : HostPort, inside: inside.replace(/\/tcp$/, '') })),
    ),
    volumes: [...Mounts.filter((mount) => mount.Type !== 'tmpfs' && !given(mount) && !(nameless(mount) && mount.Destination in (own.Volumes ?? {}))).map((mount) => ({
      source: nameless(mount) ? '' : sourceOf(mount, details),
      target: mount.Destination,
      readOnly: !mount.RW,
    })), ...home],
    // Only a typed -e NAME should grant access to a new container.
    environment: (Config.Env ?? []).filter((text) => !own.Env?.includes(text)).map((text) =>
      text.includes('=') ? pairOf(text) : { name: text, value: homeReference(text) }),
    labels: Object.entries(Config.Labels ?? {}).filter(([name, value]) => own.Labels?.[name] !== value && !/^(com\.docker\.compose|cauldron)\./.test(name)).map(([name, value]) => ({ name, value })),
    network: network === 'default' || network === 'bridge' ? '' : network,
    restart: !policy?.Name || policy.Name === 'no' ? '' : policy.MaximumRetryCount ? `${policy.Name}:${policy.MaximumRetryCount}` : policy.Name,
    remove: !!HostConfig.AutoRemove,
    ...terminalOptions(Config.OpenStdin, Config.Tty),
    ...(typeof stdin === 'boolean' && typeof stdout === 'boolean' && typeof stderr === 'boolean' && {
      attach: { stdin, stdout, stderr }, detached: !(stdin || stdout || stderr),
    }),
    ...(typeof StdinOnce === 'boolean' && { stdinOnce: StdinOnce }),
    user: Config.User && Config.User !== own.User ? Config.User : '',
    // An image without a folder begins in the first one, and wci says so.
    workingDir: (Config.WorkingDir || '/') !== (own.WorkingDir || '/') ? Config.WorkingDir! : '',
    hostname: Config.Hostname && !Id.startsWith(Config.Hostname) ? Config.Hostname : '',
    memory: memory ? shortBytes(memory) : '',
    cpus: cpus ? String(cpus / 1e9) : '',
    init: !!HostConfig.Init,
  };
}

/** For example `data`, or `data/config.json` if the container has only this file of the volume. Docker lists that in another place, or in the path of the volume if somebody has mounted it by that, as Compose does with secrets. */
export function sourceOf({ Type, Name = '', Source, Destination }: MountPoint, { HostConfig }: ContainerDetails): string {
  if (Type !== 'volume') return Source;
  const wanted = HostConfig.Mounts?.find(({ Target }) => Target === Destination);
  const path = (wanted?.Type === 'volume' && wanted.VolumeOptions?.Subpath) || /^\/var\/lib\/docker\/volumes\/[^/]+\/_data\/(.+)$/.exec(Source ?? '')?.[1];
  return path ? `${Name}/${path}` : Name;
}

/** What `fromContainer` does not know about: the options of `docker run` that are missing in its command. */
export function leftOut({ Id, Name, Config, HostConfig, Mounts, NetworkSettings }: ContainerDetails, image: ImageDetails | undefined): string[] {
  const own = image?.Config ?? {};
  const networks = Object.values(NetworkSettings.Networks ?? {});
  const differs = <T>(value: T | undefined, inherited: T | undefined) => value !== undefined && JSON.stringify(value) !== JSON.stringify(inherited);
  // The types only have what Cauldron's engine can do. A real Docker has more.
  const all = HostConfig as Record<string, unknown>;
  const isSet = (field: string) => !!all[field] && Object.keys(Object(all[field])).length > 0;
  const missing: [option: string, isMissing: boolean][] = [
    ['--health-cmd', differs(Config.Healthcheck, own.Healthcheck)],
    ['--network-alias', networks.some(({ Aliases }) => Aliases?.some((alias) => !Id.startsWith(alias) && `/${alias}` !== Name))],
    ['--network', networks.length > 1],
    ['--add-host', isSet('ExtraHosts')],
    ['--tmpfs', isSet('Tmpfs') || Mounts.some(({ Type }) => Type === 'tmpfs')],
    ['--stop-signal', differs(Config.StopSignal, own.StopSignal)],
    ['--stop-timeout', Config.StopTimeout !== undefined],
    ['--cap-add', isSet('CapAdd')],
    ['--cap-drop', isSet('CapDrop')],
    ['--device', isSet('Devices')],
    ['--security-opt', isSet('SecurityOpt')],
    ['--sysctl', isSet('Sysctls')],
    ['--ulimit', isSet('Ulimits')],
    ['--dns', isSet('Dns')],
    ['--privileged', all.Privileged === true],
    ['--read-only', all.ReadonlyRootfs === true],
  ];
  return [...missingStreamFlags(Config), ...missing.filter(([, isMissing]) => isMissing).map(([option]) => option)];
}

function shortBytes(value: number): string {
  const unit = ['g', 'm', 'k'].findIndex((_, i) => value % 1024 ** (3 - i) === 0);
  return unit < 0 ? String(value) : `${value / 1024 ** (3 - unit)}${'gmk'[unit]}`;
}
