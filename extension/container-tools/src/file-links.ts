// Names of files in the output of Cauldron's own terminal lead to the files. VS Code would look for them on this PC.

import * as vscode from 'vscode';
import type { AnyPlace } from '@cauldron/api-client';
import { HOME, openWish } from './folders.ts';

/** Only what cannot be anything else: `ls` says no folder, and a word alone is often no file. `/volumes/NAME` is a volume there. */
const PATH = /(?<![\w.:/~-])(?:~|\/root|\/volumes\/[\w.-]+)(?:\/[\w.@+=,%-]+)*\/?(?=$|[\s:;,'")\]])/g;

export function pathsIn(line: string): { startIndex: number; length: number; place: AnyPlace; path: string }[] {
  return [...line.matchAll(PATH)].flatMap(({ 0: text, index }) => {
    // A sentence can end with it.
    const name = text.replace(/[,.]+$/, '');
    // `~` alone is part of every prompt.
    return name === '~' ? [] : [{ startIndex: index, length: name.length, ...placeIn(name.replace(/\/$/, '')) }];
  });
}

function placeIn(text: string): { place: AnyPlace; path: string } {
  const [, volume, inside] = /^\/volumes\/([^/]+)(\/.*)?$/.exec(text) ?? [];
  if (volume) return { place: { volume }, path: inside ?? '/' };
  return { place: { host: true }, path: text.replace(/^~/, HOME) };
}

interface FileLink extends vscode.TerminalLink {
  place: AnyPlace;
  path: string;
}

export function fileLinks(isOwn: (terminal: vscode.Terminal) => boolean, isThere: (place: AnyPlace, path: string) => Promise<boolean>, nameOf: (place: AnyPlace) => string): vscode.TerminalLinkProvider<FileLink> {
  return {
    async provideTerminalLinks({ line, terminal }) {
      if (!isOwn(terminal)) return [];
      const found = await Promise.all(pathsIn(line).map(async (link) => ((await isThere(link.place, link.path)) ? [{ ...link, tooltip: 'Open' }] : [])));
      return found.flat();
    },
    handleTerminalLink: ({ place, path }) => openWish({ place, path }, nameOf),
  };
}
