// Offers to remove a lock that an interrupted Git has left, see lock.ts.

import * as vscode from 'vscode';
import { Git } from 'vscode-git/git';
import { type Around, withoutOldLocks } from './lock.ts';

const TEXT =
  'Git was interrupted and left a lock. No Git is running any more, so you can remove it: files and commits stay.';
const REMOVE = 'Remove Lock';
/** VS Code tries a command several times if there is a lock. Whoever said no has said it for all of them. */
const NO_LASTS = 60_000;

export function explainOldLocks(around: Omit<Around, 'ask'>): void {
  const run = Git.prototype._exec;
  /** Several commands at the same time make one question. */
  let question: Promise<boolean> | undefined;
  let refusedAt = -Infinity;

  const ask = (): Promise<boolean> => {
    if (performance.now() < refusedAt + NO_LASTS) return Promise.resolve(false);
    question ??= Promise.resolve(vscode.window.showWarningMessage(TEXT, REMOVE)).then((answer) => {
      question = undefined;
      if (answer !== REMOVE) refusedAt = performance.now();
      return answer === REMOVE;
    });
    return question;
  };

  Git.prototype._exec = function (args, options = {}) {
    return withoutOldLocks(() => run.call(this, args, options), { ...around, ask });
  };
}
