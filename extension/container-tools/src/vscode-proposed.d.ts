// Types for the VS Code proposed APIs listed in manifest.ts (`enabledApiProposals`).

import * as vscode from 'vscode';

declare module 'vscode' {
  // ipc
  export interface MessagePassingProtocol {
    readonly onDidReceiveMessage: Event<any>;
    postMessage(message: any): void;
  }

  export interface ExtensionContext {
    readonly messagePassingProtocol?: MessagePassingProtocol;
  }

  // fsChunks
  export interface FileSystemProvider {
    open?(resource: Uri, options: { create: boolean }): number | Thenable<number>;
    close?(fd: number): void | Thenable<void>;
    read?(fd: number, pos: number, data: Uint8Array, offset: number, length: number): number | Thenable<number>;
    write?(fd: number, pos: number, data: Uint8Array, offset: number, length: number): number | Thenable<number>;
  }

  // treeViewActiveItem
  export interface TreeView<T> {
    readonly activeItem: T | undefined;
  }

  // fileSearchProvider2 & textSearchProvider2
  export interface SearchFolderOptions {
    folder: Uri;
    includes: string[];
    excludes: GlobPattern[];
  }

  export interface FileSearchProviderOptions {
    folderOptions: SearchFolderOptions[];
    /** The same for all searches while somebody types. */
    session: object;
    maxResults: number;
  }

  export interface FileSearchProvider2 {
    /** Without a pattern, VS Code wants all files. */
    provideFileSearchResults(pattern: string, options: FileSearchProviderOptions, token: CancellationToken): ProviderResult<Uri[]>;
  }

  export interface TextSearchQuery2 {
    pattern: string;
    isRegExp?: boolean;
    isCaseSensitive?: boolean;
    isWordMatch?: boolean;
  }

  export interface TextSearchProviderOptions {
    folderOptions: SearchFolderOptions[];
    maxResults: number;
    maxFileSize: number | undefined;
    previewOptions: { matchLines: number; charsPerLine: number };
  }

  export class TextSearchMatch2 {
    constructor(uri: Uri, ranges: { sourceRange: Range; previewRange: Range }[], previewText: string);
  }

  export interface TextSearchComplete2 {
    limitHit?: boolean;
  }

  export interface TextSearchProvider2 {
    provideTextSearchResults(query: TextSearchQuery2, options: TextSearchProviderOptions, progress: Progress<TextSearchMatch2>, token: CancellationToken): ProviderResult<TextSearchComplete2>;
  }

  export namespace workspace {
    export function registerFileSearchProvider2(scheme: string, provider: FileSearchProvider2): Disposable;
    export function registerTextSearchProvider2(scheme: string, provider: TextSearchProvider2): Disposable;
  }
}
