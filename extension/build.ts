// The extensions that VS Code always has in Cauldron. The page and the Chrome extension both build them here, and
// container-tools/page.ts opens VS Code with them.

import { join } from 'node:path';
import { buildContainerTools } from './container-tools/build.ts';
import { buildDebugging } from './debugging/build.ts';
import { buildFromDesktop } from './from-desktop/build.ts';
import { buildGit } from './git/build.ts';
import { buildJsDebug } from './js-debug/build.ts';
import { buildLanguages } from './languages/build.ts';

const builds = { 'container-tools': buildContainerTools, git: buildGit, debugging: buildDebugging, 'js-debug': buildJsDebug, languages: buildLanguages, 'from-desktop': buildFromDesktop };

export type BuiltIn = keyof typeof builds;

/** Each gets a folder with its name. `from-desktop` has several in it. */
export async function buildExtensions(outDir: string, names = Object.keys(builds) as BuiltIn[]): Promise<void> {
  await Promise.all(names.map((name) => builds[name](join(outDir, name))));
}
