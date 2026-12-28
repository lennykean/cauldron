import { posix } from 'node:path';
import { foldersOf, type Project, type Start } from './starts.ts';

interface Package {
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** The names that people give to what starts an app. The first one is meant for work on it. */
const APP = ['dev', 'start:dev', 'develop', 'start', 'serve'];
const SKIP = ['<node_internals>/**', '**/node_modules/**'];

export async function nodeStarts(project: Project): Promise<Start[]> {
  const { root, files, open } = project;
  const folders = await foldersOf(project, 'package.json');
  const packages = await Promise.all(folders.map(async (folder) => ({ folder, content: parse(await files.read(`${folder}/package.json`)) })));
  const starts: Start[] = [];

  // The one at the top starts everything, such as the front end and the API.
  for (const { folder, content } of [...packages].sort((a, b) => depth(a.folder) - depth(b.folder))) {
    const script = APP.find((name) => content.scripts?.[name]);
    if (!script) continue;
    const manager = await packageManager(project, folder);
    starts.push(launch('app', `${manager} run ${script}`, posix.join(posix.relative(root, folder), 'package.json'), { runtimeExecutable: manager, runtimeArgs: ['run', script], cwd: folder }));
  }
  const program = open && /\.([cm]?[jt]s|[jt]sx)$/.test(open.path) && !open.path.endsWith('.d.ts') ? open.path : undefined;
  if (program) {
    const all = Object.assign({}, ...packages.map(({ content }) => ({ ...content.dependencies, ...content.devDependencies })));
    const cwd = folders[0] ?? root;
    const from = posix.relative(root, program);
    // Node.js runs TypeScript itself, but no JSX.
    const loader = 'tsx' in all ? { runtimeArgs: ['--import', 'tsx'] } : {};
    if (!/\.(test|spec)\.|\/(test|tests|__tests__)\//.test(program)) starts.push(launch('file', `node ${posix.basename(program)}`, from, { program, cwd, ...loader }));
    else if ('vitest' in all) starts.push(launch('tests', `vitest ${posix.basename(program)}`, from, { program: await tool(project, folders, 'vitest/vitest.mjs'), args: ['run', '--no-file-parallelism', program], cwd }));
    else if ('jest' in all) starts.push(launch('tests', `jest ${posix.basename(program)}`, from, { program: await tool(project, folders, 'jest/bin/jest.js'), args: ['--runInBand', program], cwd }));
    else starts.push(launch('tests', `node ${posix.basename(program)}`, from, { program, cwd, ...loader }));
  }
  return starts;
}

const launch = (kind: Start['kind'], label: string, from: string, more: object): Start => ({
  kind,
  label,
  from,
  config: { type: 'node', request: 'launch', name: label, console: 'integratedTerminal', skipFiles: SKIP, ...more },
});

function parse(text = '{}'): Package {
  try {
    return JSON.parse(text) as Package;
  } catch {
    return {};
  }
}

const depth = (folder: string) => folder.split('/').length;

const LOCKS: Record<string, string> = { 'package-lock.json': 'npm', 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun' };

/** Its lock file is next to the package.json, or at the top of the project. */
async function packageManager({ root, files }: Project, folder: string): Promise<string> {
  for (; folder.length >= root.length; folder = posix.dirname(folder)) {
    const lock = (await files.list(folder)).find((name) => name in LOCKS);
    if (lock) return LOCKS[lock]!;
  }
  return 'npm';
}

/** Packages are in the `node_modules` of the same folder or of one above it. */
async function tool({ root, files }: Project, folders: string[], path: string): Promise<string> {
  for (const folder of [...folders, root]) {
    const place = posix.join(folder, 'node_modules', posix.dirname(path));
    if ((await files.list(place)).includes(posix.basename(path))) return posix.join(folder, 'node_modules', path);
  }
  return posix.join(root, 'node_modules', path);
}
