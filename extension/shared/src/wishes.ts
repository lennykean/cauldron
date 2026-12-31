// The field where everything new begins. It takes a Git address, a folder, an image, a template, a project or a
// command, and says what would happen while somebody types.

import type { EnvironmentSource, EnvironmentTemplate } from '@cauldron/api-client';
import { splitCommand } from './run.ts';

/** What Enter does. */
export type Wish =
  /** Makes a project, and opens it. If it does not run anything, its files and a shell are there, and nothing of it starts. */
  | { does: 'create'; from: EnvironmentSource; runs: boolean; /** What somebody has typed, if that is a name. */ name?: string }
  | { does: 'open'; project: string }
  /** Gets the files, and shows what they start. `configuration` is the file, if it is not one that Compose finds by itself. */
  | { does: 'look'; from: EnvironmentSource; configuration?: string }
  /** An image, or a whole command such as `docker run -p 8080:80 nginx`. With `asks`, one can change everything first. */
  | { does: 'run'; image: string; asks?: boolean }
  | { does: 'search'; image: string }
  /** Any other command for Docker, in a terminal. */
  | { does: 'type'; command: string }
  /** Asks for a folder on the PC. */
  | { does: 'chooseFolder' };

/** `Clone github.com/acme/shop`, and in grey: `and start it`. */
export interface Suggestion {
  /** The name of a codicon. */
  icon: string;
  title: string;
  about: string;
  wish: Wish;
}

/** What is there already. */
export interface Known {
  projects: string[];
  templates: EnvironmentTemplate[];
  /** By their names: those that are here, and then others that people know. */
  images: string[];
}

export interface Reading {
  /** The most likely one first. */
  suggestions: Suggestion[];
  /** Why there are none. */
  hint?: string;
}

export const TERMINAL = 'cauldron/terminal';
export const isBuiltInTerminal = (tag: string, labels: Record<string, string> | null | undefined): boolean =>
  labels?.['cauldron.own'] === TERMINAL && tag.replace(/^docker\.io\//, '') === `${TERMINAL}:latest`;

export const NEEDS_DOWNLOAD = 'Needs a download';

export function templateOffers(templates: EnvironmentTemplate[], canPull?: boolean): EnvironmentTemplate[] {
  if (canPull !== false) return templates;
  return templates.map((template) => template.id === 'terminal' ? template : { ...template, text: NEEDS_DOWNLOAD });
}

const MOST = 6;

export function readWish(text: string, known: Known): Reading {
  const typed = unwrapped(oneLine(text));
  if (!typed) return { suggestions: [] };
  let suggestions: Suggestion[];
  try {
    suggestions = readCommand(typed) ?? readPath(typed) ?? readName(typed, known);
  } catch (error) {
    // A percent escape can still be incomplete while typing a branch or file path.
    if (error instanceof URIError) return { suggestions: [], hint: 'Invalid address' };
    throw error;
  }
  if (suggestions.length > 0) return { suggestions: suggestions.slice(0, MOST) };
  return { suggestions, hint: whyNot(typed) };
}

/** Without the quotes around everything, as people copy it. Those that only stand at the end belong to a command. */
function unwrapped(text: string): string {
  const [around = ''] = /^[<"'`]+/.exec(text) ?? [];
  const isWrapped = around !== '' && /^[>"'`]*$/.test(text.slice(-around.length));
  return isWrapped ? text.slice(around.length, -around.length).trim() : text.slice(around.length);
}

/** What somebody pastes can have several lines. In a field for one line, the browser would put them together without a space. */
export const oneLine = (text: string): string => text.replace(/\s*\\?\s*\r?\n\s*/g, ' ').trim();

function whyNot(text: string): string {
  const [, account] = /^(?:https?:\/\/)?(?:www\.)?(github\.com\/[\w-]+)\/?$/.exec(text) ?? [];
  if (account) return `Add a repository name: ${account}/shop`;
  const [, server] = /^(?:https?:\/\/)?((?:www\.)?[^/]+)\/?$/.exec(text) ?? [];
  if (server && CODE.test(server)) return `Add a repository name: ${server}/acme/shop`;
  return 'Not an image, Git URL, template or environment';
}

// Commands

function readCommand(typed: string): Suggestion[] | undefined {
  const command = typed.replace(/^\$\s+/, '').replace(/^sudo\s+/, '');
  if (/^(git|gh)\s/.test(command)) return clones(readClone(command));
  if (!/^(docker|cauldron|podman|docker-compose)(\s|$)/.test(command)) return undefined;
  if (/^\S+\s+(container\s+)?(run|create)\s+\S/.test(command)) {
    return [
      { icon: 'play', title: 'Run command', about: '', wish: { does: 'run', image: command } },
      { icon: 'settings', title: 'Run with Options…', about: '', wish: { does: 'run', image: command, asks: true } },
    ];
  }
  return [{ icon: 'terminal', title: 'Run command', about: 'in a terminal', wish: { does: 'type', command } }];
}

/** The options of `git clone` with a value of their own. */
const WITH_VALUE = /^(-[bcjou]|--(branch|config|depth|filter|jobs|origin|reference|separate-git-dir|shallow-exclude|shallow-since|template|upload-pack))$/;

/** `git clone --branch next git@github.com:acme/shop.git && cd shop`, as people copy it. */
function readClone(command: string): Repository | undefined {
  const [first = ''] = command.split(/\s*(?:&&|;|\|)\s*/);
  let words: string[];
  try {
    words = splitCommand(first);
  } catch {
    // Somebody is still typing it.
    return undefined;
  }
  const rest = words.slice(words.indexOf('clone') + 1);
  if (!words.includes('clone')) return undefined;
  let branch: string | undefined;
  while (rest[0]?.startsWith('-')) {
    const word = rest.shift()!;
    const [, inside] = /^(?:--branch=|-b)(.+)$/.exec(word) ?? [];
    const value = WITH_VALUE.test(word) ? rest.shift() : inside;
    if (/^(-b|--branch)/.test(word)) branch = value;
  }
  const repository = readRepository(rest[0] ?? '');
  return repository && branch ? { ...repository, branch, part: `branch ${branch}` } : repository;
}

// Paths

/** A page cannot open a path by itself. */
function readPath(typed: string): Suggestion[] | undefined {
  if (!/^(file:\/\/|~?\/|~$|[A-Za-z]:[\\/])/.test(typed)) return undefined;
  const name = decodeURI(typed).split(/[\\/]/).filter(Boolean).at(-1) ?? typed;
  return [{ icon: 'folder-opened', title: `Choose ${name}…`, about: '', wish: { does: 'chooseFolder' } }];
}

// Names

function readName(typed: string, known: Known): Suggestion[] {
  const there = named(typed, known);
  const others = addressed(typed, known);
  if (there.length > 0) return [...there, ...others];
  // Most words that mean nothing yet are a mistake or something from Docker Hub. A project is large, and it changes the
  // whole window, so it is never what Enter does without a look.
  const words = others.length === 0 && /^\w[\w.-]*( [\w.-]+)+$/.test(typed) ? [searchFor(typed)] : [];
  const withItsTools = others.filter(({ wish }) => wish.does === 'create' && 'image' in wish.from);
  return [...words, ...others.filter((other) => !withItsTools.includes(other)), ...newWith(typed, known), ...withItsTools];
}

/** How many ways to begin an empty project stand below a name. The others have a menu. */
const MOST_TEMPLATES = 3;

/** An empty project with this name, for the usual languages. */
function newWith(typed: string, { templates }: Known): Suggestion[] {
  const name = nameFrom(typed);
  if (!/^[\w. -]{2,}$/.test(typed) || name.length < 2 || CODE.test(typed)) return [];
  return templates.slice(0, MOST_TEMPLATES).map(({ id, title, text }) => ({
    icon: 'new-file', title: `Create Environment ${name} with ${title}`, about: text, wish: { does: 'create', from: { template: id }, runs: true, name },
  }));
}

/** What a project can be called, from anything that somebody types. Compose only takes small letters. */
export const nameFrom = (text: string): string => text.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '');

/** Projects, templates and well-known images with this name, or a name that begins like it. */
function named(typed: string, { projects, templates, images }: Known): Suggestion[] {
  if (!/^[\w.+ -]+$/.test(typed)) return [];
  const wanted = typed.toLowerCase();
  const begins = (name: string) => name.toLowerCase().startsWith(wanted);
  const words = wanted.split(/\s+/);
  const fitting = templates.filter(({ id, title }) => words.every((word) => ` ${id} ${title}`.toLowerCase().includes(` ${word}`)));
  const popular = [...new Set([...images.map(withoutTag), ...POPULAR])].filter((name) => begins(name));
  const isImage = popular.includes(wanted);
  return [
    ...projects.filter((name) => name.toLowerCase() === wanted).map(open),
    ...(isImage ? runs(typed) : []),
    ...projects.filter((name) => begins(name) && name.toLowerCase() !== wanted).map(open),
    ...fitting.map(fromTemplate),
    // Most of them are only on the way to another word.
    ...(isImage || wanted.length < 2 ? [] : popular.slice(0, 3).flatMap((name) => runs(name).slice(0, 1))),
    ...(isImage ? [workWith(typed)] : []),
  ];
}

const open = (project: string): Suggestion => ({ icon: 'folder', title: `Open ${project}`, about: '', wish: { does: 'open', project } });

export const fromTemplate = ({ id, title, text }: EnvironmentTemplate): Suggestion => ({ icon: 'new-file', title: `Create Environment with ${title}`, about: text, wish: { does: 'create', from: { template: id }, runs: true } });

// Addresses

/** Repositories and images. Some texts can be both. */
function addressed(typed: string, known: Known): Suggestion[] {
  const image = readImage(typed);
  const repository = readRepository(typed);
  const link = readComposeLink(typed);
  if (link) return [link, ...clones(repository).slice(0, 1)];
  if (!repository && image && isPartOfKnown(typed, known)) return [searchFor(typed)];
  if (!repository) return image && !isPopular(typed, known) ? [...runs(image), workWith(image)] : [];
  if (!image || !repository.isGuess) return clones(repository);
  // In `ghcr.io/acme/shop` and `acme/shop:dev`, there is no doubt.
  if (repository.isGuess === 'image' || image === TERMINAL) return [...runs(image), workWith(image)];
  return [...known.images.map(withoutTag), ...POPULAR].includes(withoutTag(image)) ? [...runs(image), ...clones(repository)] : [...clones(repository), ...runs(image).slice(0, 1)];
}

/** `grafana` is only a part of `grafana/grafana`, which stands there already, and not an image. */
const isPartOfKnown = (name: string, { images }: Known) => !isPopular(name, { images }) && [...images.map(withoutTag), ...POPULAR].some((known) => known.split('/').at(-1) === name.toLowerCase());

const isPopular = (name: string, { images }: Pick<Known, 'images'>) => [...images.map(withoutTag), ...POPULAR].includes(name.toLowerCase());

const clones = (repository: Repository | undefined): Suggestion[] => {
  if (!repository) return [];
  const { address, name, branch, part } = repository;
  const from = { git: address, ...(branch && { branch }) };
  return [
    { icon: 'repo-clone', title: `Clone ${name}${part ? `, ${part}` : ''}`, about: '', wish: { does: 'create', from, runs: true } },
    { icon: 'play', title: `Run ${name}…`, about: 'without editor', wish: { does: 'look', from } },
    { icon: 'files', title: 'Clone without Running', about: '', wish: { does: 'create', from, runs: false } },
  ];
};

/** What to search for if there is no such image: `redis` for `docker.io/bitnami/redis:7`. */
export const searchTermOf = (image: string): string => image.replace(/@.*$/, '').replace(/:[^/]*$/, '').split('/').at(-1)!;

function runs(image: string): Suggestion[] {
  const isPlain = !/[/:]/.test(image);
  return [
    { icon: 'play', title: `Run ${image}`, about: '', wish: { does: 'run', image } },
    { icon: 'settings', title: `Run ${image} with Options…`, about: '', wish: { does: 'run', image, asks: true } },
    ...(isPlain ? [searchFor(image)] : []),
  ];
}

export const searchFor = (term: string): Suggestion => ({ icon: 'search', title: `Search Docker Hub for ${term}…`, about: '', wish: { does: 'search', image: term } });

/**
 * Whoever wants an image without a port often wants its tools. Only its configuration says that, so whoever shows this
 * has to ask for it. It is always the last one, because it can come late.
 */
const workWith = (image: string): Suggestion => ({ icon: 'new-file', title: `Create Environment with ${image}`, about: '', wish: { does: 'create', from: { image }, runs: true } });

const COMPOSE_FILE = /^(.*\/)?([\w.-]*compose[\w.-]*\.ya?ml|\.cauldron)$/i;
/** These need no word about which file somebody means. */
const USUAL_FILE = /^((docker-)?compose\.ya?ml|\.cauldron)$/;

/** A link to a Compose file in a repository at GitHub, as somebody copies it from the page or from **Raw**. */
function readComposeLink(text: string): Suggestion | undefined {
  const [, repository, page] = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/(?:blob|raw)\/([^\s?#]+)/.exec(text) ?? /^(?:https?:\/\/)?raw\.githubusercontent\.com\/([^/\s]+\/[^/\s]+)\/([^\s?#]+)/.exec(text) ?? [];
  const [, branch, path = ''] = /^(?:refs\/heads\/)?([^/]+)\/(.+)$/.exec(page ?? '') ?? [];
  const [, folder, file] = COMPOSE_FILE.exec(decodeURIComponent(path)) ?? [];
  if (!repository || !branch || !file) return undefined;
  const from = { git: `https://github.com/${repository}`, branch: decodeURIComponent(branch), ...(folder && { path: folder.slice(0, -1) }) };
  return { icon: 'play', title: `Run ${file} of ${repository}…`, about: '', wish: { does: 'look', from, ...(!USUAL_FILE.test(file) && { configuration: file }) } };
}

export interface Repository {
  /** For the engine, which reads it again. */
  address: string;
  branch?: string;
  /** `github.com/acme/shop` */
  name: string;
  /** `branch main` or `pull request 12` */
  part?: string;
  /** What the text means more often, if it can also be an image. */
  isGuess?: 'repository' | 'image';
}

const ADDRESS = /^(?:(?<protocol>https?|ssh|git):\/\/)?(?:[^@/\s]+@)?(?<host>[\w-]+(?:\.[\w-]+)*)(?<port>:\d+)?(?<separator>[/:])(?<path>[^\s?#]+)/i;
/** Servers for images, which look like servers for repositories. */
const REGISTRIES = /^(docker\.io|registry-1\.docker\.io|ghcr\.io|quay\.io|(.+\.)?gcr\.io|.+\.pkg\.dev|mcr\.microsoft\.com|public\.ecr\.aws|.+\.azurecr\.io|.+\.amazonaws\.com|lscr\.io|registry\..+)$/;

/** Servers for repositories, which have no images at this address. */
const CODE = /^(www\.)?(git(hub|lab|ea)?\.|bitbucket\.org|codeberg\.org)/i;

/** Only for people, to say what a text means before anything is asked from the network. */
export function readRepository(text: string): Repository | undefined {
  if (/^[\w-]+\/[\w.-]+$/.test(text)) return { address: text, name: `github.com/${withoutGit(text)}`, isGuess: 'repository' };
  const { protocol, host = '', port = '', separator, path = '' } = ADDRESS.exec(text)?.groups ?? {};
  if (!path || /^\/|:\/\//.test(path)) return undefined;
  const server = host.toLowerCase().replace(/^www\./, '');
  if (server === 'hub.docker.com') return undefined;
  // `acme/shop:dev` and `postgres:17` are images, and `git@github.com:acme/shop` is not.
  if (!protocol && !server.includes('.') && !port && !text.includes('@')) return undefined;
  if (!protocol && separator === '/' && (REGISTRIES.test(server) || port || /:[\w.-]+$|@sha256:/.test(path))) {
    return { address: text, name: text, isGuess: 'image' };
  }
  const { repository, ...part } = readPage(server, path.replace(/\/+$/, ''));
  if (server === 'github.com' && !repository.includes('/')) return undefined;
  const isSure = !!protocol || separator === ':' || /\.git$/.test(repository) || CODE.test(server);
  return { address: text, name: `${server}${port}/${withoutGit(repository)}`, ...part, ...(!isSure && { isGuess: 'repository' as const }) };
}

const withoutGit = (path: string) => path.replace(/\.git$/, '');

/** The address of the whole repository, also from a link to one of its branches. */
export function wholeRepository(address: string): string {
  const { host = '', path = '' } = ADDRESS.exec(address)?.groups ?? {};
  const { repository, part } = readPage(host.toLowerCase().replace(/^www\./, ''), path.replace(/\/+$/, ''));
  return part ? address.slice(0, address.lastIndexOf(path)) + repository : address;
}

/** People copy the address of the page that they look at. */
function readPage(server: string, path: string): { repository: string; part?: string } {
  const isGitHub = server === 'github.com';
  const [, repository = path, page = ''] = (isGitHub ? /^([^/]+\/[^/]+)\/(.+)$/ : /^(.+?)\/-\/(.+)$/).exec(path) ?? [];
  const [, branch] = /^tree\/(.+)$/.exec(page) ?? /^blob\/([^/]+)/.exec(page) ?? [];
  if (branch) return { repository, part: `branch ${decodeURIComponent(branch)}` };
  const [, number] = /^(?:pull|merge_requests)\/(\d+)/.exec(page) ?? [];
  return { repository, ...(number && { part: `${isGitHub ? 'pull' : 'merge'} request ${number}` }) };
}

const PART = '[a-z0-9]+(?:(?:\\.|_{1,2}|-+)[a-z0-9]+)*';
const IMAGE = new RegExp(`^(?:[\\w-]+(?:\\.[\\w-]+)*(?::\\d+)?/)?${PART}(?:/${PART})*(?::\\w[\\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$`);

/** An image, also from a link to Docker Hub. */
function readImage(text: string): string | undefined {
  const [, official, other] = /^https?:\/\/hub\.docker\.com\/(?:_\/([\w.-]+)|r\/([\w.-]+\/[\w.-]+))/.exec(text) ?? [];
  if (official || other) return official ?? other;
  return IMAGE.test(text) && !/\.git$/.test(text) && !CODE.test(text) ? text : undefined;
}

const withoutTag = (image: string): string => image.replace(/@.*$/, '').replace(/:[\w.-]+$/, '');

/** Of all images, people ask for these the most. */
const POPULAR = [
  'nginx', 'postgres', 'redis', 'node', 'python', 'mysql', 'mongo', 'alpine', 'ubuntu', 'debian', 'mariadb', 'golang', 'httpd', 'php', 'wordpress', 'rabbitmq', 'memcached', 'caddy', 'traefik', 'ruby', 'rust', 'busybox',
  'eclipse-temurin', 'elasticsearch', 'valkey/valkey', 'grafana/grafana', 'prom/prometheus', 'minio/minio', 'clickhouse', 'ghost', 'nextcloud', 'adminer', 'registry', 'hello-world', 'oven/bun', 'denoland/deno',
];
