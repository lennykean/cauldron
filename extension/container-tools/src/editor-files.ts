// Files that come with the editor, and that it opens like those of the container: the types that every program in
// TypeScript has. "Go to Definition" leads there.

import * as vscode from 'vscode';
import { Packs } from '../../sync-files/src/packs.ts';
import { TYPESCRIPT } from '../../typescript/src/places.ts';

export class EditorFiles {
  readonly #extension: vscode.Uri;
  #packs: Promise<Packs> | undefined;

  constructor(extension: vscode.Uri) {
    this.#extension = extension;
  }

  /** Undefined if it is not one of them. */
  async find({ scheme, path }: vscode.Uri): Promise<Uint8Array | undefined> {
    if (scheme !== 'file' || !path.startsWith(`${TYPESCRIPT}/`)) return undefined;
    this.#packs ??= this.#load();
    return (await this.#packs).read(path);
  }

  async #load(): Promise<Packs> {
    const packs = new Packs();
    await packs.load({ folder: TYPESCRIPT, url: vscode.Uri.joinPath(this.#extension, 'typescript/dist/typescript.pack').toString(true) });
    return packs;
  }
}
