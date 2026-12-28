// The search for files and for text in containers and volumes. VS Code leaves it to whoever has the files.

import * as vscode from 'vscode';
import type { AnyPlace } from '@cauldron/api-client';
import type { PlaceFiles } from './files.ts';
import { addressIn, placeOf } from './folders.ts';
import { glob } from './glob.ts';

/** How many requests go on at the same time. */
const AT_ONCE = 16;
/** The root folder of a large image has more files than anybody looks through. */
const MOST_FILES = 100_000;
/** In bytes. Larger files are hardly ever text that somebody has written. */
const LARGEST = 1024 * 1024;
/** The kernel makes these up. */
const NOT_ON_DISK = new Set(['/proc', '/sys', '/dev']);

interface Found {
  uri: vscode.Uri;
  size?: number;
}

export class PlaceSearch implements vscode.FileSearchProvider2, vscode.TextSearchProvider2 {
  readonly #filesOf: (place: AnyPlace) => Promise<PlaceFiles>;
  /** VS Code asks again after each key that somebody presses, and says that it is the same search. */
  readonly #listed = new WeakMap<object, Map<string, Promise<vscode.Uri[]>>>();

  constructor(filesOf: (place: AnyPlace) => Promise<PlaceFiles>) {
    this.#filesOf = filesOf;
  }

  /** Files with these letters in their path, in this order. VS Code puts the best ones first. */
  async provideFileSearchResults(pattern: string, { folderOptions, maxResults, session }: vscode.FileSearchProviderOptions, token: vscode.CancellationToken): Promise<vscode.Uri[]> {
    const letters = [...pattern.toLowerCase().replaceAll(' ', '')];
    const found: vscode.Uri[] = [];
    for (const options of folderOptions) {
      const start = options.folder.path.length;
      for (const uri of await this.#list(options, session)) {
        if (token.isCancellationRequested || found.length >= maxResults) return found;
        const path = uri.path.slice(start).toLowerCase();
        let at = -1;
        if (letters.every((letter) => (at = path.indexOf(letter, at + 1)) >= 0)) found.push(uri);
      }
    }
    return found;
  }

  /** There is no session when an extension looks for files. */
  #list(options: vscode.SearchFolderOptions, session: object | undefined): Promise<vscode.Uri[]> {
    if (!session) return listed(this.#walk(options));
    const lists = this.#listed.get(session) ?? new Map<string, Promise<vscode.Uri[]>>();
    this.#listed.set(session, lists);
    const { folder, includes, excludes } = options;
    const key = JSON.stringify([folder, includes, excludes]);
    const list = lists.get(key) ?? listed(this.#walk(options));
    lists.set(key, list);
    return list;
  }

  async provideTextSearchResults(
    query: vscode.TextSearchQuery2,
    { folderOptions, maxResults, maxFileSize = LARGEST, previewOptions }: vscode.TextSearchProviderOptions,
    progress: vscode.Progress<vscode.TextSearchMatch2>,
    token: vscode.CancellationToken,
  ): Promise<vscode.TextSearchComplete2> {
    const expression = expressionOf(query);
    let count = 0;
    const isDone = () => token.isCancellationRequested || count >= maxResults;
    for (const options of folderOptions) {
      const files = await this.#filesOf(placeOf(options.folder)[0]);
      await severalAtOnce(this.#walk(options, isDone), async ({ uri, size = 0 }) => {
        if (size > maxFileSize) return;
        const bytes = await files.readFile(...placeOf(uri)).catch(() => undefined);
        // A text has no zeros.
        if (!bytes || bytes.length > maxFileSize || bytes.subarray(0, 8000).includes(0)) return;
        for (const match of matchesIn(uri, new TextDecoder().decode(bytes), expression, previewOptions.charsPerLine)) {
          if (isDone()) return;
          progress.report(match);
          count++;
        }
      });
    }
    return { limitHit: count >= maxResults };
  }

  /** All files in a folder, and those near its top first. */
  async *#walk({ folder, includes, excludes }: vscode.SearchFolderOptions, isDone = () => false): AsyncGenerator<Found> {
    const [place, top] = placeOf(folder);
    const files = await this.#filesOf(place);
    const inside = top.endsWith('/') ? top.length : top.length + 1;
    const wanted = includes.map(glob);
    const unwanted = excludes.map((pattern) => glob(typeof pattern === 'string' ? pattern : pattern.pattern));
    const folders = [top];
    while (folders.length > 0) {
      const some = folders.splice(0, AT_ONCE);
      const lists = await Promise.all(some.map((path) => files.readDirectory(place, path).catch(() => [])));
      for (const [index, entries] of lists.entries()) {
        for (const { name, kind, symlink, size } of entries) {
          if (isDone()) return;
          const path = `${some[index]!.replace(/\/$/, '')}/${name}`;
          const below = path.slice(inside);
          if (unwanted.some((pattern) => pattern.test(below)) || ('container' in place && NOT_ON_DISK.has(path))) continue;
          // A link can lead to a folder that it is in.
          if (kind === 'directory' && !symlink) folders.push(path);
          else if (kind === 'file' && (wanted.length === 0 || wanted.some((pattern) => pattern.test(below)))) yield { uri: addressIn(place, path), size };
        }
      }
    }
  }
}

async function listed(files: AsyncGenerator<Found>): Promise<vscode.Uri[]> {
  const list: vscode.Uri[] = [];
  for await (const { uri } of files) if (list.push(uri) >= MOST_FILES) break;
  return list;
}

async function severalAtOnce<T>(items: AsyncGenerator<T>, work: (item: T) => Promise<void>): Promise<void> {
  const worker = async () => {
    for await (const item of items) await work(item);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
}

function expressionOf({ pattern, isRegExp, isWordMatch, isCaseSensitive }: vscode.TextSearchQuery2): RegExp {
  const source = isRegExp ? pattern : RegExp.escape(pattern);
  return new RegExp(isWordMatch ? `\\b(?:${source})\\b` : source, isCaseSensitive ? 'g' : 'gi');
}

function* matchesIn(uri: vscode.Uri, text: string, expression: RegExp, longest: number): Generator<vscode.TextSearchMatch2> {
  for (const [number, line] of text.split(/\r?\n/).entries()) {
    for (const { index, 0: found } of line.matchAll(expression)) {
      if (!found) continue;
      const end = index + found.length;
      // Some files are a single line, and nobody wants to see all of that.
      const start = end <= longest ? 0 : index;
      const ranges = [{ sourceRange: new vscode.Range(number, index, number, end), previewRange: new vscode.Range(0, index - start, 0, Math.min(end - start, longest)) }];
      yield new vscode.TextSearchMatch2(uri, ranges, line.slice(start, start + longest));
    }
  }
}
