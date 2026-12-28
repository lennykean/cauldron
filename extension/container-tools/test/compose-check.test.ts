// Compose checks and actions with a stand-in for VS Code.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ApiError, type CauldronClient, type ContainerSummary, type DockerClient, type ProjectCheck } from '@cauldron/api-client';
import type { DockerStore, Unsaved } from '@cauldron/shared';
import type { ViewHost } from '../src/view-host.ts';

const vscodeSource = `
export class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}
export class Diagnostic {
  constructor(range, message, severity) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}
export class CodeLens {
  constructor(range, command) {
    this.range = range;
    this.command = command;
  }
}
export class EventEmitter {
  #listeners = new Set();
  event = (listener) => {
    this.#listeners.add(listener);
    return { dispose: () => this.#listeners.delete(listener) };
  };
  fire(value) { for (const listener of [...this.#listeners]) listener(value); }
  dispose() { this.#listeners.clear(); }
}
export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };
export const CodeActionKind = { QuickFix: 'quickfix' };
export const IndentAction = { Indent: 1 };
export class Uri {
  constructor(scheme, authority, path, fragment = '') {
    this.scheme = scheme;
    this.authority = authority;
    this.path = path;
    this.fragment = fragment;
  }
  static from({ scheme, authority = '', path = '', fragment = '' }) {
    return new Uri(scheme, authority, path, fragment);
  }
  static parse(value) {
    const match = /^([^:]+):(?:\\/\\/([^/?#]*))?([^?#]*)(?:#(.*))?$/.exec(value);
    if (!match) throw new Error('Invalid URI: ' + value);
    return new Uri(match[1], match[2] ?? '', match[3] ?? '', match[4] ?? '');
  }
  toString() {
    return this.scheme + ':' + (this.authority ? '//' + this.authority : '') + this.path + (this.fragment ? '#' + this.fragment : '');
  }
}
const noop = () => ({ dispose() {} });
export const diagnosticsByUri = new Map();
export const languages = {
  createDiagnosticCollection() {
    return {
      set(entries) {
        for (const [uri, list] of entries) {
          if (list === undefined) diagnosticsByUri.delete(uri.toString());
          else diagnosticsByUri.set(uri.toString(), list);
        }
      },
      [Symbol.iterator]() {
        return [...diagnosticsByUri.entries()].map(([key, list]) => [Uri.parse(key), list])[Symbol.iterator]();
      },
      dispose() { diagnosticsByUri.clear(); },
    };
  },
  registerCodeLensProvider: noop,
  registerCodeActionsProvider: noop,
  registerCompletionItemProvider: noop,
  registerHoverProvider: noop,
  setLanguageConfiguration: noop,
  match(selector, document) {
    return selector.some((one) => one.language === document.languageId && one.scheme === document.uri.scheme) ? 10 : 0;
  },
};
export const workspace = {
  textDocuments: [],
  _open: new EventEmitter(),
  _change: new EventEmitter(),
  _close: new EventEmitter(),
  onDidOpenTextDocument(listener) { return this._open.event(listener); },
  onDidChangeTextDocument(listener) { return this._change.event(listener); },
  onDidCloseTextDocument(listener) { return this._close.event(listener); },
};
const registered = new Map();
export const commands = {
  registerCommand(id, run) {
    registered.set(id, run);
    return { dispose: () => registered.delete(id) };
  },
  async executeCommand(id, ...args) { return registered.get(id)?.(...args); },
};
export const window = {
  showErrorMessage: async () => undefined,
  showWarningMessage: async () => undefined,
};
`;

const hooks = registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'vscode') {
      return { url: `data:text/javascript;base64,${Buffer.from(vscodeSource).toString('base64')}`, shortCircuit: true };
    }
    if (specifier.startsWith('@cauldron/')) {
      return next(specifier, { ...context, parentURL: import.meta.url });
    }
    return next(specifier, context);
  },
});
const vscode = (await import('vscode')) as unknown as {
  Uri: { parse(value: string): { scheme: string; authority: string; path: string; toString(): string } };
  DiagnosticSeverity: { Error: number; Warning: number };
  diagnosticsByUri: Map<string, { message: string; severity: number; source?: string }[]>;
  commands: {
    registerCommand(id: string, run: (place: unknown, save: boolean) => Promise<Unsaved>): { dispose(): void };
    executeCommand(id: string, ...args: unknown[]): Promise<void>;
  };
  window: {
    showErrorMessage(text: string, action?: string): Promise<string | undefined>;
    showWarningMessage(text: string, options: unknown, ...actions: string[]): Promise<string | undefined>;
  };
  workspace: {
    textDocuments: FakeDocument[];
    _open: { fire(doc: FakeDocument): void };
    _change: { fire(event: { document: FakeDocument }): void };
    _close: { fire(doc: FakeDocument): void };
  };
};
const { ComposeFiles } = await import('../src/compose.ts');
const { mayEnd } = await import('../src/ending.ts');
hooks.deregister();

interface FakeDocument {
  uri: { scheme: string; authority: string; path: string; toString(): string };
  languageId: string;
  version: number;
  isClosed: boolean;
  isDirty: boolean;
  getText(): string;
}

function makeDocument(address: string, languageId: string, text: string): FakeDocument {
  return {
    uri: vscode.Uri.parse(address),
    languageId,
    version: 1,
    isClosed: false,
    isDirty: false,
    getText: () => text,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await delay(15);
  }
}

const VALID_CHECK: ProjectCheck = {
  name: 'shop',
  files: ['/compose.yaml', '/.env'],
  services: [
    {
      name: 'web',
      range: { file: '/compose.yaml', line: 2, column: 3, endLine: 2, endColumn: 6 },
      image: 'alpine',
      enabled: true,
      profiles: [],
      scale: 1,
      dependsOn: [],
      ports: [],
    },
  ],
  problems: [
    {
      field: 'services.web.image',
      message: 'existing warning',
      severity: 'warning',
      range: { file: '/compose.yaml', line: 3, column: 5, endLine: 3, endColumn: 15 },
    },
  ],
};

function setup(answers: (() => Promise<ProjectCheck>)[]) {
  vscode.diagnosticsByUri.clear();
  vscode.workspace.textDocuments.length = 0;
  let calls = 0;
  const cauldron = {
    projects: {
      async *followList({ signal }: { signal?: AbortSignal }) {
        yield [];
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      },
      operations: async () => [],
      check: async () => {
        const answer = answers[calls++];
        assert.ok(answer, `unexpected extra check call #${calls}`);
        return answer();
      },
    },
  } as unknown as CauldronClient;
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => ({ containers: [], images: [], volumes: [], networks: [], known: new Set() }),
  } as unknown as DockerStore;
  const docker = {} as DockerClient;
  const compose = new ComposeFiles({ cauldron, docker, store }, { open: async () => {} } as unknown as ViewHost);
  return { compose, cauldron, docker, store, getCalls: () => calls };
}

test('a 504 timeout keeps buttons, problems and watched files, makes one request, and clears on recovery', async () => {
  const { compose, getCalls } = setup([
    async () => VALID_CHECK,
    async () => { throw new ApiError(504, 'checking the project took too long'); },
    async () => ({ ...VALID_CHECK, problems: [] }),
  ]);
  try {
    const composeDoc = makeDocument('volume:/shop/compose.yaml', 'dockercompose', 'services:\n  web:\n    image: alpine\n');
    const envDoc = makeDocument('volume:/shop/.env', 'dotenv', 'PORT=8080\n');
    vscode.workspace.textDocuments.push(composeDoc, envDoc);

    // Check 1 succeeds as soon as Operations confirms project support.
    await waitFor(() => compose.provideCodeLenses(composeDoc as never).length > 0);
    assert.equal(getCalls(), 1);
    const initialLenses = compose.provideCodeLenses(composeDoc as never);
    assert.ok(initialLenses.some((lens) => lens.command?.title.includes('Start')));
    assert.deepEqual(
      vscode.diagnosticsByUri.get(composeDoc.uri.toString())?.map((d) => [d.severity, d.message]),
      [[vscode.DiagnosticSeverity.Warning, 'existing warning']],
    );

    // Check 2 times out with 504: exactly one request, buttons/problems/files stay, one warning added.
    composeDoc.version += 1;
    vscode.workspace._change.fire({ document: composeDoc });
    await waitFor(() => (vscode.diagnosticsByUri.get(composeDoc.uri.toString())?.length ?? 0) === 2);
    // Wait past any follow-up call to be sure #check did not try alone/together after 504.
    await delay(50);
    assert.equal(getCalls(), 2);

    const lensesAfterTimeout = compose.provideCodeLenses(composeDoc as never);
    assert.equal(lensesAfterTimeout.length, initialLenses.length);
    assert.ok(lensesAfterTimeout.some((lens) => lens.command?.title.includes('Start')));

    const diagnosticsAfterTimeout = vscode.diagnosticsByUri.get(composeDoc.uri.toString()) ?? [];
    assert.equal(diagnosticsAfterTimeout.length, 2);
    assert.ok(diagnosticsAfterTimeout.every((d) => d.severity === vscode.DiagnosticSeverity.Warning));
    assert.ok(diagnosticsAfterTimeout.some((d) => d.message === 'existing warning'));
    assert.ok(diagnosticsAfterTimeout.some((d) => d.message.includes('took too long')));

    // Editing .env still triggers check 3 because the project's known files were kept across the 504.
    envDoc.version += 1;
    vscode.workspace._change.fire({ document: envDoc });
    await waitFor(() => getCalls() === 3 && !vscode.diagnosticsByUri.has(composeDoc.uri.toString()));

    assert.equal(getCalls(), 3);
    assert.equal(vscode.diagnosticsByUri.has(composeDoc.uri.toString()), false);
    assert.equal(compose.provideCodeLenses(composeDoc as never).length, initialLenses.length);
  } finally {
    compose.dispose();
  }
});

test('a 504 on the first check shows one warning, makes one request, and clears on close', async () => {
  const { compose, getCalls } = setup([
    async () => { throw new ApiError(504, 'checking the project took too long'); },
  ]);
  try {
    const composeDoc = makeDocument('volume:/shop/compose.yaml', 'dockercompose', 'services:\n  web:\n    image: alpine\n');
    vscode.workspace.textDocuments.push(composeDoc);

    await waitFor(() => (vscode.diagnosticsByUri.get(composeDoc.uri.toString())?.length ?? 0) === 1);
    await delay(50);
    assert.equal(getCalls(), 1);
    const diagnostics = vscode.diagnosticsByUri.get(composeDoc.uri.toString()) ?? [];
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]!.severity, vscode.DiagnosticSeverity.Warning);
    assert.match(diagnostics[0]!.message, /took too long/);

    composeDoc.isClosed = true;
    vscode.workspace._close.fire(composeDoc);
    assert.equal(vscode.diagnosticsByUri.has(composeDoc.uri.toString()), false);
  } finally {
    compose.dispose();
  }
});

const nginx = { Id: 'abc', Names: ['/nginx'], State: 'running', Ports: [{ IP: '127.0.0.1', PublicPort: 8080, Type: 'tcp' }] };
const postgres = { Id: 'def', Names: ['/postgres'], State: 'running', Ports: [{ IP: '127.0.0.1', PublicPort: 5432, Type: 'tcp' }] };

type Scenario = 'two' | 'single' | 'replaced' | 'moved' | 'cancel' | 'missing' | 'unknown' | 'saved' | 'failed' | 'edited' | 'edited during save' | 'removed' | 'renamed'
  | 'address' | 'address during save' | 'ambiguous' | 'exact' | 'wildcard owner' | 'wildcard request';

async function conflict(action: 'toast' | 'lens', scenario: Scenario) {
  const service = (name: string, published: string, address = '') => ({
    ...VALID_CHECK.services[0]!, name, ports: [{ address, published, target: 80, protocol: 'tcp' }],
  });
  const exact = ['address', 'address during save', 'exact', 'wildcard owner'].includes(scenario);
  const address = exact ? '127.0.0.1' : scenario === 'wildcard request' ? '0.0.0.0' : '';
  let check = { ...VALID_CHECK, services: [service('web', '8080', address), service('db', '5432')] };
  const rebind = () => { check = { ...check, services: [service('web', '8080', '127.0.0.2')] }; };
  const edit = () => { check = { ...check, services: [service('web', '8081')] }; };
  const { compose, cauldron, docker, store } = setup([]);
  const doc = makeDocument('volume:/shop/compose.yaml', 'dockercompose', 'services:\n  web:\n  db:\n');
  vscode.workspace.textDocuments.push(doc);
  const owners = scenario === 'two' ? [nginx, postgres] : [nginx];
  if (scenario === 'wildcard owner') owners[0] = { ...nginx, Ports: [{ ...nginx.Ports[0]!, IP: '::' }] };
  let current = owners;
  let attempts = 0;
  const stops: string[] = [];
  const messages: string[] = [];
  const failures = owners.map(({ Ports }, index) => ({
    service: check.services[index]!.name,
    kept: `Bind for ${address || '0.0.0.0'}:${Ports[0]!.PublicPort} failed: port is already allocated${scenario === 'wildcard owner' ? ' by container nginx' : ''}`,
  }));
  Object.assign(cauldron.projects, { check: async () => check });
  Object.assign(cauldron, {
    terminals: { list: async () => [] },
    environments: {
      list: async () => [{ name: 'shop', volume: 'shop', runsOnly: true, containers: attempts === 1 ? failures : [] }],
      async *rebuild() {
        attempts++;
        yield { type: 'end' };
      },
    },
  });
  Object.assign(store, { getSnapshot: () => ({ containers: owners }) });
  Object.assign(docker, {
    containers: {
      list: async () => current,
      top: async () => ({ Titles: [], Processes: [] }),
      stop: async (id: string) => { stops.push(id); },
    },
  });
  const editor = vscode.commands.registerCommand('_cauldron.unsaved', async (_place, save) => {
    if (scenario === 'unknown') throw new Error('No answer');
    const dirty = ['cancel', 'missing', 'moved', 'saved', 'failed', 'edited during save', 'address during save'].includes(scenario);
    if (save && scenario === 'moved') current = [{ ...nginx, Ports: [] }];
    if (save && scenario === 'edited during save') edit();
    if (save && scenario === 'address during save') rebind();
    return { windows: save && scenario === 'missing' ? 0 : 1, silent: 0, files: dirty && (!save || scenario === 'failed') ? ['/draft'] : [] };
  });
  const before = { ...vscode.window };
  let choseRetry = false;
  const replace = () => {
    if (scenario === 'replaced') current = [{ ...nginx, Id: 'new' }];
    if (scenario === 'edited') edit();
    if (scenario === 'address') rebind();
    if (scenario === 'ambiguous') current = [nginx, { ...postgres, Ports: [{ ...nginx.Ports[0]!, IP: '127.0.0.2' }] }];
    if (scenario === 'removed') check = { ...check, services: [{ ...service('web', '8080'), ports: [] }] };
    if (scenario === 'renamed') check = { ...check, services: [service('db', '8080')] };
  };
  vscode.window.showWarningMessage = async () => scenario === 'cancel' ? undefined : 'Save and Stop';
  vscode.window.showErrorMessage = async (text, button) => {
    messages.push(text);
    if (action === 'toast' && button === 'Stop and Retry' && text.includes('Port 8080 is taken by nginx.')) {
      choseRetry = true;
      replace();
      return button;
    }
    return undefined;
  };
  try {
    const buttons = () => compose.provideCodeLenses(doc as never).map((lens) => lens.command);
    await waitFor(() => buttons().length > 0);
    await vscode.commands.executeCommand('cauldron.startProject', doc.uri);
    if (action === 'toast') {
      assert.ok(choseRetry, messages.join('\n'));
    } else {
      const diagnostic = scenario === 'two' ? 'Port 5432 is taken by postgres' : 'Port 8080 is taken by nginx';
      const available = buttons();
      const index = available.findIndex((command) => command?.title === `$(error) ${diagnostic}`);
      assert.ok(index >= 0, messages.join('\n'));
      const lens = available[index + 1];
      assert.ok(lens, messages.join('\n'));
      assert.equal(lens.title, '$(debug-stop) Stop and Retry');
      replace();
      await vscode.commands.executeCommand(lens.command, ...lens.arguments!);
    }
    return { stops, attempts };
  } finally {
    Object.assign(vscode.window, before);
    editor.dispose();
    compose.dispose();
  }
}

for (const action of ['toast', 'lens'] as const) {
  test(`${action} only stops the displayed holder when two services fail`, async () => {
    assert.deepEqual(await conflict(action, 'two'), { stops: [action === 'toast' ? nginx.Id : postgres.Id], attempts: 2 });
  });
  test(`${action} rejects a replacement with the same name and port`, async () => {
    assert.deepEqual(await conflict(action, 'replaced'), { stops: [], attempts: 1 });
  });
  for (const scenario of ['edited', 'edited during save', 'removed', 'renamed', 'address', 'address during save', 'ambiguous'] as const) {
    test(`${action} rejects a stale service or requested port (${scenario})`, async () => {
      assert.deepEqual(await conflict(action, scenario), { stops: [], attempts: 1 });
    });
  }
}
for (const scenario of ['moved', 'cancel', 'missing', 'unknown', 'failed'] as const) {
  test(`no stop or retry when port ownership or editor confirmation fails (${scenario})`, async () => {
    assert.deepEqual(await conflict('lens', scenario), { stops: [], attempts: 1 });
  });
}
for (const scenario of ['single', 'saved', 'exact', 'wildcard owner', 'wildcard request'] as const) {
  test(`stop by ID and apply once (${scenario})`, async () => {
    assert.deepEqual(await conflict('lens', scenario), { stops: [nginx.Id], attempts: 2 });
  });
}

test('the palette guard blocks Stop without an editor response but Restart keeps the files open', async () => {
  const docker = { containers: { top: async () => ({ Titles: [], Processes: [] }) } } as unknown as DockerClient;
  const container = nginx as unknown as ContainerSummary;
  assert.equal(await mayEnd({ docker }, 'stop', container), false);
  assert.equal(await mayEnd({ docker }, 'restart', container), true);
});
