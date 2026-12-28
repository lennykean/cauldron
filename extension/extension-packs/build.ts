// Makes one archive of the extensions that VS Code for the desktop brings along, for installed ones that need one of them
// next to it. editor/scripts/build.mjs calls this.

import { createHash } from 'node:crypto';
import { cpSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { zipSync, type Zippable } from 'fflate';

/** What the page knows about them before it needs one. */
export interface Index {
  /** The name of the archive, and of the folder that it becomes. It changes with what is in it. */
  version: string;
  /** `folder` is in `extensions`. `texts` are the English ones that the manifest asks for. */
  extensions: { folder: string; manifest: Manifest; texts: Record<string, unknown> }[];
  /** Those that VS Code brings on a desktop, but we do not. */
  missing: { id: string; name: string }[];
}

interface Renderer { entrypoint: string | { extends: string; path: string } }
interface Manifest { publisher: string; name: string; displayName?: string; main?: string; contributes?: { authentication?: unknown; notebookRenderer?: Renderer[] } }

const Unix = 3;
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const idOf = ({ publisher, name }: Manifest) => `${publisher}.${name}`;

/**
 * `built` is `.build/extensions` of VS Code, after its own tasks `compile-extensions-build` and
 * `compile-extension-media-build`, and `source` has the folder `extensions` and `product.json`. Writes `index.json`, the
 * archive, and the files of it that the page loads by their address, such as icons.
 */
export function packBuiltIns(source: string, built: string, out: string): void {
  const product = readJson(join(source, 'product.json'));
  const [extensions, missing]: [Index['extensions'], Index['missing']] = [[], []];
  const files: Zippable = {};
  for (const folder of readdirSync(join(source, 'extensions'))) {
    const manifestFile = [built, join(source, 'extensions')].map((place) => join(place, folder, 'package.json')).find((file) => existsSync(file));
    const manifest: Manifest | undefined = manifestFile && readJson(manifestFile);
    // The others have no code, so it does not matter in which worker they are.
    if (!manifest?.main) continue;
    const texts = readTexts(dirname(manifestFile!));
    const names = existsSync(join(built, folder)) ? filesIn(join(built, folder)) : [];
    // What has a program for the computer that built this does not run in a container.
    if (!names.length || names.some((name) => name.endsWith('.node')) || keepsLogins(manifest, product)) {
      if (!/test/.test(folder)) missing.push({ id: idOf(manifest), name: translated(manifest.displayName, texts) ?? folder });
      continue;
    }
    extensions.push({ folder, manifest: withRenderersOfPage(folder, manifest), texts });
    for (const name of names) add(files, join(built, folder, name), `extensions/${folder}/${name}`);
  }
  // They come from elsewhere, and VS Code only adds them to its product.
  for (const { name } of product.builtInExtensions ?? []) {
    const manifestFile = join(built, name, 'package.json');
    missing.push({ id: name, name: (existsSync(manifestFile) && translated(readJson(manifestFile).displayName, readTexts(join(built, name)))) || name });
  }
  // They share this, and look for it next to their own folder.
  for (const name of filesIn(join(built, 'node_modules'))) add(files, join(built, 'node_modules', name), `extensions/node_modules/${name}`);

  const archive = zipSync(files, { level: 9, mtime: '2000-01-01T00:00:00', os: Unix });
  const version = createHash('sha256').update(archive).digest('hex').slice(0, 16);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${version}.zip`), archive);
  for (const { folder } of extensions) {
    cpSync(join(built, folder), join(out, version, 'extensions', folder), { recursive: true, filter: (name) => !isUnwanted(name) && !/\.[cm]?js$/.test(name) });
  }
  const index: Index = { version, extensions, missing };
  writeFileSync(join(out, 'index.json'), JSON.stringify(index));
}

/**
 * These never run next to installed ones, which could read their logins there. VS Code only takes a service for logins
 * from an extension that declares it. A few others get a login without a question.
 */
function keepsLogins(manifest: Manifest, { trustedExtensionAuthAccess: trusted = {} }: { trustedExtensionAuthAccess?: Record<string, string[]> | string[] }): boolean {
  return !!manifest.contributes?.authentication || Object.values(trusted).flat().some((id) => id.toLowerCase() === idOf(manifest).toLowerCase());
}

/**
 * The page loads what draws in notebooks by its address, and not from the container. VS Code for the web has the same
 * files, so they are not here a second time. From `vscode-extensions/VERSION/extensions/FOLDER` to `extensions/FOLDER`.
 */
function withRenderersOfPage(folder: string, manifest: Manifest): Manifest {
  if (!manifest.contributes?.notebookRenderer) return manifest;
  const there = (file: string) => `../../../../${join('extensions', folder, file)}`;
  const notebookRenderer = manifest.contributes.notebookRenderer.map(({ entrypoint, ...more }) =>
    ({ ...more, entrypoint: typeof entrypoint === 'string' ? there(entrypoint) : { ...entrypoint, path: there(entrypoint.path) } }));
  return { ...manifest, contributes: { ...manifest.contributes, notebookRenderer } };
}

/** The desktop does not load what is for browsers. */
const isUnwanted = (name: string) => /\.map$|\/dist\/browser(\/|$)/.test(name);
const filesIn = (folder: string) => globSync('**', { cwd: folder, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).filter((name) => !isUnwanted(name)).map((name) => name.slice(folder.length + 1).replaceAll('\\', '/')).sort();

function add(files: Zippable, file: string, name: string): void {
  files[`extension/${name}`] = [readFileSync(file), { attrs: (statSync(file).mode & 0o777) << 16 }];
}

const readTexts = (folder: string): Record<string, unknown> => (existsSync(join(folder, 'package.nls.json')) ? readJson(join(folder, 'package.nls.json')) : {});

function translated(text: string | undefined, texts: Record<string, unknown>): string | undefined {
  const key = /^%(.*)%$/.exec(text ?? '')?.[1];
  const found = key ? texts[key] : text;
  return typeof found === 'string' ? found : (found as { message?: string } | undefined)?.message;
}
