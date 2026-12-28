// Asks who makes the commits, see person.ts.

import * as vscode from 'vscode';
import { Git, GitError } from 'vscode-git/git';
import { askPerson, savePerson } from './ask-person.ts';
import { lacksPerson, type Ask, type Person } from './person.ts';

/** VS Code's words for an error with this code. */
const MISSING = { gitErrorCode: 'NoUserNameConfigured', message: 'Make sure you configure your "user.name" and "user.email" in git.' };

export function askWhoCommits(): void {
  const run = Git.prototype._exec;
  /** Two commands at the same time make one question. */
  let question: Promise<Person | undefined> | undefined;

  Git.prototype._exec = async function (args, options = {}) {
    const git: Ask = async (...args) => (await run.call(this, args, { cwd: options.cwd, log: false })).stdout.trim();
    if (await lacksPerson(args, git)) {
      question ??= askPerson().finally(() => (question = undefined));
      const person = await question;
      if (!person) {
        ignoreNextError(vscode.l10n.t(MISSING.message));
        throw new GitError({ ...MISSING, gitCommand: args[0], gitArgs: args });
      }
      await savePerson(person, git);
    }
    return run.call(this, args, options);
  };
}

/** Whoever has just closed the question knows what is missing. */
function ignoreNextError(expected: string): void {
  const show: (message: string, ...rest: any[]) => Thenable<any> = vscode.window.showErrorMessage;
  vscode.window.showErrorMessage = async (message: string, ...rest: unknown[]) => {
    vscode.window.showErrorMessage = show;
    return message === expected ? undefined : show(message, ...rest);
  };
}
