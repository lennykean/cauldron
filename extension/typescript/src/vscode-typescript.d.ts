// The parts of VS Code's extension that are used here. build.ts says where they are.

declare module 'vscode-typescript/extension' {
  import type { ExtensionContext } from 'vscode';
  export function activate(context: ExtensionContext): unknown;
  export function deactivate(): Promise<void>;
}

declare module 'vscode-typescript/tsServer/api' {
  export class API {
    static fromVersionString(version: string): API;
  }
}

declare module 'vscode-typescript/tsServer/versionProvider' {
  import type { API } from 'vscode-typescript/tsServer/api';
  export const TypeScriptVersionSource: { Bundled: 'bundled' };
  export class TypeScriptVersion {
    constructor(source: string, path: string, apiVersion: API | undefined, pathLabel: string);
  }
}

declare module 'vscode-typescript/tsServer/versionProvider.electron' {
  import type { TypeScriptVersion } from 'vscode-typescript/tsServer/versionProvider';
  export class DiskTypeScriptVersionProvider {
    get bundledVersion(): TypeScriptVersion;
  }
}
