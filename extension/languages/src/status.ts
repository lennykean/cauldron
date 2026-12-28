// The item next to the language in the status bar: what works, and where it runs.

import * as vscode from 'vscode';
import type { Language } from './languages.ts';
import type { Place } from './place.ts';

const ELSEWHERE = 'An installed extension answers';

export class Status implements vscode.Disposable {
  readonly #item: vscode.LanguageStatusItem;

  constructor({ id, name, also = [] }: Language) {
    this.#item = vscode.languages.createLanguageStatusItem(`cauldron.${id}`, [id, ...also].map((language) => ({ language })));
    this.#item.name = name;
    this.#item.text = name;
    this.#item.command = { title: 'Restart', command: 'cauldron.languages.restart' };
  }

  isBusy(busy: boolean): void {
    this.#item.busy = busy;
  }

  isIn({ version, name, stopped, isOwn }: Place): void {
    this.#item.severity = vscode.LanguageStatusSeverity.Information;
    this.#item.text = `${version.split('\n')[0]} in ${name}`;
    this.#item.detail = isOwn && stopped.length ? `${stopped.join(', ')} does not run, so its packages are not known` : undefined;
  }

  hasFailed(why: string): void {
    this.#item.severity = vscode.LanguageStatusSeverity.Warning;
    this.#item.text = why;
    this.#item.detail = undefined;
  }

  /** Then an extension that somebody has installed knows the language, and usually says so with an item of its own. */
  isElsewhere(elsewhere: boolean): void {
    if (!elsewhere && this.#item.text !== ELSEWHERE) return;
    this.#item.severity = vscode.LanguageStatusSeverity.Information;
    this.#item.text = elsewhere ? ELSEWHERE : this.#item.name!;
    this.#item.detail = undefined;
    this.#item.busy = false;
  }

  dispose(): void {
    this.#item.dispose();
  }
}
