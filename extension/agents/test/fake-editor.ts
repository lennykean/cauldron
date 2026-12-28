// An editor for tests, without a window.

import type { Decision, Editor, OpenFile, Problem, Selection, Suggestion, View } from '../src/editor.ts';

export class FakeEditor implements Editor {
  readonly folders = ['/work'];
  readonly #listeners = new Set<() => void>();
  #selection: Selection | undefined;
  #files: OpenFile[] = [];
  found: Problem[] = [];
  /** By path. */
  readonly contents: Record<string, string> = {};
  /** What agents suggest right now. */
  readonly suggestions: (Suggestion & { decide(decision: Decision): void })[] = [];

  /** Selects something in a file, as somebody would do it. */
  select(path: string, line: number, text = '', character = 0): void {
    const start = { line, character };
    this.#selection = { path, text, start, end: { line, character: character + text.length } };
    this.#files = [{ path, isActive: true, isChanged: false }, ...this.#files.filter((file) => file.path !== path).map((file) => ({ ...file, isActive: false }))];
    for (const listener of this.#listeners) listener();
  }

  get listeners(): number {
    return this.#listeners.size;
  }

  selection(): Selection | undefined {
    return this.#selection;
  }

  view(): View | undefined {
    const path = this.#files[0]?.path;
    if (path === undefined) return undefined;
    const lines = (this.contents[path] ?? '').split('\n');
    return { path, first: 0, lines, count: lines.length, isChanged: false };
  }

  async read(path: string): Promise<string[]> {
    if (!(path in this.contents)) throw new Error('ENOENT');
    return this.contents[path]!.split('\n');
  }

  files(): OpenFile[] {
    return this.#files;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  problems(path?: string): Problem[] {
    return this.found.filter((problem) => !path || problem.path === path);
  }

  suggest(suggestion: Suggestion, signal: AbortSignal): Promise<Decision> {
    const { promise, resolve, reject } = Promise.withResolvers<Decision>();
    const shown = { ...suggestion, decide: resolve };
    this.suggestions.push(shown);
    signal.addEventListener('abort', () => reject(signal.reason));
    const remove = () => void this.suggestions.splice(this.suggestions.indexOf(shown), 1);
    promise.then(remove, remove);
    return promise;
  }
}
