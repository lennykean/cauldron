// Repository.attach watches `.git/refs/**` via VS Code's general watcher so new tags, branches, and remote refs wake Git.

import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

const mocks = {
  vscode: `
    export class Uri {
      constructor(path) { this.scheme = 'file'; this.path = path; this.fsPath = path; }
      static file(path) { return new Uri(path); }
    }
    export class RelativePattern {
      constructor(baseUri, pattern) { this.baseUri = baseUri; this.pattern = pattern; }
    }
    export class EventEmitter {
      #listeners = new Set();
      event = (fn) => { this.#listeners.add(fn); return { dispose: () => this.#listeners.delete(fn) }; };
      fire(value) { for (const fn of [...this.#listeners]) fn(value); }
      dispose() { this.#listeners.clear(); }
    }
    export const createdWatchers = [];
    export const workspace = {
      getConfiguration: () => ({ get: () => true }),
      createFileSystemWatcher(pattern) {
        const created = new EventEmitter();
        const changed = new EventEmitter();
        const deleted = new EventEmitter();
        const watcher = {
          pattern,
          disposed: false,
          onDidCreate: created.event,
          onDidChange: changed.event,
          onDidDelete: deleted.event,
          fireCreate: (uri) => created.fire(uri),
          fireChange: (uri) => changed.fire(uri),
          fireDelete: (uri) => deleted.fire(uri),
          dispose() { this.disposed = true; },
        };
        createdWatchers.push(watcher);
        return watcher;
      },
    };
  `,
  'vscode-git/fileSystemProvider': `export class GitFileSystemProvider { eventuallyFireChangeEvents() {} }`,
  'vscode-git/repository': `
    export class Repository {
      constructor(root, dotGit) {
        this.root = root;
        this.dotGit = dotGit;
        this.isRepositoryHuge = false;
        this.sourceControlDisposables = undefined;
        this.repoChanges = [];
        this.statusCalls = 0;
        this._onDidChangeRepository = { fire: (uri) => this.repoChanges.push(uri.fsPath) };
      }
      get isAttached() { return this.sourceControlDisposables !== undefined; }
      attach() { this.sourceControlDisposables = []; }
      detach() { for (const d of this.sourceControlDisposables ?? []) d.dispose(); this.sourceControlDisposables = undefined; }
      onFileChange() {}
      whenIdleAndFocused() { return Promise.resolve(); }
      checkIgnore() { return Promise.resolve(new Set()); }
      status() { this.statusCalls++; return Promise.resolve(); }
    }
  `,
};

const urls = Object.fromEntries(Object.entries(mocks).map(([k, v]) => [k, `data:text/javascript,${encodeURIComponent(v)}`]));
register(`data:text/javascript,${encodeURIComponent(`
  const urls = ${JSON.stringify(urls)};
  export const resolve = (name, context, next) => (urls[name] ? { url: urls[name], shortCircuit: true } : next(name, context));
`)}`);

const vscode = await import('vscode') as unknown as {
  Uri: { file(path: string): { fsPath: string } };
  createdWatchers: Array<{
    pattern: { baseUri: { fsPath: string }; pattern: string };
    disposed: boolean;
    fireCreate(uri: { fsPath: string }): void;
    fireChange(uri: { fsPath: string }): void;
    fireDelete(uri: { fsPath: string }): void;
  }>;
};
const { Repository } = await import('vscode-git/repository') as unknown as {
  Repository: new (root: string, dotGit: { path: string; commonPath?: string }) => {
    attach(): void;
    detach(): void;
    repoChanges: string[];
    statusCalls: number;
  };
};
const { refreshSooner } = await import('../src/overrides.ts');

test('attach watches .git/refs/** (or commonPath/refs for worktrees), wakes Git on ref changes, and disposes on detach', async () => {
  refreshSooner();
  const repo = new Repository('/shop/wt', { path: '/shop/.git/worktrees/wt', commonPath: '/shop/.git' });
  repo.attach();
  assert.equal(vscode.createdWatchers.length, 1);
  const watcher = vscode.createdWatchers[0]!;
  assert.equal(watcher.pattern.baseUri.fsPath, '/shop/.git/refs');
  assert.equal(watcher.pattern.pattern, '**');

  watcher.fireCreate(vscode.Uri.file('/shop/.git/refs/tags/v1'));
  watcher.fireChange(vscode.Uri.file('/shop/.git/refs/remotes/origin/main'));
  watcher.fireDelete(vscode.Uri.file('/shop/.git/refs/heads/old'));
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(repo.repoChanges, [
    '/shop/.git/refs/tags/v1',
    '/shop/.git/refs/remotes/origin/main',
    '/shop/.git/refs/heads/old',
  ]);
  assert.ok(repo.statusCalls >= 1, `expected status refresh, got ${repo.statusCalls}`);

  repo.detach();
  assert.equal(watcher.disposed, true);
});
