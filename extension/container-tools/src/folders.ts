// Folders of containers and volumes in the explorer. `container://3f1c9e/etc` is a folder of a container, and
// `volume:/cache/etc` one of the volume `cache`. A name cannot be where the container's ID is, because VS Code
// makes all letters there small.
//
// `cauldron-home:/root` is Cauldron's own home folder, `~` in its terminal. It has passwords in it, so only the window of
// Cauldron itself serves it: there are no extensions from the store and no agents. The path is the one that programs have.
//
// In a window that works in a container, `file:///etc` is that folder of this container. So what programs there
// print and send fits as it is. A project is open before it has a container. Then its files come from its volume.

import * as vscode from 'vscode';
import type { AnyPlace } from '@cauldron/api-client';
import type { Snapshot } from '@cauldron/shared';
import type { Place } from '../place.ts';

/** An installed extension can reach no address that begins like this: see installedExtensions/reach.ts in the editor. */
export const HOME_SCHEME = 'cauldron-home';
export const HOME = '/root';
export const HOME_NAME = '~';
const HOST = { host: true } as const;

/** Milliseconds. */
const ADDED_WITHIN = 5000;

/** What this window works in. */
let own: Pick<Place, 'container' | 'folder' | 'volume'> | undefined;

let isOff = false;

export function workIn(place: typeof own, off = false): void {
  own = place;
  isOff = off;
}

/** From the volume, as long as there is no container. */
const ownVolume = () => (own?.container ? undefined : own?.volume);

export function addressIn(place: AnyPlace, path: string): vscode.Uri {
  if ('container' in place && place.container === own?.container) return vscode.Uri.from({ scheme: 'file', path });
  const volume = ownVolume();
  const below = 'volume' in place && place.volume === volume?.name ? pathBelow(volume.path, path) : undefined;
  if (below !== undefined) return vscode.Uri.from({ scheme: 'file', path: joined(own!.folder, below) });
  return addressForAll(place, path);
}

/** The same in the window of Cauldron itself, which is in no container. */
function addressForAll(place: AnyPlace, path: string): vscode.Uri {
  if ('host' in place) return vscode.Uri.from({ scheme: HOME_SCHEME, path });
  if ('container' in place) return vscode.Uri.from({ scheme: 'container', authority: place.container, path });
  return vscode.Uri.from({ scheme: 'volume', path: `/${place.volume}${path === '/' ? '' : path}` });
}

export function placeOf(uri: vscode.Uri): [place: AnyPlace, path: string] {
  if (uri.scheme === 'file' && own?.container) return [{ container: own.container }, uri.path || '/'];
  if (uri.scheme === 'file' && own) {
    const volume = ownVolume();
    const below = pathBelow(own.folder, uri.path || '/');
    // What else will be in the container, nobody can know yet.
    if (!volume || below === undefined) throw vscode.FileSystemError.FileNotFound(uri);
    return [{ volume: volume.name }, joined(volume.path, below)];
  }
  if (uri.scheme === 'container' && uri.authority) return [{ container: uri.authority }, uri.path || '/'];
  if (uri.scheme === HOME_SCHEME && !own) return [HOST, uri.path || '/'];
  const [, volume, path] = /^\/([^/]+)(\/.*)?$/.exec(uri.path) ?? [];
  if (uri.scheme !== 'volume' || !volume) throw vscode.FileSystemError.FileNotFound(uri);
  return [{ volume }, path || '/'];
}

/** The highest folder in the same container or volume. */
export function topOf(uri: vscode.Uri): vscode.Uri {
  if (uri.scheme === 'file') return uri.with({ path: own?.container ? '/' : own?.folder });
  return addressIn(placeOf(uri)[0], '/');
}

/** `src/a.js` for `/shop/src/a.js` in `/shop`. */
function pathBelow(folder: string, path: string): string | undefined {
  if (path === folder) return '';
  const start = folder === '/' ? '/' : `${folder}/`;
  return path.startsWith(start) ? path.slice(start.length) : undefined;
}

const joined = (folder: string, below: string): string => (below ? `${folder === '/' ? '' : folder}/${below}` : folder);

/** Takes folders of containers and volumes that are gone out of the explorer. It would only show an error there. */
export function closeLostFolders({ known, containers, volumes }: Snapshot): void {
  // The window of a container has only its folder. It comes back when somebody makes the container again.
  if (own || !known.has('container') || !known.has('volume')) return;
  const folders = vscode.workspace.workspaceFolders ?? [];
  const remaining = folders.filter(({ uri }) => {
    const [place] = placeOf(uri);
    if ('host' in place) return true;
    return 'container' in place ? containers.some(({ Id }) => Id === place.container) : volumes.some(({ Name }) => Name === place.volume);
  });
  if (remaining.length < folders.length) vscode.workspace.updateWorkspaceFolders(0, folders.length, ...remaining);
}

/** What somebody wants to see of a place. Lines and columns begin with 1. */
export interface Wish {
  place: AnyPlace;
  path: string;
  line?: number;
  column?: number;
}

/**
 * Shows a folder in the explorer, or a file in a tab. The window of a project only shows what is in its container:
 * everything else opens in the window of Cauldron itself, in the same tab. After an update, a new tab would have another
 * version, which cannot use the engine of this one. `nameOf` is what people call a place.
 */
export async function openWish(wish: Wish, nameOf: (place: AnyPlace) => string): Promise<void> {
  const { place, path, line, column = 1 } = wish;
  const isElsewhere = isOff || own && !('container' in place && place.container === own.container) && !('volume' in place && place.volume === ownVolume()?.name);
  if (isElsewhere) return goToFiles(wish);
  const uri = addressIn(place, path);
  const name = nameOf(place);
  const { type } = await vscode.workspace.fs.stat(uri).then(undefined, (error) => {
    throw error instanceof vscode.FileSystemError && error.code === 'FileNotFound' ? new Error(`There is no ${path} in ${name}`) : error;
  });
  if (type & vscode.FileType.Directory) return openFolder(uri, 'host' in place || path === '/' ? name : `${name}: ${path}`);
  const at = line ? new vscode.Position(line - 1, column - 1) : undefined;
  await vscode.commands.executeCommand('vscode.open', uri, at && { selection: new vscode.Range(at, at) });
}

async function goToFiles({ place, path, line, column }: Wish): Promise<void> {
  const uri = addressForAll(place, path).with({ fragment: line ? `${line},${column ?? 1}` : '' });
  await vscode.commands.executeCommand('_cauldron.go', { files: uri.toString() });
}

/** The other end of `goToFiles`. Undefined if it is no address of ours. */
export function wishIn(address: string): Wish | undefined {
  const uri = vscode.Uri.parse(address);
  const [, line, column] = /^(\d+),(\d+)$/.exec(uri.fragment) ?? [];
  try {
    const [place, path] = placeOf(uri);
    return { place, path, ...(line && { line: Number(line), column: Number(column) }) };
  } catch {
    return undefined;
  }
}

/**
 * Cauldron's own files are the first folder of its own window. Somebody can close it, and then it is back the next
 * time. It is no part of the workspace that VS Code keeps in the browser until this has run once.
 */
export async function openHome(): Promise<void> {
  const uri = addressIn(HOST, HOME);
  // Without a workspace, VS Code would load the page again for it.
  if (!vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.some((folder) => folder.uri.toString() === uri.toString())) return;
  const adding = adds.then(() => addFolder(uri, HOME_NAME, 0));
  adds = adding.catch(() => {});
  await adding;
}

/**
 * Adds the folder to the explorer. `vscode.openFolder` would load the whole page again, and on a normal
 * web page the engine runs in that page. The editor always has a workspace, so that this works: see
 * editor/page/open-editor.ts.
 */
export async function openFolder(uri: vscode.Uri, name: string): Promise<void> {
  if (own) return showFolder(uri);
  if (isOff) {
    const [place, path] = placeOf(uri);
    return goToFiles({ place, path });
  }
  const adding = adds.then(() => addFolder(uri, name));
  adds = adding.catch(() => {});
  await adding;
  await vscode.commands.executeCommand('workbench.view.explorer');
  await vscode.commands.executeCommand('revealInExplorer', uri);
}

/** VS Code refuses a folder while it is still adding another one. */
let adds: Promise<void> = Promise.resolve();

async function addFolder(uri: vscode.Uri, name: string, at?: number): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.some((folder) => folder.uri.toString() === uri.toString())) return;
  let isThere = () => {};
  const added = new Promise<void>((resolve) => (isThere = resolve));
  const listener = vscode.workspace.onDidChangeWorkspaceFolders(isThere);
  try {
    if (!vscode.workspace.updateWorkspaceFolders(at ?? folders.length, 0, { uri, name })) throw new Error(`VS Code cannot open ${uri.path}`);
    // It shows an error of its own if it fails after this. Then the event does not come.
    await Promise.race([added, new Promise((resolve) => setTimeout(resolve, ADDED_WITHIN))]);
  } finally {
    listener.dispose();
  }
}

/** In the window of a container. VS Code would load the page again for a second folder. */
async function showFolder(uri: vscode.Uri): Promise<void> {
  const [place, path] = placeOf(uri);
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.path ?? '/';
  const isInside = 'container' in place && place.container === own?.container && pathBelow(folder, path) !== undefined;
  if (isInside) await vscode.commands.executeCommand('revealInExplorer', uri);
  else await goToFiles({ place, path });
}
