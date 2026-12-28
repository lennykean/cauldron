// In the place of VS Code's versionProvider.electron.ts, which looks for the TypeScript of VS Code in a folder next to
// the extension.

import * as fs from 'fs';
import { API } from 'vscode-typescript/tsServer/api';
import { TypeScriptVersion, TypeScriptVersionSource } from 'vscode-typescript/tsServer/versionProvider';
import { DiskTypeScriptVersionProvider as Original } from 'vscode-typescript/tsServer/versionProvider.electron';
import { TYPESCRIPT } from './places.ts';

export class DiskTypeScriptVersionProvider extends Original {
  override get bundledVersion(): TypeScriptVersion {
    const { version } = JSON.parse(fs.readFileSync(`${TYPESCRIPT}/package.json`, 'utf8'));
    return new TypeScriptVersion(TypeScriptVersionSource.Bundled, `${TYPESCRIPT}/lib/tsserver.js`, API.fromVersionString(version), '');
  }
}
