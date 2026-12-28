// The parts of VS Code's Git extension that are used here. build.ts knows where they are, and VS Code checks them.

declare module 'vscode-git/main' {
  import type { ExtensionContext } from 'vscode';
  export function activate(context: ExtensionContext): Promise<unknown>;
  export function deactivate(): Promise<void>;
}

declare module 'vscode-git/api/extension' {
  export class GitExtensionImpl {}
}

declare module 'vscode-git/git' {
  import type { SpawnOptions } from 'child_process';
  export class Git {
    /** All commands go through this one, except those whose output is read while they run. */
    _exec(args: string[], options?: SpawnOptions & { log?: boolean }): Promise<{ stdout: string }>;
  }
  export class GitError {
    constructor(data: { message: string; gitErrorCode: string; gitCommand?: string; gitArgs?: string[] });
    stderr?: string;
  }
}

declare module 'vscode-git/gitEditor' {
  export class GitEditor {
    /** Shows the file, and resolves when its tab is closed. */
    handle(request: { commitMessagePath: string }): Promise<boolean>;
  }
}

declare module 'vscode-git/repository' {
  import type { Disposable, EventEmitter, Uri } from 'vscode';
  export class Repository {
    readonly root: string;
    /** `commonPath` is the folder of the main worktree, if this is another one. */
    readonly dotGit: { path: string; commonPath?: string };
    readonly isRepositoryHuge: false | { limit: number };
    readonly isAttached: boolean;
    readonly _onDidChangeRepository: EventEmitter<Uri>;
    readonly sourceControlDisposables: Disposable[];
    attach(isFolderLocation?: boolean): void;
    whenIdleAndFocused(): Promise<void>;
    status(): Promise<void>;
    /** Those of the paths that Git ignores. */
    checkIgnore(paths: string[]): Promise<Set<string>>;
    onFileChange(uri: Uri): void;
  }
}

declare module 'vscode-git/fileSystemProvider' {
  export class GitFileSystemProvider {
    eventuallyFireChangeEvents(): void;
    fireChangeEvents(): Promise<void>;
  }
}

declare module '*/editor/scripts/paths.mjs' {
  /** The folder with VS Code's sources. */
  export const vscodeDir: string;
  export const desktopExtensionsDir: string;
}
