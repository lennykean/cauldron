// What running an image means if nobody says anything else about it. All of this is in the image's own configuration.
// Nothing here knows an image by its name.

import type { ContainerDetails, ContainerSummary, ImageLook, Run, RunOrder } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { bytes } from './format.ts';
import { emptyRun, fromCommand, inTerminal, toRequest, type RunOptions } from './run-options.ts';

/** What a new container has to get along with. */
export interface Around {
  containers: readonly ContainerSummary[];
  /** By ID. What does not run has its ports and volumes only here. */
  details: ReadonlyMap<string, ContainerDetails>;
  runs: readonly Run[];
  /** The names of all volumes. */
  volumes: readonly string[];
  /** The variables that images have asked for before. */
  asked: Readonly<Record<string, string[]>>;
  /** Of volumes: the passwords that Cauldron has made up for what is in them. */
  passwords?: Passwords;
}

export type Passwords = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** The names of variables that nobody has chosen a value for. The engine keeps their values with the volumes. */
export const MADE_UP = 'cauldron.made-up';

export interface Plan {
  options: RunOptions;
  /** A volume that is there already, with the data of an earlier container. */
  reused: string | undefined;
  /** What somebody has to set before it starts. */
  asks: string[];
  /** Somebody wants to see its terminal, and not a row in the list. */
  isInTerminal: boolean;
}

export function planOf(image: string, { config, name: fullName }: Pick<ImageLook, 'config' | 'name'>, around: Around): Plan {
  const ports = Object.keys(config.ExposedPorts ?? {}).sort((a, b) => parseInt(a) - parseInt(b));
  const name = freeName(image, around);
  const volumes = volumesFor(name, Object.keys(config.Volumes ?? {}), around);
  const reused = volumes.find(({ source }) => around.volumes.includes(source))?.source;
  const isSet = new Set((config.Env ?? []).filter((text) => !text.endsWith('=')).map((text) => text.split('=')[0]));
  // The data was made with these, and nobody else knows them.
  const environment = Object.entries((reused !== undefined && around.passwords?.[reused]) || {}).map(([name, value]) => ({ name, value }));
  const options = { ...emptyRun(image), volumes, environment };
  // Without a port, nobody could reach it in the background.
  if (ports.length === 0) return { options: { ...options, terminal: true, remove: true }, reused, asks: [], isInTerminal: true };
  return {
    options: { ...options, name, ports: portsFor(ports, around) },
    reused,
    // They are often about the first start only, and then the data has them already.
    asks: reused ? [] : (around.asked[withoutTag(fullName)] ?? around.asked[withoutTag(image)] ?? []).filter((name) => !isSet.has(name)),
    isInTerminal: false,
  };
}

const withoutTag = (image: string): string => image.replace(/@.*$/, '').replace(/:[\w.-]+$/, '');

/**
 * For `RunStore.start`. Whoever closes the tab has not stopped anything. A command means what it means to Docker, which
 * has `--restart` for this.
 */
export function orderOf({ options, asks, madeUp = [], isCommand = false }: Pick<Plan, 'options' | 'asks'> & { madeUp?: string[]; isCommand?: boolean }): RunOrder {
  const { name, platform, ...settings } = toRequest(options);
  if (madeUp.length > 0) settings.Labels = { ...settings.Labels, [MADE_UP]: madeUp.join() };
  return { name: name!, ...(platform && { platform }), settings, ...(asks.length > 0 && { asks }), ...(!isCommand && { comesBack: true }) };
}

/** `postgres`, `postgres-2` and so on. */
export function freeName(image: string, { containers, runs }: Pick<Around, 'containers' | 'runs'>): string {
  const taken = new Set([...containers.map(nameOf), ...runs.map(({ row }) => row.name)]);
  const last = withoutTag(image).split('/').at(-1)!.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-');
  const base = /^[a-z0-9][\w.-]+$/.test(last) ? last : 'container';
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    if (!taken.has(name)) return name;
  }
}

/** `postgres-data`, and with the last part of their path if there are more. */
function volumesFor(name: string, paths: string[], { containers, details }: Around): RunOptions['volumes'] {
  const used = new Set(containers.flatMap(({ Id }) => details.get(Id)?.Mounts.flatMap(({ Type, Name }) => (Type === 'volume' && Name ? Name : [])) ?? []));
  const given = new Set<string>();
  return paths.map((target, i) => {
    const base = `${name}-${i === 0 ? 'data' : target.split('/').filter(Boolean).at(-1)?.replace(/[^\w.-]+/g, '-') || 'data'}`;
    let source = base;
    // Two containers with the same data would damage it.
    for (let n = 2; used.has(source) || given.has(source); n++) source = `${base}-${n}`;
    given.add(source);
    return { source, target, readOnly: false };
  });
}

/** The usual ports of websites belong to the system on many PCs. */
const USUAL: Record<number, number> = { 80: 8080, 443: 8443 };
const usual = (port: number): number => USUAL[port] ?? port;

function portsFor(ports: string[], around: Around): RunOptions['ports'] {
  const taken = takenPorts(around);
  return ports.flatMap(portsOf).map(({ port, protocol }) => {
    const outside = firstFree(usual(port), protocol, taken);
    taken.set(`${outside}/${protocol}`, '');
    return { outside: String(outside), inside: protocol === 'tcp' ? String(port) : `${port}/${protocol}` };
  });
}

/** More would not help anybody. Some images name the ten thousand ports of a media server. */
const MOST_PORTS = 16;

/** `8080/tcp`, and also `10000-10100/udp`. */
function portsOf(text: string): { port: number; protocol: string }[] {
  const [range = '', protocol = 'tcp'] = text.split('/');
  const [first = 0, last = first] = range.split('-').map(Number);
  return Array.from({ length: Math.min(MOST_PORTS, last - first + 1) }, (_, i) => ({ port: first + i, protocol }));
}

type Bindings = Record<string, { HostPort?: string }[] | null | undefined>;

/** `5432/tcp`, and the name of the container that has it. One that is stopped wants it back later. */
export function takenPorts({ containers, details, runs }: Pick<Around, 'containers' | 'details' | 'runs'>): Map<string, string> {
  const taken = new Map<string, string>();
  const add = (name: string, bindings: Bindings = {}) => {
    for (const [inside, places] of Object.entries(bindings)) {
      for (const { HostPort } of places ?? []) if (Number(HostPort)) taken.set(`${HostPort}/${inside.split('/')[1] ?? 'tcp'}`, name);
    }
  };
  for (const { row, settings } of runs) add(row.name, settings.HostConfig?.PortBindings);
  for (const container of containers) {
    add(nameOf(container), details.get(container.Id)?.HostConfig.PortBindings);
    for (const { PublicPort, Type } of container.Ports ?? []) if (PublicPort) taken.set(`${PublicPort}/${Type}`, nameOf(container));
  }
  return taken;
}

/** The first number from `port` on that nobody has. */
function firstFree(port: number, protocol: string, taken: ReadonlyMap<string, string>): number {
  let free = port;
  while (taken.has(`${free}/${protocol}`)) free++;
  return free;
}

export interface PortInTheWay {
  port: number;
  /** The container that has it now. */
  owner: string;
  free: number;
  /** What to write instead of `outside`. */
  instead: string;
}

/** Ports that somebody has chosen, and that another container has at this moment. One that is off does not count: it only fails when it starts. */
export function portsInTheWay(ports: RunOptions['ports'], containers: Around['containers']): PortInTheWay[] {
  const taken = takenPorts({ containers: containers.filter(({ State }) => State === 'running'), details: new Map(), runs: [] });
  return ports.flatMap(({ outside, inside }) => {
    const [, before = '', number = ''] = /^(.*:)?(\d+)$/.exec(outside) ?? [];
    const protocol = inside.split('/')[1] ?? 'tcp';
    const owner = taken.get(`${number}/${protocol}`);
    if (!owner) return [];
    const free = firstFree(Number(number), protocol, taken);
    taken.set(`${free}/${protocol}`, '');
    return [{ port: Number(number), owner, free, instead: `${before}${free}` }];
  });
}

/** The same command with other ports. Undefined if they are written in a way that this does not find. */
export function withFreePorts(command: string, taken: readonly PortInTheWay[]): string | undefined {
  let changed = command;
  for (const { port, free } of taken) {
    changed = changed.replace(new RegExp(`((?:\\s-[a-zA-Z]*p|\\s--publish)[\\s=]*["']?(?:[\\d.]+:|\\[[^\\]]*\\]:)?)${port}(?=:)`), `$1${free}`);
  }
  const wanted = fromCommand(command).ports.map((port) => taken.find((it) => port.outside.split(':').at(-1) === String(it.port))?.instead ?? port.outside);
  return fromCommand(changed).ports.map(({ outside }) => outside).join() === wanted.join() ? changed : undefined;
}

/** Why a port is not at its usual number: `8080 taken by web`. */
export function whyMoved({ outside, inside }: RunOptions['ports'][number], around: Pick<Around, 'containers' | 'details' | 'runs'>): string | undefined {
  const [port = '', protocol = 'tcp'] = inside.split('/');
  const wanted = usual(Number(port));
  if (String(wanted) === outside) return undefined;
  const owner = takenPorts(around).get(`${wanted}/${protocol}`);
  return owner ? `${wanted} taken by ${owner}` : undefined;
}

/** Behind `Run postgres`: `localhost:5432, data in postgres-data, 168 MB`. */
export function aboutPlan({ options: { ports, volumes }, reused, isInTerminal }: Plan, { isHere, download }: Pick<ImageLook, 'isHere' | 'download'>, around: Around): string {
  const load = isHere || download === 0 ? [] : [`${bytes(download)} download`];
  if (isInTerminal) return ['in a terminal', ...load].join(', ');
  const whys = ports.flatMap((port) => whyMoved(port, around) ?? []);
  return [
    ...(ports.length > 0 ? [`localhost:${listed(ports.map(({ outside }) => outside))}${whys.length > 0 ? ` (${whys.join(', ')})` : ''}`] : []),
    ...(volumes[0] ? [reused ? `existing data in ${reused}` : `data in ${volumes[0].source}`] : []),
    ...load,
  ].join(', ');
}

/** `4369, 5984 and 9100`. Nobody reads more than three. */
function listed(numbers: string[]): string {
  const shown = numbers.length > 3 ? [...numbers.slice(0, 2), `${numbers.length - 2} more`] : numbers;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown.join('');
}

/** From a whole command, which says everything itself. Throws like `fromCommand`. */
export function planOfCommand(command: string, around: Around): Plan {
  const options = fromCommand(command);
  const isInTerminal = inTerminal(options);
  return { options: { ...options, name: options.name || (isInTerminal ? '' : freeName(options.image, around)) }, reused: undefined, asks: [], isInTerminal };
}
