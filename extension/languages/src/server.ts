// One language server that runs in a container, and the files of the editor that belong to it.

import { posix } from 'node:path';
import * as vscode from 'vscode';
import { CloseAction, DidOpenTextDocumentNotification, ErrorAction, ExecuteCommandRequest, LanguageClient, State, type DynamicFeature, type Middleware, type StaticFeature } from 'vscode-languageclient/browser';
import type { Program } from '../../container-tools/api.ts';
import { localOf, rootOf, type Root } from '../../debugging/src/running/containers.ts';
import type { Commands } from './commands.ts';
import type { Language } from './languages.ts';
import { messagesOf } from './messages.ts';
import type { Place } from './place.ts';
import type { Programs } from '../../container-tools/ready/programs.ts';

/** What VS Code asks for one document. The client asks us first, and gets nothing for documents of other servers. */
const QUESTIONS = [
  'didOpen', 'didChange', 'willSave', 'willSaveWaitUntil', 'didSave', 'didClose',
  'provideCompletionItem', 'provideHover', 'provideSignatureHelp', 'provideDefinition', 'provideDeclaration', 'provideTypeDefinition', 'provideImplementation', 'provideReferences',
  'provideDocumentHighlights', 'provideDocumentSymbols', 'provideCodeActions', 'provideCodeLenses', 'provideDocumentFormattingEdits', 'provideDocumentRangeFormattingEdits',
  'provideOnTypeFormattingEdits', 'prepareRename', 'provideRenameEdits', 'provideDocumentLinks', 'provideFoldingRanges', 'provideSelectionRanges', 'prepareCallHierarchy',
  'prepareTypeHierarchy', 'provideDocumentSemanticTokens', 'provideDocumentSemanticTokensEdits', 'provideDocumentRangeSemanticTokens', 'provideInlayHints', 'provideInlineValues',
  'provideLinkedEditingRange', 'provideDocumentColors',
];

// The client wants numbers from `crypto.randomUUID`, which only secure pages have. That of the extensions is none.
crypto.randomUUID ??= () => {
  const text = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return text.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') as ReturnType<Crypto['randomUUID']>;
};

/** Its problems belong in the log and in the status bar, and not in front of the code. */
class QuietClient extends LanguageClient {
  override error(message: string, data?: unknown): void {
    super.error(message, data, false);
  }

  /** The commands are in `Commands`. */
  override registerFeature(feature: StaticFeature | DynamicFeature<unknown>): void {
    if ((feature as DynamicFeature<unknown>).registrationType?.method !== ExecuteCommandRequest.method) super.registerFeature(feature);
  }
}

export class Server implements vscode.Disposable {
  readonly language: Language;
  readonly place: Place;
  /** Rejects if it cannot start. */
  readonly started: Promise<void>;
  /** Called when it is over and nobody has stopped it. */
  onEnd = () => {};
  readonly #client: LanguageClient;
  readonly #commands: Commands;
  readonly #roots: Root[];
  readonly #documents = new Set<string>();
  #program: Program | undefined;
  #isStopped = false;

  constructor(language: Language, place: Place, programs: Programs, commands: Commands, isStrict: boolean, log: vscode.LogOutputChannel) {
    this.#commands = commands;
    this.language = language;
    this.place = place;
    this.#roots = [...place.roots];
    const settings = language.settings(isStrict);
    const start = async () => {
      const file = await programs.in(place.environment.container, language.program);
      // Nobody would end the program any more.
      if (this.#isStopped) throw new Error(`${language.name} was ended before it began`);
      this.#program = place.environment.spawn('sh', ['-c', `${language.before ?? ':'}\nexec "$0" "$@"`, file, ...language.args], { cwd: place.folder });
      void this.#logErrors(this.#program, log);
      return messagesOf(this.#program);
    };
    this.#client = new QuietClient(`cauldron.${language.id}`, language.name, start, {
      documentSelector: [language.id, ...(language.also ?? [])].map((language) => ({ language })),
      workspaceFolder: { uri: this.#toEditor(place.folder), name: posix.basename(place.folder), index: 0 },
      initializationOptions: settings,
      outputChannel: log,
      uriConverters: { code2Protocol: (uri) => this.#toServer(uri), protocol2Code: (text) => this.#toEditor(vscode.Uri.parse(text).path) },
      middleware: this.#middleware(settings),
      initializationFailedHandler: () => false,
      // Whoever has the server decides what comes next.
      errorHandler: { error: () => ({ action: ErrorAction.Continue, handled: true }), closed: () => ({ action: CloseAction.DoNotRestart, handled: true }) },
    });
    this.#client.registerFeature(commands.of(this.#client));
    this.#client.onDidChangeState(({ newState }) => {
      if (newState === State.Stopped && !this.#isStopped) this.onEnd();
    });
    this.started = this.#client.start();
    this.started.catch(() => {});
  }

  has = (document: vscode.TextDocument): boolean => this.#documents.has(document.uri.toString());

  /** From now on, this document belongs to it. A copy in an image can have a place that was not known before. */
  async add(document: vscode.TextDocument, roots: Root[] = []): Promise<void> {
    if (this.has(document)) return;
    for (const root of roots) if (!this.#roots.some(({ local, remote }) => local === root.local && remote === root.remote)) this.#roots.push(root);
    this.#documents.add(document.uri.toString());
    await this.started;
    // The client has sent those that were open at its start.
    const open = this.#client.getFeature(DidOpenTextDocumentNotification.method);
    if (!this.#isOpen(document) && this.has(document)) await open.getProvider(document)?.send(document);
  }

  /** After it is closed, and the server knows. */
  remove(document: vscode.TextDocument): void {
    this.#documents.delete(document.uri.toString());
    this.#sent.delete(document.uri.toString());
  }

  /** Whether one of these addresses is a document that belongs to it. */
  hasOneOf(addresses: string[]): boolean {
    return addresses.some((one) => this.#documents.has(one));
  }

  dispose(): void {
    if (this.#isStopped) return;
    this.#isStopped = true;
    // It gets two seconds to say goodbye.
    void this.#client.dispose(2000).catch(() => {}).then(() => this.#program?.kill('SIGKILL'));
  }

  readonly #sent = new Set<string>();
  readonly #isOpen = (document: vscode.TextDocument) => this.#sent.has(document.uri.toString());

  #middleware(settings: object): Middleware {
    const { section } = this.language;
    const questions = QUESTIONS.map((name) => [
      name,
      (...args: unknown[]) => {
        const next = args.pop() as (...args: unknown[]) => unknown;
        const document = documentIn(args[0]);
        if (!document || !this.#documents.has(document.toString())) return name.startsWith('did') ? Promise.resolve() : undefined;
        if (name === 'didOpen') this.#sent.add(document.toString());
        if (name === 'provideCodeActions' || name === 'provideCodeLenses') this.#commands.isUsed(this.#client);
        return next(...args);
      },
    ]);
    return {
      ...Object.fromEntries(questions),
      provideDiagnostics: async (what, previous, token, next) => {
        const uri = documentIn(what)!;
        if (!this.#documents.has(uri.toString())) return undefined;
        const report = await next(what, previous, token);
        if (report && 'items' in report) report.items = await this.#withoutDoubts(uri, report.items);
        return report;
      },
      workspace: { configuration: ({ items }) => items.map(({ section: wanted }) => (wanted === section ? settings : null)) },
    } as Middleware;
  }

  /** Nothing is underlined that could be right: the service with the packages can be off, and Python also looks beside the file that it runs. */
  async #withoutDoubts(uri: vscode.Uri, items: vscode.Diagnostic[]): Promise<vscode.Diagnostic[]> {
    const { missing } = this.language;
    if (!missing) return items;
    const areSure = await Promise.all(items.map(async ({ code, message }) => {
      if (!missing.test(String(typeof code === 'object' ? code.value : code))) return true;
      if (this.place.isOwn && this.place.stopped.length) return false;
      const name = /`([\w]+)/.exec(message)?.[1];
      const beside = (file: string) => vscode.workspace.fs.stat(vscode.Uri.joinPath(uri, '..', file)).then(() => true, () => false);
      return !name || !((await beside(`${name}.py`)) || (await beside(name)));
    }));
    return items.filter((_, at) => areSure[at]);
  }

  #toServer(uri: vscode.Uri): string {
    const root = uri.scheme === 'file' && !this.place.isOwn ? rootOf(uri.path, this.#roots) : undefined;
    return vscode.Uri.file(root ? posix.join(root.remote, posix.relative(root.local, uri.path)) : uri.path).toString();
  }

  #toEditor(path: string): vscode.Uri {
    if (this.place.isOwn) return vscode.Uri.file(path);
    const local = localOf(path, this.#roots);
    return local === undefined ? vscode.Uri.from({ scheme: 'container', authority: this.place.environment.container, path }) : vscode.Uri.file(local);
  }

  async #logErrors({ stderr }: Program, log: vscode.LogOutputChannel): Promise<void> {
    const decoder = new TextDecoder();
    for await (const data of stderr as unknown as AsyncIterable<Uint8Array>) log.info(decoder.decode(data, { stream: true }).trimEnd());
  }
}

/** A question is about a document, or a change of one, or its address. */
function documentIn(what: unknown): vscode.Uri | undefined {
  const { document, uri } = what as { document?: vscode.TextDocument; uri?: vscode.Uri };
  return document?.uri ?? uri ?? (what instanceof vscode.Uri ? what : undefined);
}
