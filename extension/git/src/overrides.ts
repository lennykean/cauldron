// Replaces the methods of VS Code's classes that wait before they look at the files again, see refresh.ts.

import path from 'node:path';
import { RelativePattern, Uri, workspace } from 'vscode';
import { GitFileSystemProvider } from 'vscode-git/fileSystemProvider';
import { Repository } from 'vscode-git/repository';
import { Refresh } from './refresh.ts';

const refreshes = new WeakMap<Repository, Refresh>();

export function refreshSooner(): void {
  Repository.prototype.onFileChange = function (uri: Uri) {
    if (!workspace.getConfiguration('git').get('autorefresh')) return;
    // With more than 10,000 changes, people press the button when they want to know.
    if (this.isRepositoryHuge && uri.fsPath !== this.root && uri.fsPath !== this.dotGit.path) return;
    let refresh = refreshes.get(this);
    if (!refresh) refreshes.set(this, (refresh = new Refresh(this)));
    void refresh.changedIn(uri.fsPath);
  };

  const attach = Repository.prototype.attach;
  Repository.prototype.attach = function (isFolderLocation?: boolean) {
    const wasAttached = this.isAttached;
    attach.call(this, isFolderLocation);
    if (wasAttached || !this.isAttached) return;
    // VS Code's DotGitWatcher only watches `.git/*` and the single current upstream ref.
    // Watching `.git/refs/**` ensures new tags, branches, and remote refs from a terminal still wake Git.
    const refsDir = path.join(this.dotGit.commonPath ?? this.dotGit.path, 'refs');
    const refs = workspace.createFileSystemWatcher(new RelativePattern(Uri.file(refsDir), '**'));
    const notify = (uri: Uri) => {
      this.onFileChange(uri);
      this._onDidChangeRepository.fire(uri);
    };
    this.sourceControlDisposables.push(refs, refs.onDidCreate(notify), refs.onDidChange(notify), refs.onDidDelete(notify));
  };

  // The old versions of open files, for example on the left side of a comparison. Many changes at once are one event.
  let timer: ReturnType<typeof setTimeout> | undefined;
  GitFileSystemProvider.prototype.eventuallyFireChangeEvents = function () {
    clearTimeout(timer);
    timer = setTimeout(() => void this.fireChangeEvents());
  };
}
