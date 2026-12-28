// A Compose file that somebody wants to run, before it runs: its files, what they lack, and the ports that are taken.

import type { EnvironmentLook, LookContainer } from '@cauldron/api-client';
import type { Item } from './folder/folder.ts';
import { takenPorts, type Around } from './run-plan.ts';

export interface Stack {
  /** Undefined until somebody has said one. The file can have one, too. */
  name?: string;
  /** Where the file is from, for people: `compose.yaml from this Mac`. */
  from: string;
  /** What somebody has given: the name of a folder, or of the one file. */
  given: string;
  /** What of that folder stayed on the PC. */
  left?: { path: string; reason: string }[];
  /** All files that are here. For a project that Cauldron has already, there are none. */
  items: Item[];
  /** Reads the folder once more. False if somebody has changed their mind. */
  readAgain?(): Promise<boolean>;
  /** Cauldron has the files, and nothing of it has run. */
  project?: string;
  /** Somebody can still change the text. */
  isPasted?: boolean;
}

/** The text of a file by its path, and null if only its name is known. */
export type Texts = Readonly<Record<string, string | null>>;

export const COMPOSE = 'compose.yaml';
const CAULDRON = '.cauldron';

/** What Compose reads without being told, and which file changes something in it. */
const OVERRIDES: Record<string, string> = {
  'compose.yaml': 'compose.override.yaml',
  'compose.yml': 'compose.override.yml',
  'docker-compose.yml': 'docker-compose.override.yml',
  'docker-compose.yaml': 'docker-compose.override.yaml',
};

export const isCompose = (text: string): boolean => /^["']?services["']?:/m.test(text);

/** The place of a single file that says what to run. Undefined if it is something else. */
export const placeOfFile = (name: string, text: string): string | undefined => (name === CAULDRON ? CAULDRON : isCompose(text) ? COMPOSE : undefined);

/** Whether somebody has given only a file, and not a folder with this name. */
export const isOneFile = (given: string): boolean => given === COMPOSE || given === CAULDRON;

/** Whether a folder says by itself what to run. */
export const canRun = (items: readonly Item[]): boolean => items.some(({ path, file }) => !!file && (path in OVERRIDES || path === CAULDRON));

/** A file that is only a text. */
export const textItem = (path: string, text: string): Item => ({ path, file: new File([text], path.slice(path.lastIndexOf('/') + 1)) });

/** Puts files next to those that are there, or in their place. */
export const withItems = (items: readonly Item[], added: readonly Item[]): Item[] => {
  const paths = new Set(added.map(({ path }) => path));
  // Each folder comes before what is in it.
  return [...items.filter(({ path }) => !paths.has(path)), ...added];
};

/** Everything of a folder, as if it were in another one. */
export const below = (folder: string, items: readonly Item[]): Item[] => {
  const above = folder.split('/').map((_, i, names) => ({ path: names.slice(0, i + 1).join('/') }));
  return [...above, ...items.map((item) => ({ ...item, path: `${folder}/${item.path}` }))];
};

/** Files with settings, which other files can name. They come first, if there are too many. */
const SETTINGS = /(^|\/)(\.cauldron|[^/]*\.ya?ml|[^/]*\.env[^/]*)$/i;
/** A file of settings is never larger, and nobody wants to send a whole folder twice. */
const LARGEST = 64 * 1024;
const MOST_FILES = 400;

/** What the engine has to read to say what a folder starts. It only needs to know that the rest is there. */
export async function textsOf(items: readonly Item[]): Promise<Texts> {
  const files = items.filter(({ path, file }) => file && !path.startsWith('.git/'));
  const rank = ({ path }: Item) => (SETTINGS.test(path) ? 0 : 100) + path.split('/').length;
  const read = new Set(files.filter(({ file }) => file!.size <= LARGEST).toSorted((a, b) => rank(a) - rank(b)).slice(0, MOST_FILES));
  const texts = await Promise.all(files.map(async (item) => [item.path, read.has(item) ? await item.file!.text().catch(() => null) : null] as const));
  return Object.fromEntries(texts);
}

/** A port that something else has, so it gets the next one that is free. */
export interface Moved {
  container: string;
  was: string;
  now: string;
  /** The name of the container that has it. */
  owner: string;
}

const keyOf = (port: string, protocol: string) => `${port}/${protocol || 'tcp'}`;

/** What does not run does not have a port, and this file says itself which ones it wants. */
export function movedPorts(containers: readonly LookContainer[], around: Pick<Around, 'containers' | 'details' | 'runs'>): Moved[] {
  const taken = takenPorts({ ...around, containers: around.containers.filter(({ State }) => State === 'running') });
  const wanted = new Set(containers.flatMap(({ ports }) => ports.flatMap(({ outside, protocol }) => (outside ? keyOf(outside, protocol) : []))));
  return containers.flatMap(({ name, ports }) =>
    ports.flatMap(({ outside, protocol }) => {
      const owner = outside && /^\d+$/.test(outside) ? taken.get(keyOf(outside, protocol)) : undefined;
      if (!owner) return [];
      let now = Number(outside) + 1;
      while (taken.has(keyOf(String(now), protocol)) || wanted.has(keyOf(String(now), protocol))) now++;
      wanted.add(keyOf(String(now), protocol));
      return { container: name, was: outside!, now: String(now), owner };
    }),
  );
}

/** The file that can give these ports other numbers, or undefined if there is no place for one. */
export function overrideFor(look: EnvironmentLook, texts: Texts): string | undefined {
  const file = OVERRIDES[look.file];
  const own = Object.keys(texts).some((path) => /^(docker-)?compose\.override\.ya?ml$/.test(path));
  return own ? undefined : file;
}

/** Compose reads this next to its own file, also if somebody starts it in a terminal later. */
export function overrideText({ file, containers }: EnvironmentLook, moved: readonly Moved[]): string {
  const changed = containers.filter(({ name }) => moved.some(({ container }) => container === name));
  return [
    `# Something else had these ports when ${file} ran for the first time. Without this file, they are as they were.`,
    'services:',
    ...changed.flatMap(({ name, ports }) => [
      `  ${JSON.stringify(name)}:`,
      '    ports: !override',
      ...ports.map(({ inside, outside, hostIp, protocol }) => {
        const now = moved.find((port) => port.container === name && port.was === outside)?.now ?? outside ?? '';
        const place = hostIp ? `${hostIp.includes(':') ? `[${hostIp}]` : hostIp}:` : '';
        return `      - ${JSON.stringify(`${place}${place || now ? `${now}:` : ''}${inside}${protocol && protocol !== 'tcp' ? `/${protocol}` : ''}`)}`;
      }),
    ]),
    '',
  ].join('\n');
}

export interface Mention {
  /** The variable, or whatever else stands at the beginning of the line. */
  name: string;
  file: string;
  line: number;
}

/** Lines that send people to the old port. The program would not notice that it has another one. */
export function mentionsOf(texts: Texts, port: string): Mention[] {
  const address = port === '80' ? /\/\/(localhost|127\.0\.0\.1)(:80(?!\d)|(?![:\w.-]))/ : new RegExp(`(localhost|127\\.0\\.0\\.1):${port}(?!\\d)`);
  return Object.entries(texts).flatMap(([file, text]) =>
    text === null || !SETTINGS.test(file)
      ? []
      : text.split('\n').flatMap((line, i) => (address.test(line) && !/^\s*#/.test(line) ? { name: line.trim().replace(/^-\s*/, '').replace(/^["']/, '').split(/[:=\s]/)[0]!, file, line: i + 1 } : [])),
  );
}

/** Without a value, Compose uses an empty text. What a file demands has to be there. */
const PLAIN = /^[\w./:@%+,-]*$/;
const quoted = (value: string): string => (PLAIN.test(value) ? value : value.includes("'") || value.includes('\n') ? `"${value.replace(/[\\"$]/g, '\\$&').replaceAll('\n', '\\n')}"` : `'${value}'`);

/** The file `.env` with these variables, too. */
export function envWith(text: string, values: Readonly<Record<string, string>>): string {
  const lines = Object.entries(values).map(([name, value]) => `${name}=${quoted(value)}\n`);
  return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${lines.join('')}`;
}

/** Those that have to wait for something that is not there, by name, with what that is. `values` are of variables. */
export function waitingOf({ absent, containers }: EnvironmentLook, values: Readonly<Record<string, string>>): Map<string, string> {
  const waits = new Map<string, string>();
  for (const { kind, name, isRequired, containers: users } of absent) {
    if (!isRequired || (kind === 'variable' && values[name]?.trim())) continue;
    // Compose reads the file as a whole, so nobody can say who does not need this.
    for (const user of users.length > 0 ? users : containers.map(({ name }) => name)) if (!waits.has(user)) waits.set(user, calledPath(name));
  }
  // Whoever waits for one that waits cannot start either.
  for (const _ of containers) for (const { name, waitsFor } of containers) if (!waits.has(name)) for (const other of waitsFor) if (waits.has(other)) waits.set(name, other);
  return waits;
}

/** How people call a path of the file. The folder with everything in it has no name there. */
export const calledPath = (path: string): string => (path === '.' ? 'project folder' : path);

/** What it is called if nobody says anything else. Something else can have that name already. */
export function nameOfStack({ name, project }: Stack, look: EnvironmentLook | undefined, isTaken: (name: string) => boolean): string {
  const own = name ?? project;
  if (own !== undefined) return own;
  const base = look?.name ?? look?.containers[0]?.name ?? '';
  let free = base;
  for (let i = 2; free && isTaken(free); i++) free = `${base}-${i}`;
  return free;
}
