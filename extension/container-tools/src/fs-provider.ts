// Files of containers and volumes for VS Code. Their addresses are in folders.ts.

import * as vscode from 'vscode';
import type { CauldronClient, AnyPlace } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { Changes } from './changes.ts';
import type { EditorFiles } from './editor-files.ts';
import { ContainerFileError, copyFiles, isSamePlace, type EntryKind, type PlaceFiles } from './files.ts';
import { placeOf } from './folders.ts';
import { OpenFiles } from './open-files.ts';

export class PlaceFileSystemProvider implements vscode.FileSystemProvider {
  readonly #filesOf: (place: AnyPlace) => Promise<PlaceFiles>;
  readonly #onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.#onDidChangeFile.event;
  readonly #changes: Changes;
  readonly #editorFiles: EditorFiles;
  readonly #open = new OpenFiles();
  /** Those that VS Code is writing, for the news when it has finished. */
  readonly #written = new Map<number, vscode.FileChangeEvent>();

  constructor(cauldron: CauldronClient, filesOf: (place: AnyPlace) => Promise<PlaceFiles>, editorFiles: EditorFiles) {
    this.#filesOf = filesOf;
    this.#editorFiles = editorFiles;
    this.#changes = new Changes(cauldron, filesOf, (events) => this.#onDidChangeFile.fire(events));
  }

  /** Its container is there now, and has more than the volume. */
  followAgain(): void {
    this.#changes.followAgain();
  }

  dispose(): void {
    this.#changes.dispose();
    this.#onDidChangeFile.dispose();
  }

  watch(uri: vscode.Uri, options: { recursive: boolean; excludes: readonly string[] }): vscode.Disposable {
    return this.#changes.follow(uri, options);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const own = await this.#editorFiles.find(uri);
    if (own) return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: own.length, permissions: vscode.FilePermission.Readonly };
    const { kind, symlink, ...rest } = await this.#use(uri, (files, place, path) => files.stat(place, path));
    return { type: toFileType(kind, symlink), ...rest };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const entries = await this.#use(uri, (files, place, path) => files.readDirectory(place, path));
    this.#changes.remember(uri, entries);
    return entries.map(({ name, kind, symlink }) => [name, toFileType(kind, symlink)]);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.#use(uri, (files, place, path) => files.createDirectory(place, path));
    this.#onDidChangeFile.fire([{ type: vscode.FileChangeType.Created, uri }]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return (await this.#editorFiles.find(uri)) ?? this.#use(uri, (files, place, path) => files.readFile(place, path));
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const existed = await this.stat(uri).then(() => true, () => false);
    await this.#use(uri, (files, place, path) => files.writeFile(place, path, content, options));
    this.#onDidChangeFile.fire([{ type: existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
  }

  // VS Code takes these for big files, for example when somebody drops one on the explorer.

  open(uri: vscode.Uri, { create }: { create: boolean }): Promise<number> {
    return this.#use(uri, async (files, place, path) => {
      if (!create) {
        const own = await this.#editorFiles.find(uri);
        return this.#open.read(async () => (own ? new Blob([own as Uint8Array<ArrayBuffer>]).stream() : files.readStream(place, path)));
      }
      const existed = await files.stat(place, path).then(() => true, () => false);
      const id = this.#open.write((data) => files.writeStream(place, path, data));
      this.#written.set(id, { type: existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri });
      return id;
    });
  }

  read(id: number, position: number, data: Uint8Array, offset: number, length: number): Promise<number> {
    return this.#open.readInto(id, position, data.subarray(offset, offset + length));
  }

  async write(id: number, position: number, data: Uint8Array, offset: number, length: number): Promise<number> {
    const uri = this.#written.get(id)?.uri;
    return this.#open.writeFrom(id, position, data.subarray(offset, offset + length)).catch((error) => {
      throw uri ? asVSCodeError(error, uri) : error;
    });
  }

  async close(id: number): Promise<void> {
    const event = this.#written.get(id);
    this.#written.delete(id);
    try {
      await this.#open.close(id);
    } catch (error) {
      throw event ? asVSCodeError(error, event.uri) : error;
    }
    if (event) this.#onDidChangeFile.fire([event]);
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    await this.#use(uri, (files, place, path) => files.delete(place, path, options));
    this.#onDidChangeFile.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  /** Without this, VS Code would copy the contents one by one, and permissions and links would get lost. */
  async copy(source: vscode.Uri, destination: vscode.Uri, { overwrite }: { overwrite: boolean }): Promise<void> {
    const [target, to] = placeOf(destination);
    await this.#use(source, (_, place, path) => copyFiles(this.#filesOf, place, path, target, to, { overwrite, move: false }));
    this.#onDidChangeFile.fire([{ type: vscode.FileChangeType.Created, uri: destination }]);
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const [target, to] = placeOf(newUri);
    await this.#use(oldUri, async (files, place, path) => {
      if (isSamePlace(place, target)) return files.rename(place, path, to, options);
      await copyFiles(this.#filesOf, place, path, target, to, { ...options, move: true });
    });
    this.#onDidChangeFile.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }

  async #use<T>(uri: vscode.Uri, action: (files: PlaceFiles, place: AnyPlace, path: string) => Promise<T>): Promise<T> {
    const [place, path] = placeOf(uri);
    try {
      return await action(await this.#filesOf(place), place, path);
    } catch (error) {
      throw asVSCodeError(error, uri);
    }
  }
}

function toFileType(kind: EntryKind, symlink: boolean): vscode.FileType {
  const base = kind === 'directory' ? vscode.FileType.Directory : kind === 'file' ? vscode.FileType.File : vscode.FileType.Unknown;
  return symlink ? base | vscode.FileType.SymbolicLink : base;
}

function asVSCodeError(error: unknown, uri: vscode.Uri): vscode.FileSystemError {
  if (error instanceof vscode.FileSystemError) return error;
  switch (error instanceof ContainerFileError ? error.code : undefined) {
    case 'FileNotFound':
      return vscode.FileSystemError.FileNotFound(uri);
    case 'FileExists':
      return vscode.FileSystemError.FileExists(uri);
    case 'FileIsADirectory':
      return vscode.FileSystemError.FileIsADirectory(uri);
    case 'FileNotADirectory':
      return vscode.FileSystemError.FileNotADirectory(uri);
    case 'NoPermissions':
      return vscode.FileSystemError.NoPermissions(messageOf(error));
    default:
      return vscode.FileSystemError.Unavailable(messageOf(error));
  }
}
