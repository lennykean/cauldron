// What agents see of VS Code, and how their suggestions are shown in it.

import * as vscode from 'vscode';
import type { Decision, Editor, OpenFile, Problem, Selection, Severity, Suggestion, View } from '../../../agents/src/editor.ts';

const SCHEME = 'cauldron-suggestion';
const ACCEPT = 'cauldron.agents.accept';
const REJECT = 'cauldron.agents.reject';
/** The buttons at a comparison ask for this. */
const HAS_SUGGESTION = 'cauldron.hasSuggestion';
/** Nobody wants to hear of each letter. */
const PAUSE = 100;

const SEVERITIES: Record<vscode.DiagnosticSeverity, Severity> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  [vscode.DiagnosticSeverity.Hint]: 'hint',
};

interface Shown extends Suggestion {
  decide(decision: Decision): void;
}

export class VisibleEditor implements Editor {
  readonly folders: readonly string[];
  readonly #subscriptions: vscode.Disposable[];
  readonly #changed = new vscode.EventEmitter<void>();
  /** The last one that showed a file. A terminal or a view in front does not take it away. */
  #last: vscode.TextEditor | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** By the address of the right side. */
  readonly #suggestions = new Map<string, Shown>();
  #count = 0;

  constructor(folder: string) {
    this.folders = [folder];
    this.#look(vscode.window.activeTextEditor);
    this.#subscriptions = [
      this.#changed,
      vscode.window.onDidChangeActiveTextEditor((editor) => this.#look(editor)),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => textEditor === vscode.window.activeTextEditor && this.#look(textEditor)),
      vscode.window.tabGroups.onDidChangeTabs(({ closed }) => {
        for (const tab of closed) this.#suggestions.get(addressIn(tab))?.decide({ isAccepted: false });
        this.#say();
      }),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.#showButtons()),
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: (uri) => this.#suggestions.get(uri.toString())?.text ?? '' }),
      vscode.commands.registerCommand(ACCEPT, () => this.#decide(true)),
      vscode.commands.registerCommand(REJECT, () => this.#decide(false)),
    ];
  }

  dispose(): void {
    clearTimeout(this.#timer);
    for (const { dispose } of this.#subscriptions.map((one) => ({ dispose: () => one.dispose() }))) dispose();
  }

  selection(): Selection | undefined {
    if (!this.#last) return undefined;
    const { document, selection } = this.#last;
    return { path: document.uri.path, text: document.getText(selection), start: place(selection.start), end: place(selection.end) };
  }

  view(): View | undefined {
    if (!this.#last) return undefined;
    const { document, visibleRanges } = this.#last;
    const [first, last] = [visibleRanges[0]?.start.line ?? 0, visibleRanges.at(-1)?.end.line ?? 0];
    const lines = Array.from({ length: last - first + 1 }, (_, i) => document.lineAt(first + i).text);
    return { path: document.uri.path, first, lines, count: document.lineCount, isChanged: document.isDirty };
  }

  async read(path: string): Promise<string[]> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    return Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);
  }

  files(): OpenFile[] {
    const files = new Map<string, OpenFile>();
    const { activeTabGroup, all } = vscode.window.tabGroups;
    for (const group of [activeTabGroup, ...all.filter((one) => one !== activeTabGroup)]) {
      for (const tab of group.tabs) {
        if (!(tab.input instanceof vscode.TabInputText) || tab.input.uri.scheme !== 'file') continue;
        const { path } = tab.input.uri;
        const file = { path, isActive: tab.isActive && group === activeTabGroup, isChanged: tab.isDirty };
        if (file.isActive || !files.has(path)) files.set(path, file);
      }
    }
    return [...files.values()].sort((a, b) => Number(b.isActive) - Number(a.isActive));
  }

  onChange(listener: () => void): () => void {
    const { dispose } = this.#changed.event(listener);
    return dispose;
  }

  problems(path?: string): Problem[] {
    const found = path === undefined ? vscode.languages.getDiagnostics() : [[vscode.Uri.file(path), vscode.languages.getDiagnostics(vscode.Uri.file(path))] as const];
    return found
      .filter(([uri]) => uri.scheme === 'file')
      .flatMap(([uri, all]) =>
        all.map(({ message, severity, range, source, code }) => ({
          path: uri.path,
          message,
          severity: SEVERITIES[severity],
          start: place(range.start),
          end: place(range.end),
          source,
          code: code === undefined ? undefined : String(typeof code === 'object' ? code.value : code),
        })),
      );
  }

  async suggest({ path, text }: Suggestion, signal: AbortSignal): Promise<Decision> {
    signal.throwIfAborted();
    const file = vscode.Uri.file(path);
    // The end of the path decides about the colors.
    const right = file.with({ scheme: SCHEME, query: String(++this.#count) });
    const decided = Promise.withResolvers<Decision>();
    const stop = () => decided.reject(signal.reason);
    signal.addEventListener('abort', stop);
    this.#suggestions.set(right.toString(), { path, text, decide: decided.resolve });
    try {
      const left = (await isThere(file)) ? file : file.with({ scheme: SCHEME, query: '' });
      // They may be typing in the terminal of the agent, where it asks the same. And as a preview, it would take the
      // place of the file that they look at.
      await vscode.commands.executeCommand('vscode.diff', left, right, `${vscode.workspace.asRelativePath(file)} (suggested)`, { preserveFocus: true, preview: false });
      this.#showButtons();
      return await decided.promise;
    } finally {
      signal.removeEventListener('abort', stop);
      this.#suggestions.delete(right.toString());
      const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => addressIn(tab) === right.toString());
      if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
      this.#showButtons();
    }
  }

  #decide(isAccepted: boolean): void {
    const shown = this.#suggestions.get(addressIn(vscode.window.tabGroups.activeTabGroup.activeTab));
    shown?.decide(isAccepted ? { isAccepted, text: shown.text } : { isAccepted });
  }

  #showButtons(): void {
    const isShown = this.#suggestions.has(addressIn(vscode.window.tabGroups.activeTabGroup.activeTab));
    void vscode.commands.executeCommand('setContext', HAS_SUGGESTION, isShown);
  }

  #look(editor: vscode.TextEditor | undefined): void {
    this.#showButtons();
    if (editor?.document.uri.scheme !== 'file') return;
    this.#last = editor;
    this.#say();
  }

  #say(): void {
    this.#showButtons();
    // Its tab is closed.
    if (this.#last?.document.isClosed) this.#last = undefined;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#changed.fire(), PAUSE);
  }
}

const place = ({ line, character }: vscode.Position) => ({ line, character });

const addressIn = (tab: vscode.Tab | undefined): string => (tab?.input instanceof vscode.TabInputTextDiff ? tab.input.modified.toString() : '');

const isThere = (uri: vscode.Uri): Promise<boolean> => Promise.resolve(vscode.workspace.fs.stat(uri)).then(() => true, () => false);
