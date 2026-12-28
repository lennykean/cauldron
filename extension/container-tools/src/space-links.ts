// Words about room in the output of programs lead to the page that shows what takes it.

import * as vscode from 'vscode';

interface SpaceLink extends vscode.TerminalLink {
  find: string;
}

/** What the system says about a full disk, in every program that repeats it. */
const FULL = /No space left on device/i;
/** The lines of `docker system df`, with their numbers, and what one would look for. */
const KINDS: Record<string, string> = { Images: 'image', Containers: 'container', 'Local Volumes': 'volume', 'Build Cache': 'build' };
const LINE_OF_DF = /^(Images|Containers|Local Volumes|Build Cache)\s+\d+\s+\d+\s+[\d.]+ ?[kMGT]?B\b/;

export function linksIn(line: string): { startIndex: number; length: number; find: string }[] {
  const full = FULL.exec(line);
  if (full) return [{ startIndex: full.index, length: full[0].length, find: '' }];
  const [, kind] = LINE_OF_DF.exec(line) ?? [];
  return kind ? [{ startIndex: 0, length: kind.length, find: KINDS[kind]! }] : [];
}

export const spaceLinks: vscode.TerminalLinkProvider<SpaceLink> = {
  provideTerminalLinks: ({ line }) => linksIn(line).map((link) => ({ ...link, tooltip: 'Show what takes space' })),
  handleTerminalLink: ({ find }) => void vscode.commands.executeCommand('cauldron.show', { view: 'space', params: find ? { find } : {} }),
};
