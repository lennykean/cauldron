// Builds VS Code's Git extension for the page, in a few seconds and without building VS Code:
//   node git/build.ts <output-folder>
//
// Its sources stay as they are. Node's modules are replaced by those in src/node, which start programs in the
// open container and read its files.

import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { vscodeDir } from '../../editor/scripts/paths.mjs';

export const source = join(vscodeDir, 'extensions/git');
const node = (name: string) => join(import.meta.dirname, 'src/node', `${name}.ts`);
const npm = createRequire(import.meta.url).resolve;

/** What takes the place of Node's modules. */
const nodeModules: Record<string, string> = {
  buffer: node('buffer'),
  child_process: node('child_process'),
  crypto: node('crypto'),
  events: npm('events/'),
  fs: node('fs'),
  'fs/promises': node('fs-promises'),
  http: node('http'),
  os: node('os'),
  path: npm('path-browserify'),
  process: node('process'),
  querystring: node('small'),
  stream: npm('readable-stream/lib/ours/browser.js'),
  string_decoder: npm('string_decoder/'),
  timers: node('small'),
  url: node('small'),
  util: node('small'),
};

/** For each name in an import, the file that is meant. */
export const replacements: Record<string, string> = {
  ...nodeModules,
  ...Object.fromEntries(Object.entries(nodeModules).map(([name, file]) => [`node:${name}`, file])),
  // Packages that need more of Node.
  '@vscode/extension-telemetry': node('telemetry'),
  '@vscode/fs-copyfile': node('fs'),
  which: node('small'),
  // So packages from npm find each other.
  'buffer/': npm('buffer/'),
  'process/': node('process'),
  'string_decoder/': npm('string_decoder/'),
};

/** Node has these everywhere, without an import. */
export const transform = {
  inject: { Buffer: [node('buffer'), 'Buffer'] as [string, string], process: [node('process'), 'process'] as [string, string] },
  // For icons that only appear if somebody turns the colors of files off.
  define: { __dirname: JSON.stringify('/dist') },
};

export async function buildGit(outDir: string): Promise<void> {
  if (!existsSync(source)) throw new Error('VS Code is not there. In editor/: npm run setup');
  await mkdir(join(outDir, 'dist'), { recursive: true });
  await using build = await rolldown({
    input: join(import.meta.dirname, 'src/main.ts'),
    external: ['vscode'],
    platform: 'browser',
    tsconfig: join(source, 'tsconfig.json'),
    resolve: { alias: { ...replacements, 'vscode-git': join(source, 'src') } },
    transform,
  });
  await Promise.all([
    build.write({ file: join(outDir, 'dist/main.js'), format: 'cjs', minify: true, sourcemap: false }),
    writeFile(join(outDir, 'package.json'), JSON.stringify(await manifest(), null, 2)),
    cp(join(source, 'package.nls.json'), join(outDir, 'package.nls.json')),
    cp(join(source, 'resources'), join(outDir, 'resources'), { recursive: true }),
  ]);
}

/** What Source Control says when there is no repository, where VS Code means a folder or a program of the PC. */
const welcome: { when: string; contents: string }[] = [
  {
    when: 'config.git.enabled && workspaceFolderCount == 0',
    contents: 'Source Control shows the repository of the environment that is open.\n[Open an Environment](command:cauldron.openEnvironment)',
  },
  {
    when: 'config.git.enabled && git.missing',
    contents: 'There is no `git` in this container. Install it in a terminal, with `apt-get install git` or `apk add git`.\n[Look Again](command:workbench.action.restartExtensionHost)',
  },
];
const REPLACED = /scm\.(empty|emptyWorkspace|missing.*)%$/;

/** VS Code's settings, for a container. */
const DEFAULTS = {
  // The view says it, and VS Code's message would lead to a download for this PC.
  'git.ignoreMissingGitWarning': true,
  // A container has no trash, and the question before should not promise one.
  'git.discardUntrackedChangesToTrash': false,
  // Where environments have their projects. VS Code's proposal is the home folder, which goes away with the container.
  'git.defaultCloneDirectory': '/workspaces',
  // A project can be one folder of a repository, and somebody has chosen that when they opened it.
  'git.openRepositoryInParentFolders': 'always',
};

/**
 * For VS Code's own Git, when it runs in the place of this one because an installed extension needs it: see
 * installedExtensions/builtIns.ts in the editor.
 */
const IN_OUR_PLACE = {
  // Installed extensions could read a password that somebody gives to Git there. A push needs none: Cauldron signs in.
  defaults: { ...DEFAULTS, 'git.useIntegratedAskPass': false },
  before: [
    { commands: '^git\\.(repositories\\.|graph\\.)?(commit(?!Message)|(merge|rebase|createTag|cherryPick)$|pull|sync)', run: 'cauldron.askWhoCommits' },
    // VS Code can close the tab with the message before it has saved the last words.
    { commands: '^git\\.commitMessageAccept$', run: 'workbench.action.files.save' },
  ],
  // Without its programs for passwords, there is only the address of a socket, and terminals from before get a warning sign.
  terminals: false,
};

async function manifest(): Promise<object> {
  const { main, scripts, dependencies, devDependencies, ...original } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const { contributes } = original;
  const settings = contributes.configuration.properties;
  for (const [name, value] of Object.entries(DEFAULTS)) settings[name].default = value;
  // Terminals get nothing from here, see `withoutTerminals` in src/main.ts.
  delete settings['git.terminalAuthentication'];
  delete settings['git.terminalGitEditor'];
  const views: { contents: string }[] = contributes.viewsWelcome.filter(({ contents }: { contents: string }) => !REPLACED.test(contents));
  if (contributes.viewsWelcome.length - views.length !== 6) throw new Error('VS Code has other texts for an empty Source Control now');
  contributes.viewsWelcome = [...welcome.map((entry) => ({ view: 'scm', ...entry })), ...views];
  return {
    ...original,
    browser: './dist/main.js',
    cauldron: { inOurPlace: IN_OUR_PLACE },
    extensionDependencies: [...original.extensionDependencies, 'cauldron.container-tools'],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('Usage: node build.ts <output-folder>');
  await buildGit(resolve(outDir));
}
