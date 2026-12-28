// The question who makes the commits. Our Git asks it, and the container tools do if VS Code's own Git runs in its place.

import * as vscode from 'vscode';
import { lacksPerson, type Ask, type Person } from './person.ts';

const TITLE = 'Commit Author';

/** Asks before a command of VS Code's own Git, if Git would miss the answer. False if the person has given none. */
export async function askBefore(command: string, git: Ask): Promise<boolean> {
  if (!(await lacksPerson([/pull|sync/i.test(command) ? 'pull' : 'commit'], git))) return true;
  const person = await askPerson();
  if (person) await savePerson(person, git);
  return !!person;
}

export async function savePerson({ name, email }: Person, git: Ask): Promise<void> {
  await git('config', '--global', 'user.name', name);
  await git('config', '--global', 'user.email', email);
}

export async function askPerson(): Promise<Person | undefined> {
  const name = await askFor({ step: 1, prompt: 'Name, public in the history of the project', placeholder: 'Ada Lovelace' });
  const email = name && (await askFor({ step: 2, prompt: 'E-mail address, public in the history of the project', placeholder: 'ada@example.com' }));
  return name && email ? { name, email } : undefined;
}

function askFor({ step, prompt, placeholder }: { step: number; prompt: string; placeholder: string }): Promise<string | undefined> {
  const box = vscode.window.createInputBox();
  Object.assign(box, { title: TITLE, step, totalSteps: 2, prompt, placeholder, ignoreFocusOut: true });
  return new Promise((resolve) => {
    box.onDidAccept(() => {
      const text = box.value.trim();
      if (!text) return;
      resolve(text);
      box.hide();
    });
    box.onDidHide(() => {
      resolve(undefined);
      box.dispose();
    });
    box.show();
  });
}
