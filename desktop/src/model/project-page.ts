// What the page of a project says above its containers: where its files come from, and what needs somebody.

import type { Environment, EnvironmentOff, EnvironmentStep } from '@cauldron/api-client';
import { amount, plural, time as clock } from './format.ts';
import { hasEndedBadly, isUnderWay, listed, type Item, type Project } from './items.ts';
import { damagedVolume, hasDamagedFiles } from './making.ts';
import { stageOf, type Setup } from './setup.ts';
import { isOneFile } from './stack.ts';

/** So many lines say why something has failed. Everything is in the output. */
export const LAST_LINES = 6;
export const lastOf = (output: readonly string[]): string[] => output.filter((line) => line.trim()).slice(-LAST_LINES);

/** Why it has nothing yet, or cannot go on. What a container says itself stands in its row. */
export function troubleOf({ environment, items }: Project, setup: Setup | undefined): { text: string; reason?: EnvironmentStep['reason']; lines: string[] } | undefined {
  const { operation = null, volume } = environment ?? {};
  if (!hasEndedBadly(operation) || items.some(({ plan }) => plan?.state === 'failed' || plan?.kept)) return undefined;
  const text = operation!.error ?? `The command ended with code ${operation!.code}`;
  // A container can run although a script has failed, and then its row does not show what the script wrote.
  const output = items.find(({ plan }) => plan?.problem?.output.length)?.plan!.problem!.output ?? [];
  return { text, reason: volume === null && setup ? stageOf(setup, 'files')?.reason : undefined, lines: lastOf(output) };
}

/** Since when its containers are made. Before that, there were no files that could say which ones. */
export const beganOf = ({ operation, created }: Environment, setup: Setup | undefined): number => (setup && stageOf(setup, 'files')?.ended) ?? operation?.started ?? created;

/**
 * Whether the last line of a container has a place below its row. All that are built have one until everything runs, so
 * that nothing moves in between. Images that are there already leave nothing to read.
 */
export function hasLine({ plan }: Item, project: Project): boolean {
  if (!plan?.dockerfile || !isUnderWay(project)) return false;
  return project.environment?.operation?.command !== 'open' || !!plan.parts || plan.line !== undefined;
}

const FILES_GONE = 'The environment files are gone. Remove the environment and create it again. Its volumes stay.';

/** `acme/shop · main`, the same in full, and then the one thing that is worth knowing now. */
export function headlineOf(project: Project, setup: Setup | undefined): { origin: string; whole: string; more: string } {
  const { environment } = project;
  if (environment?.filesGone) return { origin: '', whole: '', more: FILES_GONE };
  if (!environment) return { origin: 'Docker Compose', whole: '', more: '' };
  const { configuration, used, operation, off } = environment;
  const isBusy = isUnderWay(project);
  // Its folder has no name that anybody knows, if there was only a file.
  const isNamed = hasFolder(environment);
  const more = [
    off && offWords(saysRow(off) ? { ...off, error: undefined } : off),
    // Then this is the only one who says what it is.
    !configuration && setup && stageOf(setup, 'configuration')?.text,
    used === null && !isBusy && !hasEndedBadly(operation) ? 'Never started' : '',
  ];
  return { origin: isNamed ? originOf(environment) : '', whole: isNamed ? wholeOriginOf(environment) : '', more: more.filter(Boolean).join(' · ') };
}

/** A damage stands in the row of its container, together with the button that repairs it. */
const saysRow = ({ error = '' }: EnvironmentOff): boolean => !!damagedVolume(error) || hasDamagedFiles(error);

/** Why nobody can work in it, and since when: `Off since 14:02:31, by a command in shop-dev`. */
export function offWords({ why, since, from, exitCode, error }: EnvironmentOff): string {
  const at = since === null ? '' : ` since ${clock(since)}`;
  if (error) return `Off${at}: ${error}`;
  if (why === 'removed') return 'Container removed, files kept';
  if (why === 'memory') return `Off${at}, out of memory`;
  if (why === 'ended') return `Off${at}, main program ended${exitCode ? ` with code ${exitCode}` : ''}`;
  if (why === 'engine') return `Off${at}, Cauldron stopped`;
  return `Off${at}${from ? `, by a command in ${from}` : ''}`;
}

/** `github.com/acme/shop`, from every form of an address that is a link. */
export const placeOf = (address: string): string => address.replace(/^[a-z+]+:\/\//, '').replace(/^[^@/]+@/, '').replace(/(\.git)?\/*$/, '');

/** A short address such as `acme/shop` is one at GitHub. */
export const serverOf = (address: string): string => (/^[\w-]+\/[\w.-]+$/.test(address) ? 'github.com' : placeOf(address).split(/[/:]/)[0]!);

/** Whether it came from a folder or a repository, and not from one file. */
export const hasFolder = ({ source }: Pick<Environment, 'source'>): boolean => !source || !('folder' in source) || !isOneFile(source.folder);

/** Where the files come from, as people name it: `acme/shop · main`. */
export function originOf({ source, git }: Pick<Environment, 'source' | 'git'>): string {
  const branch = git?.branch ? ` · ${git.branch}` : '';
  if (git?.address) return repositoryOf(git.address) + branch;
  if (!source) return '';
  if ('git' in source) return repositoryOf(source.git);
  if ('folder' in source) return `Copy of ${source.folder}${branch}`;
  if ('template' in source) return `${listed(source.template.split('-').map(languageOf))} template`;
  return 'image' in source ? source.image : `Volume ${source.volume}`;
}

/** Without the server, which is nearly always the same one. */
const repositoryOf = (address: string): string => placeOf(address).replace(/^[^/]*[.:][^/]*\/(?=[^/]+\/)/, '');

/** The same with the server: `github.com/acme/shop, branch main`. */
export function wholeOriginOf({ source, git }: Pick<Environment, 'source' | 'git'>): string {
  const branch = git?.branch ? `, branch ${git.branch}` : '';
  if (git?.address) return placeOf(git.address) + branch;
  if (!source) return '';
  if ('git' in source) return placeOf(source.git);
  if ('folder' in source) return `Copy of ${source.folder}${branch}`;
  return originOf({ source, git });
}

const LANGUAGES: Record<string, string> = { terminal: 'Linux (built in)', linux: 'Debian', node: 'Node.js', php: 'PHP', dotnet: '.NET' };

/** The one with this short name, as people write it. */
const languageOf = (id: string): string => LANGUAGES[id] ?? id.charAt(0).toUpperCase() + id.slice(1);

/** In the list, next to its name: where it comes from, or its services if nobody works in it. */
export function aboutOf({ environment, items }: Project): string {
  if (!environment) return listed(items.map(({ name }) => name));
  if (!environment.runsOnly) return originOf(environment);
  const file = environment.configuration ?? 'compose.yaml';
  // In the first moment, nobody has read the file yet.
  return items.length > 0 ? `${file}, ${plural(items.length, 'container')}` : file;
}

/** The Compose file of a group, in the folder of its project: `web/compose.yaml`. */
export function fileOfGroup({ items }: Project, { environment }: Project): string | undefined {
  const file = items[0]?.container?.Labels?.['com.docker.compose.project.config_files']?.split(',')[0];
  if (!file || !environment) return undefined;
  // From a terminal, the engine reads the file in the volume.
  const inVolume = `/var/lib/docker/volumes/${environment.volume}/_data${pathIn(environment, '')}`;
  const folder = [`${environment.folder}/`, inVolume].find((folder) => file.startsWith(folder));
  return folder && file.slice(folder.length);
}

export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A path of the project, in the volume with its files. */
export const pathIn = ({ volumePath }: Pick<Environment, 'volumePath'>, path: string): string => `${volumePath.replace(/\/$/, '')}/${path}`;

/** How far the files are: `Cloning github.com/acme/shop, 56%`. Undefined if they do not move. */
export function filesWords({ source, operation }: Pick<Environment, 'source' | 'operation'>, setup: Setup | undefined): { text: string; part: number | undefined } | undefined {
  const stage = setup && stageOf(setup, 'files');
  // Whatever has ended the operation in the middle of it, nothing arrives any more.
  if (!stage || stage.status !== 'working' || operation?.ended !== null) return undefined;
  const { text, current = 0, total } = stage;
  const isFolder = !!source && 'folder' in source;
  if (!total) return { text, part: undefined };
  // Git counts objects, which nobody else knows.
  return { text: `${text}, ${isFolder ? amount(current, total) : `${Math.floor((current / total) * 100)}%`}`, part: current / total };
}
