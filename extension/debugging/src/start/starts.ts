// What F5 can start in a project that has no launch.json: the app, the tests in the file that is open, or that file.

import { posix } from 'node:path';
import { nodeStarts } from './node.ts';
import { pythonStarts } from './python.ts';

/** The files of the project, by their absolute paths. */
export interface Files {
  /** Undefined if there is no such file. */
  read(path: string): Promise<string | undefined>;
  /** The names of what is in a folder. Nothing if there is no such folder. */
  list(folder: string): Promise<string[]>;
}

export interface Start {
  /** As somebody would type it: `npm run dev`. */
  label: string;
  /** Where it comes from: `api/package.json`. */
  from: string;
  kind: 'app' | 'tests' | 'file';
  config: Record<string, unknown> & { type: string; request: 'launch'; name: string };
}

export interface Project {
  root: string;
  files: Files;
  /** The file in front. */
  open?: { path: string; text: string };
}

/** The best one comes first. */
export async function findStarts(project: Project): Promise<Start[]> {
  const starts = (await Promise.all([nodeStarts(project), pythonStarts(project)])).flat();
  const isPython = project.open?.path.endsWith('.py');
  const rank = ({ kind, config }: Start) => ['tests', 'app', 'file'].indexOf(kind) + ((config.type === 'debugpy') === Boolean(isPython) ? 0 : 10);
  return starts.map((start, at) => ({ start, at })).sort((a, b) => rank(a.start) - rank(b.start) || a.at - b.at).map(({ start }) => start);
}

/** Files that belong to a program, so that an app somewhere else in the project is not what somebody means. */
export const PROGRAM = /\.([cm]?[jt]s|[jt]sx|py)$/;

/** The folders to look at: that of the open program, and those above it. Or else the project, and what is in it. */
export async function foldersOf({ root, files, open }: Project, name: string): Promise<string[]> {
  const above: string[] = [];
  if (open?.path.startsWith(`${root}/`)) for (let folder = posix.dirname(open.path); folder.length >= root.length; folder = posix.dirname(folder)) above.push(folder);
  else above.push(root);
  const found = await withFile(files, above, name);
  if (found.length > 0 || (open && PROGRAM.test(open.path))) return found;
  const inside = (await files.list(root)).filter((entry) => !entry.startsWith('.') && entry !== 'node_modules');
  return withFile(files, inside.map((entry) => posix.join(root, entry)), name);
}

async function withFile(files: Files, folders: string[], name: string): Promise<string[]> {
  const has = await Promise.all(folders.map(async (folder) => (await files.list(folder)).includes(name)));
  return folders.filter((_, at) => has[at]);
}
