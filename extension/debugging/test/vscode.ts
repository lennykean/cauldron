// As much of VS Code as a debugger needs, without a window. Tests load the built extension into it, start sessions as
// F5 does, and look at them as the workbench does.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { runInThisContext } from 'node:vm';
import type { Container, TestTerminal } from './container.ts';
import { DapSession, type DapMessage } from './dap.ts';

interface Listener {
  (value: any): unknown;
}

const disposable = (dispose: () => void = () => {}) => ({ dispose });

class EventEmitter {
  readonly #listeners = new Set<Listener>();
  readonly event = (listener: Listener, self?: unknown) => {
    const bound = self ? listener.bind(self) : listener;
    this.#listeners.add(bound);
    return disposable(() => this.#listeners.delete(bound));
  };
  fire(value?: unknown): void {
    for (const listener of [...this.#listeners]) listener(value);
  }
  dispose(): void {
    this.#listeners.clear();
  }
}

class Uri {
  readonly scheme: string;
  readonly authority: string;
  readonly path: string;
  readonly query: string;
  readonly fragment: string;
  constructor({ scheme = 'file', authority = '', path = '', query = '', fragment = '' }: Partial<Uri>) {
    [this.scheme, this.authority, this.path, this.query, this.fragment] = [scheme, authority, path, query, fragment];
  }
  static file = (path: string) => new Uri({ path });
  static from = (parts: Partial<Uri>) => new Uri(parts);
  static parse(text: string): Uri {
    const [, scheme, authority, path, query, fragment] = /^([\w.+-]+):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(text)!;
    return new Uri({ scheme, authority, path: decodeURIComponent(path!), query, fragment });
  }
  static joinPath = (uri: Uri, ...parts: string[]) => uri.with({ path: posix.join(uri.path, ...parts) });
  get fsPath(): string {
    return this.path;
  }
  with(changes: Partial<Uri>): Uri {
    const { scheme, authority, path, query, fragment } = this;
    return new Uri({ scheme, authority, path, query, fragment, ...changes });
  }
  toString(): string {
    return `${this.scheme}:${this.authority || this.scheme === 'file' ? `//${this.authority}` : ''}${this.path.split('/').map(encodeURIComponent).join('/')}${this.query && `?${this.query}`}`;
  }
}

/** Anything else that somebody asks for can be called and constructed, and does nothing. */
function nothing(name: string): any {
  return new Proxy(class {}, {
    get: (target, key) => (key in target ? target[key as keyof typeof target] : typeof key === 'string' && key !== 'then' ? nothing(`${name}.${key}`) : undefined),
    apply: () => nothing(`${name}()`),
  });
}

/** `others` are the names of what does nothing. An extension can also copy the whole object. */
function api<T extends object>(name: string, known: T, others = ''): T {
  return new Proxy(known, {
    get: (target, key) => (key in target || typeof key !== 'string' ? target[key as keyof T] : nothing(`${name}.${key}`)),
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(target), ...others.split(' ').filter(Boolean)])],
  });
}

class SourceBreakpoint {
  readonly enabled = true;
  readonly location: object;
  constructor(path: string, line: number) {
    this.location = { uri: Uri.file(path), range: { start: { line: line - 1 } } };
  }
}

export interface Session extends DapSession {
  id: string;
  type: string;
  name: string;
  configuration: Record<string, any>;
  parentSession?: Session;
  /** It has the breakpoints, and the program can go on. */
  ready: Promise<void>;
  ended: Promise<void>;
}

interface Provider {
  resolveDebugConfiguration?(folder: unknown, config: object, token: unknown): Promise<object | null | undefined>;
  resolveDebugConfigurationWithSubstitutedVariables?(folder: unknown, config: object, token: unknown): Promise<object | null | undefined>;
  provideDebugConfigurations?(folder: unknown, token: unknown): Promise<Record<string, unknown>[]>;
}

/** A thread that has stopped, and what somebody does there. */
export class Stop {
  readonly session: Session;
  readonly reason: string;
  readonly frames: { id: number; name: string; line: number; source?: { path: string } }[];
  readonly #threadId: number;
  readonly #window: TestWindow;

  private constructor(window: TestWindow, session: Session, { reason, threadId }: { reason: string; threadId: number }, frames: Stop['frames']) {
    this.#window = window;
    this.session = session;
    this.reason = reason;
    this.#threadId = threadId;
    this.frames = frames;
  }

  static async next(window: TestWindow, session: Session): Promise<Stop> {
    const event = await session.event('stopped');
    return new Stop(window, session, event, (await session.request('stackTrace', { threadId: event.threadId, levels: 20 })).stackFrames);
  }

  /** `/work/app.js:3` */
  get place(): string {
    const { source, line } = this.frames[0]!;
    return `${source?.path}:${line}`;
  }

  /** What the box below the line says, if the program has failed there. */
  async exception(): Promise<string> {
    const { exceptionId, description } = await this.session.request('exceptionInfo', { threadId: this.#threadId });
    return [exceptionId, description].join(': ');
  }

  async #scope(): Promise<number> {
    return (await this.session.request('scopes', { frameId: this.frames[0]!.id })).scopes[0].variablesReference;
  }

  async locals(): Promise<Record<string, string>> {
    const { variables } = await this.session.request('variables', { variablesReference: await this.#scope() });
    return Object.fromEntries(variables.map(({ name, value }: { name: string; value: string }) => [name, value]));
  }

  async set(name: string, value: string): Promise<string> {
    return (await this.session.request('setVariable', { variablesReference: await this.#scope(), name, value })).value;
  }

  async evaluate(expression: string, context: 'watch' | 'repl' | 'hover' = 'repl'): Promise<string> {
    return (await this.session.request('evaluate', { expression, context, frameId: this.frames[0]!.id })).result;
  }

  async continue(): Promise<void> {
    await this.session.request('continue', { threadId: this.#threadId });
  }

  async step(how: 'next' | 'stepIn' | 'stepOut'): Promise<Stop> {
    await this.session.request(how, { threadId: this.#threadId });
    return this.#window.stopped();
  }
}

export type Lines = Record<string, { line: number; condition?: string; hitCondition?: string; logMessage?: string }[]>;

export class TestWindow {
  /** What VS Code has set, for all sessions: paths and lines. */
  breakpoints: Lines = {};
  exceptions: string[] = [];
  readonly sessions: Session[] = [];
  /** What was shown to the user. */
  readonly messages: string[] = [];
  readonly commands = new Map<string, (...args: any[]) => unknown>();
  readonly settings: Record<string, unknown> = {};
  readonly providers: { type: string; provider: Provider; trigger: number }[] = [];
  readonly #factories = new Map<string, { createDebugAdapterDescriptor(session: object, executable: undefined): Promise<any> }>();
  readonly #folder: { uri: Uri; name: string; index: number };
  readonly #breakpointsChanged = new EventEmitter();
  readonly #sessionStarted = new EventEmitter();
  readonly #sessionEnded = new EventEmitter();
  readonly #activeSessionChanged = new EventEmitter();
  readonly #waiting = new Set<(session: Session) => void>();
  readonly #stops: Stop[] = [];
  readonly #waitingForStop: ((stop: Stop) => void)[] = [];
  #nextId = 1;
  /** The folder that a build script has written. */
  #extension = '';
  readonly vscode: { commands: { executeCommand(id: string, ...args: unknown[]): Promise<unknown> } };

  constructor(folder: string, { connection, docker, environment, host, terminals, open }: Container) {
    const tools = { connection, docker, environment: Promise.resolve(environment), open };
    this.#folder = { uri: Uri.file(folder), name: posix.basename(folder), index: 0 };
    const window = this;
    const say = async (text: string) => void this.messages.push(text);
    class Inline {
      implementation: unknown;
      constructor(implementation: unknown) {
        this.implementation = implementation;
      }
    }
    class NamedPipe {
      path: string;
      constructor(path: string) {
        this.path = path;
      }
    }
    this.vscode = api('vscode', {
      EventEmitter,
      Uri,
      SourceBreakpoint,
      Disposable: Object.assign(class { dispose = () => {}; }, { from: (...all: { dispose(): void }[]) => disposable(() => all.forEach((one) => one.dispose())) }),
      DebugAdapterInlineImplementation: Inline,
      DebugAdapterNamedPipeServer: NamedPipe,
      DebugAdapterServer: class {},
      CancellationError: class extends Error {},
      ExtensionKind: { UI: 1, Workspace: 2 },
      UIKind: { Desktop: 1, Web: 2 },
      DebugConsoleMode: { Separate: 0, MergeWithParent: 1 },
      DebugConfigurationProviderTriggerKind: { Initial: 1, Dynamic: 2 },
      version: '1.151.1',
      l10n: { bundle: undefined, t: (text: string) => text },
      languages: api('languages', {}),
      lm: api('lm', {}),
      env: api('env', { uiKind: 2, language: 'en', isTelemetryEnabled: true }),
      extensions: api('extensions', { getExtension: (id: string) => (id === 'cauldron.container-tools' ? { activate: async () => tools } : id === 'ms-vscode.js-debug' ? { extensionKind: 1 } : undefined) }),
      commands: api('commands', {
        registerCommand: (id: string, run: () => unknown) => (this.commands.set(id, run), disposable()),
        executeCommand: async (id: string, ...args: unknown[]) => this.commands.get(id)?.(...args),
      }),
      window: api(
        'window',
        {
          activeTextEditor: undefined,
          terminals: [],
          showErrorMessage: say,
          showWarningMessage: say,
          showInformationMessage: say,
          visibleTextEditors: [],
          onDidCloseTerminal(listener: (terminal: TestTerminal) => void) {
            for (const terminal of terminals) void terminal.closed.then(() => listener(terminal));
            return disposable();
          },
        },
        'createTextEditorDecorationType createQuickPick createInputBox createTreeView createWebviewPanel createStatusBarItem createOutputChannel createTerminal showTextDocument showQuickPick showInputBox showWorkspaceFolderPick showSaveDialog withProgress registerTreeDataProvider registerTerminalProfileProvider registerTerminalLinkProvider onDidOpenTerminal onDidChangeTerminalShellIntegration onDidChangeActiveTextEditor',
      ),
      workspace: api('workspace', {
        workspaceFolders: [this.#folder],
        textDocuments: [],
        isTrusted: true,
        requestWorkspaceTrust: async () => true,
        getWorkspaceFolder: (uri: Uri) => (uri.path.startsWith(folder) ? this.#folder : undefined),
        getConfiguration: (section = '') => ({
          get: (name: string, otherwise?: unknown) => this.settings[section ? `${section}.${name}` : name] ?? otherwise,
          update: async () => {},
          inspect: () => undefined,
        }),
        findFiles: async () => [],
        fs: api('fs', {
          // The extension's own files are on this PC.
          readFile: ({ scheme, path }: Uri) => (scheme === 'https' ? Promise.resolve(new Uint8Array(readFileSync(join(this.#extension, path.replace('/extension/', ''))))) : host.files.read(path)),
          stat: async ({ path }: Uri) => (await host.files.stat(path, true)) ?? Promise.reject(new Error('There is no such file')),
        }),
      }, 'createFileSystemWatcher openTextDocument registerPortAttributesProvider registerFileSystemProvider onDidChangeConfiguration applyEdit openTunnel tunnels'),
      debug: api('debug', {
        breakpoints: [],
        onDidChangeBreakpoints: this.#breakpointsChanged.event,
        get activeDebugSession() {
          return window.sessions.at(-1);
        },
        onDidStartDebugSession: this.#sessionStarted.event,
        onDidTerminateDebugSession: this.#sessionEnded.event,
        onDidChangeActiveDebugSession: this.#activeSessionChanged.event,
        onDidChangeActiveStackItem: () => disposable(),
        registerDebugConfigurationProvider: (type: string, provider: Provider, trigger = 1) => (this.providers.push({ type, provider, trigger }), disposable()),
        registerDebugAdapterDescriptorFactory: (type: string, factory: any) => (this.#factories.set(type, factory), disposable()),
        startDebugging: async (_folder: unknown, config: object, options?: { parentSession?: Session }) => (await this.start(config, options?.parentSession), true),
      }, 'stopDebugging onDidReceiveDebugSessionCustomEvent asDebugSourceUri addBreakpoints removeBreakpoints activeDebugConsole'),
    }, 'Position Range Selection Location TreeItem TreeItemCheckboxState TreeItemCollapsibleState ThemeIcon ThemeColor QuickPickItemKind FileSystemError FileType FileChangeType MarkdownString SnippetString TerminalProfile RelativePattern WorkspaceEdit ViewColumn ProgressLocation StatusBarAlignment NotebookCellOutput NotebookCellOutputItem ExtensionMode ConfigurationTarget CompletionItem CompletionItemKind PortAutoForwardAction PortAttributes');
  }

  /** Loads an extension that a build script has written to a folder. */
  async load(folder: string): Promise<unknown> {
    this.#extension = folder;
    const { browser, contributes } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    for (const { properties } of [contributes.configuration ?? []].flat()) {
      for (const [name, { default: value }] of Object.entries<{ default: unknown }>(properties)) this.settings[name] = value;
    }
    const module = { exports: {} as { activate(context: object): Promise<unknown> } };
    const code = readFileSync(join(folder, browser), 'utf8');
    const script = runInThisContext(`(function (require, module, exports) {${code}\n})`, { filename: join(folder, browser) });
    const require = createRequire(import.meta.url);
    script((name: string) => (name === 'vscode' ? this.vscode : require(name)), module, module.exports);
    const store = new Map<string, unknown>();
    const memento = { get: (name: string, otherwise?: unknown) => store.get(name) ?? otherwise, update: async (name: string, value: unknown) => void store.set(name, value), keys: () => [...store.keys()] };
    const context = api('context', { subscriptions: [], extensionPath: '/extension', extensionUri: Uri.parse('https://example.test/extension'), workspaceState: memento, globalState: memento });
    return module.exports.activate(context);
  }

  /** Somebody clicks next to the number of a line. The first line is 1. */
  click(path: string, line: number): void {
    this.breakpoints[path] = [...(this.breakpoints[path] ?? []), { line }];
    this.#breakpointsChanged.fire({ added: [new SourceBreakpoint(path, line)], changed: [], removed: [] });
  }

  /** The button that leaves the program alone. The session is over when the debugger has answered. */
  async disconnect(session: Session): Promise<void> {
    await session.request('disconnect', { terminateDebuggee: false });
    this.#sessionEnded.fire(session);
  }

  /** F5 with this configuration. Undefined if somebody has decided that there is nothing to start. */
  async start(config: Record<string, any>, parentSession?: Session): Promise<Session | undefined> {
    const resolvers = () => this.providers.filter(({ type }) => type === config.type || type === '*').map(({ provider }) => provider);
    for (const step of ['resolveDebugConfiguration', 'resolveDebugConfigurationWithSubstitutedVariables'] as const) {
      for (const provider of resolvers()) {
        if (!provider[step]) continue;
        const resolved = await provider[step](this.#folder, config, { isCancellationRequested: false, onCancellationRequested: () => disposable() });
        if (!resolved) return undefined;
        config = resolved;
      }
      config = this.#fillIn(config);
    }
    const { implementation: adapter } = await this.#factories.get(config.type)!.createDebugAdapterDescriptor(this.#describe(config, parentSession), undefined);
    const session: Session = Object.assign(new DapSession((message) => adapter.handleMessage(message)), this.#describe(config, parentSession), { ready: Promise.resolve(), ended: Promise.resolve() });
    adapter.onDidSendMessage((message: DapMessage) => session.receive(message));
    session.ended = session.event('terminated').then(async () => {
      this.#sessionEnded.fire(session);
      await session.request('disconnect').catch(() => {});
    });
    this.sessions.push(session);
    this.#sessionStarted.fire(session);
    void this.#watch(session);
    session.ready = this.#begin(session);
    for (const goOn of [...this.#waiting]) goOn(session);
    await session.ready;
    return session;
  }

  readonly #ids = new WeakMap<object, string>();
  #describe(configuration: Record<string, any>, parentSession?: Session) {
    if (!this.#ids.has(configuration)) this.#ids.set(configuration, String(this.#nextId++));
    const id = this.#ids.get(configuration)!;
    return { id, type: configuration.type, name: configuration.name, workspaceFolder: this.#folder, configuration, parentSession, customRequest: (command: string, args: object) => this.sessions.find((session) => session.id === id)!.request(command, args) };
  }

  /** What VS Code says at the beginning of each session, in this order. */
  async #begin(session: Session): Promise<void> {
    await session.request('initialize', { clientID: 'vscode', adapterID: session.type, linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path', supportsVariableType: true, supportsRunInTerminalRequest: true, supportsStartDebuggingRequest: true });
    const { request } = session.configuration;
    const started = session.request(request, session.configuration);
    await Promise.race([session.event('initialized'), started]);
    for (const path of Object.keys(this.breakpoints)) await this.send(session, path);
    await session.request('setExceptionBreakpoints', { filters: this.exceptions });
    await session.request('configurationDone');
    await started;
  }

  async #watch(session: Session): Promise<void> {
    for (;;) {
      const stop = await Stop.next(this, session);
      const goOn = this.#waitingForStop.shift();
      if (goOn) goOn(stop);
      else this.#stops.push(stop);
    }
  }

  /** Between two tests. */
  reset(): void {
    [this.breakpoints, this.exceptions] = [{}, []];
    for (const list of [this.sessions, this.messages, this.#stops, this.#waitingForStop]) list.length = 0;
  }

  /** What the debug console shows, of all sessions. */
  get output(): string {
    return this.sessions.map(({ output }) => output).join('');
  }

  /** The next stop in any session, also one that has come already. */
  stopped(): Promise<Stop> {
    const stop = this.#stops.shift();
    return stop ? Promise.resolve(stop) : new Promise((resolve) => this.#waitingForStop.push(resolve));
  }

  send(session: Session, path: string): Promise<{ breakpoints: { verified: boolean; line?: number; message?: string }[] }> {
    return session.request('setBreakpoints', { source: { path, name: posix.basename(path) }, breakpoints: this.breakpoints[path] ?? [] });
  }

  /** The next session that fits. Those that are there already count, too. */
  session(fits: (session: Session) => boolean): Promise<Session> {
    const found = this.sessions.find(fits);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => {
      const look = (session: Session) => {
        if (!fits(session)) return;
        this.#waiting.delete(look);
        resolve(session);
      };
      this.#waiting.add(look);
    });
  }

  /** `${workspaceFolder}` and so on. */
  #fillIn<T>(value: T): T {
    if (typeof value === 'string') return value.replaceAll('${workspaceFolder}', this.#folder.uri.path).replaceAll('${workspaceRoot}', this.#folder.uri.path) as T;
    if (Array.isArray(value)) return value.map((one) => this.#fillIn(one)) as T;
    // The configuration has to stay the same object: it stands for the session.
    if (value && typeof value === 'object') for (const [name, inside] of Object.entries(value)) (value as Record<string, unknown>)[name] = this.#fillIn(inside);
    return value;
  }
}
