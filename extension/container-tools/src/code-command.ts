// Answers `code FILE` (and `--diff`, `--goto`, `--wait`, `-`) from terminals in a project's container:
// see "The link to the editor" in cli/tools/README.md.

import * as vscode from 'vscode';
import type { Command } from '../../../cli/tools/editor-link.ts';
import { parseCodeArgs, splitLocation, type Target } from './code-args.ts';

const USAGE = `Usage: code [options] [paths...]

Options:
  -g, --goto FILE[:LINE[:COL]]  Open a file at a line and column
  -d, --diff LEFT RIGHT         Compare two files
  -w, --wait                    Wait until the opened tab closes
  -r, --reuse-window            Open in this window (default)
  -                             Read standard input into a new tab
  -h, --help                    Show this help
`;

export async function openCode({ arguments: args, folder, input, signal, output, errors }: Command): Promise<number> {
  const parsed = parseCodeArgs(args, folder);
  if (parsed.kind === 'help') {
    output(USAGE);
    return 0;
  }
  if (parsed.kind === 'error') {
    errors(`${parsed.message}\n`);
    return 1;
  }
  try {
    if (parsed.kind === 'stdin') {
      const content = await readText(input, signal);
      if (signal.aborted) return 130;
      const doc = await vscode.workspace.openTextDocument({ content });
      await vscode.window.showTextDocument(doc, { preview: false });
      if (parsed.wait) {
        const target = doc.uri.toString();
        return waitUntilClosed((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === target, signal);
      }
      return 0;
    }
    if (parsed.kind === 'diff') {
      const left = vscode.Uri.file(parsed.left);
      const right = vscode.Uri.file(parsed.right);
      await vscode.commands.executeCommand('vscode.diff', left, right, undefined, { preview: false });
      if (parsed.wait) {
        const leftUri = left.toString();
        const rightUri = right.toString();
        return waitUntilClosed(
          (tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.original.toString() === leftUri && tab.input.modified.toString() === rightUri,
          signal,
        );
      }
      return 0;
    }

    const watched: string[] = [];
    for (const target of parsed.targets) {
      watched.push(...(await openTarget(target, parsed.goto, folder)));
    }
    if (parsed.wait && watched.length > 0) {
      const open = new Set(watched);
      return waitUntilClosed((tab) => {
        const uri = uriOfTab(tab);
        return uri !== undefined && open.has(uri);
      }, signal);
    }
    return 0;
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
    errors(`code: ${message}\n`);
    return 1;
  }
}

async function openTarget(target: Target, goto: boolean, folder: string): Promise<string[]> {
  let uri = vscode.Uri.file(target.path);
  let line = target.line;
  let column = target.column;
  const shownPath = displayPath(target.path, folder);
  let stat = await statOf(uri, shownPath);

  // Even without -g, accept `file:line[:col]` when the literal filename does not exist.
  if (!stat && !goto) {
    const split = splitLocation(target.path);
    if (split.line !== undefined) {
      const candidate = vscode.Uri.file(split.path);
      const candidateStat = await statOf(candidate, displayPath(split.path, folder));
      if (candidateStat) {
        uri = candidate;
        stat = candidateStat;
        line = split.line;
        column = split.column;
      }
    }
  }

  if (stat && (stat.type & vscode.FileType.Directory)) {
    if (!vscode.workspace.getWorkspaceFolder(uri)) {
      throw new Error(`${shownPath} is a folder outside this environment`);
    }
    await vscode.commands.executeCommand('revealInExplorer', uri);
    return [];
  }

  const at = line ? new vscode.Position(line - 1, (column ?? 1) - 1) : undefined;
  const selection = at ? new vscode.Range(at, at) : undefined;
  try {
    if (!stat) {
      const untitled = uri.with({ scheme: 'untitled' });
      const doc = await vscode.workspace.openTextDocument(untitled);
      await vscode.window.showTextDocument(doc, { preview: false, ...(selection && { selection }) });
      // Saving an untitled file replaces the tab's URI with the `file:` URI, so watch both until the tab closes.
      return [doc.uri.toString(), uri.toString()];
    }
    await vscode.commands.executeCommand('vscode.open', uri, { preview: false, ...(selection && { selection }) });
    return [uri.toString()];
  } catch (error) {
    if (error instanceof vscode.FileSystemError) throw formatFsError(error, displayPath(uri.path, folder));
    throw error;
  }
}

function displayPath(filePath: string, folder: string): string {
  const prefix = folder.endsWith('/') ? folder : `${folder}/`;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
}

function formatFsError(error: vscode.FileSystemError, shownPath: string): Error {
  const reason =
    error.code === 'FileNotADirectory' ? 'not a folder' :
    error.code === 'NoPermissions' ? 'permission denied' :
    error.code === 'FileIsADirectory' ? 'is a folder' :
    error.code === 'FileExists' ? 'already exists' :
    error.code === 'Unavailable' ? 'file is unavailable' :
    error.message && !error.message.startsWith('file://') ? error.message :
    error.code || 'cannot read file';
  return new Error(`cannot open ${shownPath}: ${reason}`);
}

async function statOf(uri: vscode.Uri, shownPath: string): Promise<vscode.FileStat | undefined> {
  try {
    return await vscode.workspace.fs.stat(uri);
  } catch (error) {
    if (error instanceof vscode.FileSystemError) {
      if (error.code === 'FileNotFound') return undefined;
      throw formatFsError(error, shownPath);
    }
    throw error;
  }
}

async function readText(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const all = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(all);
}

function uriOfTab(tab: vscode.Tab): string | undefined {
  if (tab.input instanceof vscode.TabInputText) return tab.input.uri.toString();
  if (tab.input instanceof vscode.TabInputCustom) return tab.input.uri.toString();
  if (tab.input instanceof vscode.TabInputNotebook) return tab.input.uri.toString();
  return undefined;
}

function waitUntilClosed(matches: (tab: vscode.Tab) => boolean, signal: AbortSignal): Promise<number> {
  const hasAny = () => vscode.window.tabGroups.all.some((group) => group.tabs.some(matches));
  if (signal.aborted) return Promise.resolve(130);
  if (!hasAny()) return Promise.reject(new Error('no editor tab opened to wait for'));
  return new Promise<number>((resolve) => {
    const done = (code: number) => {
      listener.dispose();
      signal.removeEventListener('abort', onAbort);
      resolve(code);
    };
    const onAbort = () => done(130);
    const listener = vscode.window.tabGroups.onDidChangeTabs(() => {
      if (!hasAny()) done(0);
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
