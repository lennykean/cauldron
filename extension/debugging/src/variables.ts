import * as vscode from 'vscode';

/** The variables in a file like `.env`. Nothing if there is no such file. */
export async function readVariables(path: string): Promise<Record<string, string>> {
  const data = await Promise.resolve(vscode.workspace.fs.readFile(vscode.Uri.file(path))).catch(() => undefined);
  return data ? parseVariables(new TextDecoder().decode(data)) : {};
}

/** The same rules as in `node --env-file`: `NAME=value`, with quotes for several lines, and `#` for a comment. */
export function parseVariables(text: string): Record<string, string> {
  const line = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*(?:"((?:\\"|[^"])*)"|'([^']*)'|`([^`]*)`|([^\n#]*))[^\n]*$/gm;
  const found: Record<string, string> = {};
  for (const [, name, double, single, back, plain = ''] of text.replaceAll('\r\n', '\n').matchAll(line)) {
    found[name!] = double !== undefined ? double.replaceAll('\\n', '\n').replaceAll('\\"', '"') : (single ?? back ?? plain.trim());
  }
  return found;
}
