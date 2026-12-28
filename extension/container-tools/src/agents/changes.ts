// Tracks per-session project changes for coding agents inside the extension host, serves
// pre-prompt file contents for Review, and opens VS Code's multi-diff editor.

import * as vscode from 'vscode';
import type { EditorLink } from '../../../../cli/tools/editor-link.ts';
import type { AgentChanges } from '../../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import { pruneStaleChangesDirs, removeSessionChangesDir, SessionChanges, type ChangesSummary, type Exec } from '../../../agents/src/changes.ts';

const BEFORE_SCHEME = 'cauldron-agent-before';
const WATCH_DEBOUNCE = 500;
const WORKING_POLL = 2000;

export class ChangesInEditor implements vscode.Disposable {
  readonly #folder: string;
  readonly #exec: Exec;
  readonly #sessions = new Map<string, SessionChanges>();
  readonly #latest = new Map<string, ChangesSummary>();
  readonly #working = new Set<string>();
  readonly #disposables: vscode.Disposable[] = [];
  #watchers: vscode.Disposable[] = [];
  #refreshTimer: ReturnType<typeof setTimeout> | undefined;
  #workingTimer: ReturnType<typeof setInterval> | undefined;
  #disposed = false;

  constructor(folder: string, link: Pick<EditorLink, 'run'>) {
    this.#folder = folder.replace(/\/+$/, '') || '/';
    this.#exec = async (command, env, signal) => {
      const { exit, output, errors } = await link.run(command, { environment: env, signal });
      return { exit: exit ?? 1, stdout: output, stderr: errors };
    };

    this.#disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, {
        provideTextDocumentContent: async (uri) => {
          const params = new URLSearchParams(uri.query);
          const session = params.get('session') ?? '';
          const oid = params.get('oid') ?? '';
          if (!oid) return '';
          const tracker = this.#sessions.get(session);
          if (!tracker) throw new Error('Could not read the previous version of this file.');
          return tracker.readBefore(oid);
        },
      }),
      vscode.commands.registerCommand('_cauldron.agentChanges.snapshot', (session: unknown, timeoutMs?: unknown) =>
        typeof session === 'string' ? this.snapshot(session, typeof timeoutMs === 'number' ? timeoutMs : 200) : false,
      ),
      vscode.commands.registerCommand('_cauldron.agentChanges.state', (session: unknown, state: unknown) =>
        typeof session === 'string' && typeof state === 'string' ? this.onState(session, state) : undefined,
      ),
      vscode.commands.registerCommand('_cauldron.agentChanges.forget', (session: unknown) =>
        typeof session === 'string' ? this.forget(session) : undefined,
      ),
      vscode.commands.registerCommand('_cauldron.agentChanges.prune', (live: unknown) =>
        Array.isArray(live) ? this.prune(live.filter((one): one is string => typeof one === 'string')) : undefined,
      ),
      vscode.commands.registerCommand('_cauldron.agentChanges.review', (session: unknown) =>
        typeof session === 'string' ? this.review(session) : undefined,
      ),
    );
  }

  /** Takes a pre-prompt snapshot for `session` (bounded by `timeoutMs` so prompts are never held up). */
  async snapshot(session: string, timeoutMs = 200): Promise<boolean> {
    if (this.#disposed || !session) return false;
    const tracker = this.#trackerFor(session);
    if (!tracker) return false;
    this.#latest.delete(session);
    this.#publish(session, undefined);
    const ok = await tracker.snapshot(timeoutMs);
    this.#syncWatchers();
    return ok;
  }

  async onState(session: string, state: string): Promise<void> {
    if (this.#disposed || !session) return;
    if (state === 'working') {
      this.#working.add(session);
      this.#syncWatchers();
      return;
    }
    const wasWorking = this.#working.delete(session);
    const tracker = this.#sessions.get(session);
    if (!tracker || !tracker.hasSnapshot) {
      this.#syncWatchers();
      return;
    }
    if (wasWorking) await tracker.noteTurnFinished();
    await this.#refreshSession(session);
    this.#syncWatchers();
  }

  async forget(session: string): Promise<void> {
    this.#working.delete(session);
    this.#latest.delete(session);
    const tracker = this.#sessions.get(session);
    this.#sessions.delete(session);
    this.#publish(session, undefined);
    if (tracker) await tracker.dispose();
    else await removeSessionChangesDir(this.#exec, session, { sh: '/bin/sh' });
    this.#syncWatchers();
  }

  /** Removes temporary directories left behind by sessions that no longer run (e.g. after a reload). */
  async prune(liveSessions: readonly string[]): Promise<void> {
    if (this.#disposed) return;
    await pruneStaleChangesDirs(this.#exec, liveSessions, { sh: '/bin/sh' });
  }

  async review(session: string): Promise<void> {
    if (this.#disposed || !session) return;
    const summary = (await this.#refreshSession(session)) ?? this.#latest.get(session);
    if (!summary || summary.list.length === 0) return;

    const root = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(this.#folder);
    const resources: [vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined][] = summary.list.map((file) => {
      const fileUri = vscode.Uri.joinPath(root, ...file.path.split('/'));
      const beforeUri =
        file.status === 'A'
          ? undefined
          : fileUri.with({
              scheme: BEFORE_SCHEME,
              query: `session=${encodeURIComponent(session)}&oid=${encodeURIComponent(file.oldOid)}`,
            });
      const afterUri = file.status === 'D' ? undefined : fileUri;
      return [fileUri, beforeUri, afterUri];
    });
    await vscode.commands.executeCommand('vscode.changes', 'Changes', resources);
  }

  #trackerFor(session: string): SessionChanges | undefined {
    let tracker = this.#sessions.get(session);
    if (!tracker) {
      try {
        tracker = new SessionChanges({ session, folder: this.#folder, sh: '/bin/sh', git: '/opt/cauldron/bin/git', exec: this.#exec });
        this.#sessions.set(session, tracker);
      } catch {
        return undefined;
      }
    }
    return tracker;
  }

  async #refreshSession(session: string): Promise<ChangesSummary | undefined> {
    const tracker = this.#sessions.get(session);
    if (!tracker || !tracker.hasSnapshot) {
      this.#latest.delete(session);
      this.#publish(session, undefined);
      return undefined;
    }
    const summary = await tracker.diff(this.#working.has(session)).catch(() => undefined);
    if (summary && summary.files > 0) {
      this.#latest.set(session, summary);
      this.#publish(session, { files: summary.files, added: summary.added, removed: summary.removed, since: summary.since });
    } else {
      this.#latest.delete(session);
      this.#publish(session, undefined);
    }
    this.#syncWatchers();
    return summary;
  }

  #scheduleRefresh(): void {
    if (this.#disposed || this.#refreshTimer) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = undefined;
      void this.#refreshAll();
    }, WATCH_DEBOUNCE);
  }

  async #refreshAll(): Promise<void> {
    const active = [...this.#sessions.entries()].filter(([, tracker]) => tracker.hasSnapshot).map(([session]) => session);
    for (const session of active) {
      await this.#refreshSession(session);
    }
  }

  /** Keeps watchers and polling strictly zero-cost when no agent has an active snapshot. */
  #syncWatchers(): void {
    if (this.#disposed) return;
    const hasActive = [...this.#sessions.values()].some((tracker) => tracker.hasSnapshot);
    if (hasActive && this.#watchers.length === 0) {
      const watcher = vscode.workspace.createFileSystemWatcher('**/*');
      const onChange = () => this.#scheduleRefresh();
      this.#watchers = [
        watcher,
        watcher.onDidChange(onChange),
        watcher.onDidCreate(onChange),
        watcher.onDidDelete(onChange),
        vscode.workspace.onDidSaveTextDocument(onChange),
      ];
    } else if (!hasActive && this.#watchers.length > 0) {
      for (const one of this.#watchers) one.dispose();
      this.#watchers = [];
      if (this.#refreshTimer) {
        clearTimeout(this.#refreshTimer);
        this.#refreshTimer = undefined;
      }
    }

    const hasWorkingSnapshot = [...this.#working].some((session) => this.#sessions.get(session)?.hasSnapshot);
    if (hasWorkingSnapshot && !this.#workingTimer) {
      this.#workingTimer = setInterval(() => {
        for (const session of this.#working) {
          if (this.#sessions.get(session)?.hasSnapshot) void this.#refreshSession(session);
        }
      }, WORKING_POLL);
    } else if (!hasWorkingSnapshot && this.#workingTimer) {
      clearInterval(this.#workingTimer);
      this.#workingTimer = undefined;
    }
  }

  #publish(session: string, changes: Omit<AgentChanges, 'sharedProject'> | undefined): void {
    if (this.#disposed) return;
    void vscode.commands.executeCommand('_cauldron.agentChangesUpdate', session, changes);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    if (this.#workingTimer) clearInterval(this.#workingTimer);
    for (const one of this.#watchers) one.dispose();
    this.#watchers = [];
    for (const one of this.#disposables) one.dispose();
    for (const tracker of this.#sessions.values()) void tracker.dispose();
    this.#sessions.clear();
    this.#latest.clear();
    this.#working.clear();
  }
}
