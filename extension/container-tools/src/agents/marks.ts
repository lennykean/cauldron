// Shows the places that agents point at: numbers in the code, and the list in the tab "Marks" of the panel.

import * as vscode from 'vscode';
import type { CauldronClient } from '@cauldron/api-client';
import type { AgentMark } from '../../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import { AGENT, SESSION } from '../../agents/labels.ts';
import { Marks, type Answer, type Mark, type MarksState } from '../../../agents/src/marks.ts';
import { showError } from '../messages.ts';

const VIEW = 'cauldron.marks';
/** In the memory of the project. */
const MEMORY = 'agents.marks';
/** Keys, menus and the tab ask for this. */
const HAS_MARKS = 'cauldron.hasMarks';
/** For the line below the terminal of the agent: `2/5`. */
const PLACE = 'cauldron.marks';
const PATIENCE = 500;

type Item = { answer: Answer; mark?: Mark };

export class MarksInEditor implements vscode.TreeDataProvider<Item> {
  readonly marks: Marks;
  readonly #memory: vscode.Memento;
  readonly #changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.#changed.event;
  readonly #view: vscode.TreeView<Item>;
  /** By number: each has a picture of its own. */
  readonly #looks = new Map<number, vscode.TextEditorDecorationType>();
  readonly #subscriptions: vscode.Disposable[];
  readonly #stopped = new AbortController();
  #edits: Promise<void> = Promise.resolve();

  constructor(memory: vscode.Memento) {
    this.#memory = memory;
    this.marks = new Marks(() => this.#show(), memory.get<MarksState>(MEMORY));
    this.#view = vscode.window.createTreeView(VIEW, { treeDataProvider: this });
    const command = (name: string, run: (item?: Item) => unknown) => vscode.commands.registerCommand(`cauldron.marks.${name}`, run);
    const watcher = vscode.workspace.createFileSystemWatcher('**/*', true, true, false);
    this.#subscriptions = [
      this.#view,
      this.#changed,
      watcher,
      watcher.onDidDelete((uri) => this.#handleDelete(uri)),
      vscode.workspace.onDidDeleteFiles(({ files }) => {
        for (const uri of files) this.#handleDelete(uri);
      }),
      this.#view.onDidExpandElement(({ element }) => this.marks.show(element.answer.id)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.#paint()),
      vscode.workspace.onDidOpenTextDocument((document) => this.#look(document)),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        if (document.uri.scheme !== 'file' || !contentChanges.length) return;
        const edits = contentChanges.map(({ range, text }) => ({ start: range.start, end: range.end, text }));
        const lines = linesOf(document);
        this.#enqueue(async () => this.marks.follow(document.uri.path, edits, lines, await this.#isBusy()));
      }),
      // Whoever types to the agent only wants to see the line: the keys say whether the keyboard goes there.
      vscode.commands.registerCommand('cauldron.marks.next', (how?: { isInEditor?: boolean }) => this.#step(1, !!how?.isInEditor)),
      vscode.commands.registerCommand('cauldron.marks.previous', (how?: { isInEditor?: boolean }) => this.#step(-1, !!how?.isInEditor)),
      command('open', (item) => item?.mark && this.#goTo(item as Required<Item>, false)),
      command('close', () => this.#enqueue(async () => this.marks.close())),
      command('sent', () => this.#enqueue(async () => this.marks.finishBusy())),
      command('clear', (item) => item && this.marks.keep((mark, answer) => (item.mark ? mark !== item.mark : answer !== item.answer))),
      command('clearAgent', (item) => item && this.marks.keep((_mark, { session }) => session !== item.answer.session)),
      command('clearAll', () => this.marks.keep(() => false)),
    ];
    for (const document of vscode.workspace.textDocuments) this.#look(document);
    this.#show();
  }

  #enqueue(work: () => Promise<void>): Promise<void> {
    this.#edits = this.#edits.then(work, work);
    return this.#edits;
  }

  async #shownAgent(): Promise<string | { session?: string; busy?: boolean } | undefined> {
    try {
      return await vscode.commands.executeCommand<string | { session?: string; busy?: boolean } | undefined>('_cauldron.shownAgent');
    } catch {
      return undefined;
    }
  }

  async #isBusy(): Promise<boolean> {
    const shown = await this.#shownAgent();
    return typeof shown === 'object' && !!shown?.busy;
  }

  #handleDelete(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    void this.#enqueue(async () => {
      const busy = await this.#isBusy();
      // `git checkout` and atomic saves can delete a file and immediately recreate it.
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const lines = new TextDecoder().decode(bytes).split(/\r?\n/);
        this.marks.look(uri.path, lines, busy);
      } catch {
        this.marks.removeFile(uri.path, busy);
      }
    });
  }

  add(answer: Omit<Answer, 'id'>): Promise<void> {
    return this.#enqueue(async () => {
      const shown = await this.#shownAgent();
      const session = typeof shown === 'string' ? shown : shown?.session;
      const keepShown = typeof shown === 'object' && !!shown?.busy;
      this.marks.add(answer, session, keepShown);
    });
  }

  dispose(): void {
    this.#stopped.abort();
    for (const one of [...this.#subscriptions, ...this.#looks.values()]) one.dispose();
  }

  /** The marks of a session go when it ends. */
  async followSessions(cauldron: CauldronClient): Promise<void> {
    const { signal } = this.#stopped;
    while (!signal.aborted) {
      try {
        for await (const terminals of await cauldron.terminals.follow({ signal })) {
          const alive = new Set(terminals.filter(({ state, labels }) => state !== 'ended' && labels[AGENT]).map(({ labels }) => labels[SESSION]));
          this.marks.keep((_mark, { session }) => alive.has(session));
        }
      } catch {
        // There is no engine now. It has the terminals again when it is back, or it says that they are gone.
      }
      await new Promise((resolve) => setTimeout(resolve, PATIENCE));
    }
  }

  getChildren(item?: Item): Item[] {
    if (!item) return this.marks.answers.map((answer) => ({ answer }));
    return item.mark ? [] : item.answer.marks.map((mark) => ({ answer: item.answer, mark }));
  }

  getTreeItem({ answer, mark }: Item): vscode.TreeItem {
    const isShown = answer === this.marks.shown;
    if (!mark) {
      const item = new vscode.TreeItem(answer.title || answer.agent, isShown ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      // VS Code remembers for each ID whether it was open, and only one is.
      item.id = `${answer.id} ${isShown}`;
      item.description = `${answer.agent}, ${new Date(answer.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
      item.contextValue = 'agentAnswer';
      return item;
    }
    const item = new vscode.TreeItem(mark.text || mark.code.trim());
    item.id = `${answer.id} ${isShown} ${mark.number}`;
    item.description = `${vscode.workspace.asRelativePath(mark.path)}:${mark.line + 1}`;
    item.iconPath = { light: picture(mark.number, 'light'), dark: picture(mark.number, 'dark') };
    item.contextValue = 'agentMark';
    item.command = { title: 'Open', command: 'cauldron.marks.open', arguments: [{ answer, mark }] };
    return item;
  }

  #look(document: vscode.TextDocument): void {
    if (document.uri.scheme !== 'file') return;
    const lines = linesOf(document);
    this.#enqueue(async () => this.marks.look(document.uri.path, lines, await this.#isBusy()));
  }

  async #step(by: 1 | -1, takesKeyboard: boolean): Promise<void> {
    const mark = this.marks.step(by);
    const answer = this.marks.answers.find(({ marks }) => mark && marks.includes(mark));
    if (mark && answer) await this.#goTo({ answer, mark }, takesKeyboard);
  }

  async #goTo({ answer, mark }: Required<Item>, takesKeyboard: boolean): Promise<void> {
    try {
      const place = new vscode.Range(mark.line, 0, mark.line, 0);
      this.marks.goTo(answer, mark);
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(mark.path), { preview: true, preserveFocus: !takesKeyboard, selection: place });
      editor.revealRange(place, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch {
      this.marks.keep((one) => one !== mark);
      showError(`${vscode.workspace.asRelativePath(mark.path)} is not there any more.`);
    }
  }

  #show(): void {
    const { answers, state } = this.marks;
    void this.#memory.update(MEMORY, state);
    void vscode.commands.executeCommand('setContext', HAS_MARKS, answers.length > 0);
    const { shown, current } = this.marks;
    // The numbers are those in the code, also if some are gone.
    const place = current ? `${current.number}/${shown?.marks.at(-1)?.number}` : `0/${shown?.marks.length}`;
    void vscode.commands.executeCommand('setContext', PLACE, shown ? place : '');
    const box: AgentMark | undefined = shown && current ? {
      answer: shown.id, session: shown.session, agent: shown.agent, number: current.number, text: current.text,
      at: shown.marks.indexOf(current) + 1, count: shown.marks.length, line: current.line + 1,
      path: current.path, file: vscode.workspace.asRelativePath(current.path),
    } : undefined;
    void vscode.commands.executeCommand('_cauldron.showMark', box, answers.map(({ id }) => id));
    this.#changed.fire(undefined);
    this.#paint();
  }

  #paint(): void {
    const marks = this.marks.shown?.marks ?? [];
    const current = this.marks.current;
    for (const { number } of marks) if (!this.#looks.has(number)) this.#looks.set(number, lookOf(number));
    for (const editor of vscode.window.visibleTextEditors) {
      const { uri } = editor.document;
      for (const [number, look] of this.#looks) {
        const mark = uri.scheme === 'file' ? marks.find((one) => one.number === number && one.path === uri.path) : undefined;
        const hasBox = !!(mark && current && mark.path === current.path && mark.line === current.line);
        const after = mark && !hasBox && mark.text
          ? { after: { contentText: mark.text, margin: '0 0 0 3em', color: new vscode.ThemeColor('descriptionForeground') } }
          : undefined;
        const line = mark ? Math.max(0, Math.min(mark.line, Math.max(0, editor.document.lineCount - 1))) : 0;
        const end = mark && editor.document.lineCount > 0 ? Math.min(mark.code.length, editor.document.lineAt(line).text.length) : 0;
        editor.setDecorations(look, mark ? [{
          range: new vscode.Range(line, 0, line, end),
          hoverMessage: plain(`${number}: ${mark.text}`),
          ...(after && { renderOptions: after }),
        }] : []);
      }
    }
  }
}

const plain = (text: string) => new vscode.MarkdownString(text.replace(/[^\p{L}\p{N}\s]/gu, (sign) => `&#${sign.codePointAt(0)};`));

const linesOf = (document: vscode.TextDocument) => Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text);

function lookOf(number: number): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
    overviewRulerColor: new vscode.ThemeColor('editor.foreground'),
    light: { gutterIconPath: picture(number, 'light') },
    dark: { gutterIconPath: picture(number, 'dark') },
  });
}

/** The text's color with the number cut out in the other one. Nothing else in the window looks like this. */
function picture(number: number, theme: 'light' | 'dark'): vscode.Uri {
  const [back, front] = theme === 'light' ? ['#3b3b3b', '#ffffff'] : ['#d4d4d4', '#1f1f1f'];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7" fill="${back}"/><text x="8" y="11.5" font-family="system-ui, sans-serif" font-size="${number > 9 ? 8 : 10}" font-weight="600" text-anchor="middle" fill="${front}">${number}</text></svg>`;
  return vscode.Uri.parse(`data:image/svg+xml;base64,${btoa(svg)}`);
}
