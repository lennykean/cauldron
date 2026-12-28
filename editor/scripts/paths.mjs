// Where everything lives. Downloads and VS Code itself are in the project's cache, which all worktrees share.
// What `npm run build` puts together is in dist/.
import path from 'node:path';
import { cacheDir } from '../../tools/cache.ts';

export { chromePath } from '../../tools/chrome.ts';

export const root = path.dirname(import.meta.dirname);
export const workDir = path.join(cacheDir, 'editor');
export const distDir = path.join(root, 'dist');
export const editorDir = path.join(distDir, 'editor');
export const testExtensionDir = path.join(distDir, 'test-extension');
export const vscodeVersion = '1.151.1';
export const vscodeCommit = '5333c1dd678257d8b3d71cbd683e0923ad2d3d0d';
export const vscodeDir = path.join(workDir, `vscode-${vscodeVersion}`);
/** Finished builds of VS Code. Each one has the name of the changes in it: see `hashOfChanges` in patch.mjs. */
export const buildsDir = path.join(workDir, 'builds');
/** The extensions that VS Code brings along on a desktop: see extension/extension-packs/build.ts. */
export const desktopExtensionsDir = path.join(workDir, `extensions-${vscodeVersion}`);
