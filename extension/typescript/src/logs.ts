// In the place of VS Code's logDirectoryProvider.electron.ts. Its folder for logs is not in the container, and only a
// server whose log somebody has turned on writes one.

import * as fs from 'fs';
import * as vscode from 'vscode';

export class NodeLogDirectoryProvider {
  getNewLogDirectory(): vscode.Uri {
    return vscode.Uri.file(fs.mkdtempSync('/tmp/tsserver-log-'));
  }
}
