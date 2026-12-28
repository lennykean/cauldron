// Logins, as far as people are asked about them. The engine keeps them: see docs/logins.md.

import type { CauldronClient } from '@cauldron/api-client';
import type { LoginTask } from '../../../desktop/src/protocol.ts';
import { type Dialog, oneAtATime, type ShowDialog } from './dialog.ts';
import { storeFiles } from './files.ts';
import { KeyCookie, pageJar } from './key-cookie.ts';
import { LastInput } from './last-input.ts';
import { chooseProtection, isRightKey, lockWhenSafe, openWhenClosed } from './lock.ts';
import { manage } from './manage.ts';
import { PageDialog } from './page-dialog.ts';
import { addSshKey } from './ssh-key.ts';
import { showQuestions, type QuestionsOptions } from './questions.ts';

export { OpenQuestions, type OpenQuestion } from './open-questions.ts';
export type { CodeLogin } from './sign-in.ts';

export interface PageQuestions extends Pick<QuestionsOptions, 'startCodeLogin' | 'open'> {
  /** With a connection that may answer. */
  client: Pick<CauldronClient, 'logins' | 'files'>;
}

/** For the whole page, also when the engine starts again. Somebody can click into a frame long before a dialog opens. */
let page: { cookie: KeyCookie; last: LastInput } | undefined;
function ofPage(): NonNullable<typeof page> {
  const { signal } = new AbortController();
  return (page ??= { cookie: new KeyCookie(pageJar, signal), last: new LastInput(signal) });
}

const sleep = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

/** *Protect Logins…*: lets somebody choose what opens their logins, variables and files. */
export async function protectLogins({ logins }: Pick<CauldronClient, 'logins'>): Promise<void> {
  const options = { logins, cookie: ofPage().cookie };
  await showNow((dialog, signal) => chooseProtection(dialog, options, signal));
  void finishLocking(options);
}

/** *Add SSH Key…*: makes one before a program needs it, or takes the one that somebody has. */
export async function addKey({ logins }: Pick<CauldronClient, 'logins'>): Promise<void> {
  await showNow((dialog) => addSshKey(dialog, { logins, title: 'Add SSH key', text: [] }));
}

/** What somebody does on the page *Logins and Secrets*. If it is locked, that comes first. */
export async function manageLogins({ logins, files }: Pick<CauldronClient, 'logins' | 'files'>, task: LoginTask): Promise<void> {
  if (task.task === 'protect') return protectLogins({ logins });
  const lock = { logins, cookie: ofPage().cookie };
  await showNow(async (dialog, signal) => {
    if ((await openWhenClosed(dialog, lock, signal)) && task.task !== 'unlock') await manage(dialog, task, { logins, files });
  });
}

/** Somebody has asked for it, so nothing else goes on. */
async function showNow(work: (dialog: Dialog, signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const closed = new AbortController();
  try {
    const show = oneAtATime((place) => new PageDialog(place, ofPage().last));
    await show((dialog) => work(dialog, closed.signal), closed.signal, 'middle');
  } finally {
    closed.abort();
  }
}

const finishLocking = (options: Parameters<typeof lockWhenSafe>[0]) =>
  lockWhenSafe(options, sleep).catch((error) => console.error('The logins are not locked yet. The next window tries it again.', error));

/** Shows what the engine asks in this page, until `signal` is aborted. */
export function showLoginQuestions({ client: { logins, files }, ...options }: PageQuestions, signal: AbortSignal): Promise<void> {
  const { cookie, last } = ofPage();
  const open = (): ShowDialog => oneAtATime((place) => new PageDialog(place, last));
  // What a project needs can wait for a long time, and a push behind it cannot.
  const [corner, others] = [open(), open()];
  cookie.isRight = (key) => isRightKey(logins, key);
  const lock = { logins, cookie };
  void finishLocking(lock);
  return showQuestions({
    ...options,
    lock,
    logins,
    store: (name, chosen) => storeFiles(files, name, chosen),
    sinceLastInput: () => last.age,
    isVisible: () => document.visibilityState === 'visible',
    showDialog: (work, signal, place) => (place === 'corner' ? corner : others)(work, signal, place),
  }, signal);
}
