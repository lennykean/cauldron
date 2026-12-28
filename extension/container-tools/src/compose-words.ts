// Suggestions and explanations for somebody who writes a Compose file.

import * as vscode from 'vscode';
import type { DockerStore } from '@cauldron/shared';
import { searchKnown } from '../../../desktop/src/model/known-images.ts';
import { descriptionOf, keysNextTo, namesIn, pathAt, readLine, schemasAt, variantsOf, type Path, type Schema } from './compose-schema.ts';

/** What has names from another part of the file, and which one. */
const SECTIONS: Record<string, string> = { depends_on: 'services', networks: 'networks', volumes: 'volumes', secrets: 'secrets', configs: 'configs' };
/** VS Code asks again when somebody has typed more. */
const MOST_IMAGES = 60;

export class ComposeWords implements vscode.CompletionItemProvider, vscode.HoverProvider {
  readonly #store: DockerStore;

  constructor(store: DockerStore) {
    this.#store = store;
  }

  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const lines = linesOf(document);
    const { key, column } = readLine(lines[position.line]!);
    if (!key || position.character < column || position.character > column + key.length) return undefined;
    const text = descriptionOf(schemasAt([...pathAt(lines, position.line), key]));
    return text ? new vscode.Hover(text, new vscode.Range(position.line, column, position.line, column + key.length)) : undefined;
  }

  provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] | vscode.CompletionList {
    const lines = linesOf(document);
    const path = pathAt(lines, position.line);
    const before = lines[position.line]!.slice(0, position.character);
    const [, key, value = ''] = /^ *(?:- +)*([\w.-]+): +(.*)$/.exec(before) ?? [];
    if (key === 'image') return this.#images(/[\w./:-]*$/.exec(value)![0], position);
    if (key) return /^\[[^\]]*$/.test(value) ? names(lines, [...path, key]) : values(schemasAt([...path, key]));
    if (!/^ *(?:- *)*[\w.-]*$/.test(before)) return [];
    const schemas = schemasAt(path);
    const isItem = path.at(-1) === '-';
    return [...keys(schemas, keysNextTo(lines, position.line)), ...values(schemas), ...names(lines, isItem ? path.slice(0, -1) : path, !isItem)];
  }

  /** What is here already comes first. */
  #images(typed: string, position: vscode.Position): vscode.CompletionList {
    const range = new vscode.Range(position.translate(0, -typed.length), position);
    const here = this.#store.getSnapshot().images.flatMap(({ RepoTags }) => RepoTags ?? []).filter((name) => name !== '<none>:<none>' && name.includes(typed));
    const known = typed.includes(':') ? [] : searchKnown(typed).slice(0, MOST_IMAGES);
    const all = [
      ...here.map((name) => ({ name, detail: 'Already here', documentation: undefined })),
      ...known.map(({ name, description, is_official }) => ({ name, detail: is_official ? 'Official image' : undefined, documentation: description })),
    ];
    const items = all.map(({ name, ...about }, i) => {
      const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Module);
      // The search also finds words in a description. VS Code would only look at the name, and take those out.
      return Object.assign(item, about, { range, filterText: `${typed} ${name}`, sortText: String(i).padStart(3, '0') });
    });
    return new vscode.CompletionList(items, true);
  }
}

const linesOf = (document: vscode.TextDocument) => document.getText().split(/\r?\n/);

function keys(schemas: Schema[], used: Set<string>): vscode.CompletionItem[] {
  const all = new Map(schemas.flatMap(({ properties }) => Object.entries(properties ?? {})));
  return [...all].filter(([key]) => !used.has(key)).map(([key, schema]) => {
    const variants = [...variantsOf(schema)];
    const types = new Set(variants.flatMap(({ type }) => type ?? []));
    const isShort = ['string', 'number', 'integer', 'boolean'].some((type) => types.has(type));
    const item = new vscode.CompletionItem(key, vscode.CompletionItemKind.Property);
    item.documentation = descriptionOf(variants);
    item.insertText = new vscode.SnippetString(`${key}:${isShort ? ' ' : types.has('object') ? '\n  ' : '\n  - '}$0`);
    item.command = { title: 'Suggest', command: 'editor.action.triggerSuggest' };
    return item;
  });
}

function values(schemas: Schema[]): vscode.CompletionItem[] {
  const types = new Set(schemas.flatMap(({ type }) => type ?? []));
  const isSwitch = types.has('boolean') && !types.has('object');
  const all = new Set([...schemas.flatMap((schema) => schema.enum ?? []), ...(isSwitch ? ['true', 'false'] : [])]);
  return [...all].map((value) => new vscode.CompletionItem(value, vscode.CompletionItemKind.Value));
}

/** The other services in `depends_on`, the volumes of the project in `volumes`, and so on. */
function names(lines: string[], [top, service, key = '', ...rest]: Path, isKey = false): vscode.CompletionItem[] {
  const section = SECTIONS[key];
  if (top !== 'services' || !section || rest.length > 0) return [];
  const all = namesIn(lines, section).filter((name) => section !== 'services' || name !== service);
  return all.map((name) => {
    const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Reference);
    // After a volume comes the place where the container sees it.
    if (isKey) item.insertText = `${name}:`;
    else if (section === 'volumes') item.insertText = `${name}:/`;
    return item;
  });
}
