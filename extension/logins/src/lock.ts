// The lock of the logins: opening it once after each start of the browser, and choosing what opens it.

import { ApiError, type CauldronClient, type LoginProtection } from '@cauldron/api-client';
import { computer } from '../../../desktop/src/model/computer.ts';
import type { Dialog, DialogChoice, DialogContent } from './dialog.ts';
import type { KeyCookie } from './key-cookie.ts';
import { byBrowser, Cancelled, fromPasskey, fromPassword, newPasskey, newPassword, randomKey, type NewKey } from './keys.ts';

export interface LockOptions {
  logins: Pick<CauldronClient['logins'], 'list' | 'unlock' | 'protect' | 'startAgain'>;
  cookie: KeyCookie;
  /** Tests cannot wait for so long. */
  rounds?: number;
}

/** A PC tries thousands of passwords each second, so a short one is none. */
const SHORTEST = 10;
const NOTHING = 'If you lose it, your saved logins, variables and files are lost too.';

const isWrongKey = (error: unknown) => error instanceof ApiError && error.status === 403;

/** Opens the lock without a question, if the browser has the key. Returns whether it is open. */
export async function openQuietly({ logins, cookie }: LockOptions): Promise<boolean> {
  if (!cookie.key) return false;
  try {
    await logins.unlock(cookie.key);
    return true;
  } catch (error) {
    if (isWrongKey(error)) return false;
    throw error;
  }
}

/** What a window can find out about a key that somebody else has written into the cookie. */
export async function isRightKey(logins: LockOptions['logins'], key: string): Promise<boolean> {
  if (!key) return (await logins.list()).protection === null;
  return logins.unlock(key).then(() => true, () => false);
}

/** Before somebody does something with their logins. Returns whether they are open. */
export async function openWhenClosed(dialog: Dialog, options: LockOptions, signal: AbortSignal): Promise<boolean> {
  const { lock, protection } = await options.logins.list();
  return lock !== 'closed' || (await openQuietly(options)) || askOnce(() => openLock(dialog, protection!, options, signal));
}

let asking: Promise<boolean | undefined> | undefined;

/**
 * Somebody clicks **Unlock…**, and at the same moment a program needs a login: one question is for both. If it goes
 * away without an answer, because its program has ended, the next one asks. Returns whether the lock is open.
 */
export async function askOnce(ask: () => Promise<boolean | undefined>): Promise<boolean> {
  while (asking) {
    const answer = await asking.catch(() => undefined);
    if (answer !== undefined) return answer;
  }
  asking = ask().finally(() => (asking = undefined));
  return (await asking) ?? false;
}

/** Returns whether the lock is open. */
export async function openLock(dialog: Dialog, by: LoginProtection, { logins, cookie }: LockOptions, signal: AbortSignal): Promise<boolean> {
  let problem: string | undefined;
  for (;;) {
    const { button, values } = await dialog.ask({ ...asked(by), problem });
    problem = undefined;
    if (button === 'cancel') return false;
    if (button === 'lost') {
      if (await startAgain(dialog)) {
        await logins.startAgain();
        cookie.forget();
        return true;
      }
      continue;
    }
    if (by.kind === 'password' && !values.password) continue;
    try {
      const waiting = by.kind === 'password' ? 'Unlocking…' : 'Waiting for your passkey…';
      const key = await withProgress(dialog, { ...asked(by), progress: waiting }, signal, (signal) =>
        by.kind === 'password' ? fromPassword(values.password!, by) : fromPasskey(by, signal));
      await logins.unlock(key);
      cookie.keep('once', key);
      return true;
    } catch (error) {
      if (error instanceof Cancelled) continue;
      if (isWrongKey(error)) problem = by.kind === 'password' ? 'Wrong password.' : 'Wrong passkey.';
      else problem = (error as Error).message;
    }
  }
}

const TITLE = 'Unlock logins';
const LATER = { id: 'cancel', label: 'Not Now' };

function asked({ kind }: LoginProtection): DialogContent {
  if (kind === 'browser') {
    return {
      title: 'The key to your logins is gone',
      text: [
        'The cookies of this page were deleted, or this browser profile is a copy. Nothing here can open your logins, variables and files any more. If this is a copy, the old profile still can.',
      ],
      buttons: [LATER, { id: 'lost', label: 'Start Again…' }],
    };
  }
  return kind === 'password'
    ? { title: TITLE, text: [], fields: [{ name: 'password', label: 'Password', isSecret: true }], buttons: [{ id: 'unlock', label: 'Unlock', submits: true }, LATER], link: { id: 'lost', label: 'Forgot Password…' } }
    : { title: TITLE, text: [], buttons: [{ id: 'unlock', label: 'Use Passkey' }, LATER], link: { id: 'lost', label: 'Lost Passkey…' } };
}

async function startAgain(dialog: Dialog): Promise<boolean> {
  const { button } = await dialog.ask({
    title: 'Delete all logins, variables and files?',
    text: ['This cannot be undone. Environments stay.'],
    buttons: [{ id: 'back', label: 'Back' }, { id: 'delete', label: 'Delete' }],
  });
  return button === 'delete';
}

/** Shows that something goes on. Somebody can stop it. */
async function withProgress<T>(dialog: Dialog, content: DialogContent, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const stopped = dialog.ask({ ...content, fields: undefined, link: undefined, buttons: [{ id: 'cancel', label: 'Cancel' }] }).then(() => {
    stop.abort();
    throw new Cancelled();
  });
  return Promise.race([work(AbortSignal.any([signal, stop.signal])), stopped]);
}

// --- Choosing

const CHOOSE = 'Protect logins';
type Choice = LoginProtection['kind'] | 'none';

/** What somebody needs to read them, and below it what that protects from. */
const CHOICES: (DialogChoice & { value: Choice })[] = [
  { value: 'none', label: 'Browser profile', about: 'Anyone with a copy of this browser profile can read them.' },
  { value: 'browser', label: `Browser profile and this ${computer}`, about: 'A copy of this browser profile cannot open them on another computer.' },
  { value: 'passkey', label: 'Passkey', about: 'A copy of this browser profile cannot open them without the passkey. Asked once per browser start.' },
  { value: 'password', label: 'Password', about: 'A copy of this browser profile cannot open them without the password. Asked once per browser start.' },
];

/** *Protect Logins…*: what somebody needs to open them. */
export async function chooseProtection(dialog: Dialog, options: LockOptions, signal: AbortSignal): Promise<void> {
  const { logins, cookie } = options;
  if (!(await openWhenClosed(dialog, options, signal))) return;
  let chosen: Choice = cookie.next ? 'browser' : ((await logins.list()).protection?.kind ?? 'none');
  let problem: string | undefined;
  for (;;) {
    const content: DialogContent = {
      title: CHOOSE,
      text: [],
      fields: [{ name: 'choice', label: 'Opens with', choices: CHOICES, value: chosen }],
      buttons: [{ id: 'choose', label: 'Choose' }, { id: 'cancel', label: 'Cancel' }],
      problem,
    };
    const { button, values } = await dialog.ask(content);
    if (button === 'cancel') return;
    chosen = values.choice as Choice;
    try {
      if (await protect(dialog, chosen, options, signal)) return;
      problem = undefined;
    } catch (error) {
      problem = error instanceof Cancelled ? undefined : (error as Error).message;
    }
  }
}

/** Returns false if somebody goes back. */
async function protect(dialog: Dialog, choice: Choice, { logins, cookie, rounds }: LockOptions, signal: AbortSignal): Promise<boolean> {
  const buttons = [{ id: 'cancel', label: 'Cancel' }];
  if (choice === 'none') {
    await withProgress(dialog, { title: CHOOSE, progress: 'Saving…', buttons }, signal, () => logins.protect(null));
    cookie.forget();
    return true;
  }
  if (choice === 'browser') {
    // The rest is `lockWhenSafe`, which needs a minute.
    if (!cookie.keep('new', randomKey())) throw new Error('This needs cookies, and the browser blocks them.');
    return true;
  }
  const made = choice === 'password' ? await askForPassword(dialog, rounds, signal) : await withProgress(dialog, { title: 'Create passkey', text: [NOTHING], progress: 'Waiting for your passkey…', buttons }, signal, newPasskey);
  if (!made) return false;
  await logins.protect(made.protection, made.key);
  cookie.keep('once', made.key);
  return true;
}

async function askForPassword(dialog: Dialog, rounds: number | undefined, signal: AbortSignal): Promise<NewKey | undefined> {
  let problem: string | undefined;
  for (;;) {
    const content: DialogContent = {
      title: 'Choose password',
      text: [NOTHING],
      fields: [{ name: 'password', label: 'Password', isSecret: true }, { name: 'again', label: 'Repeat password', isSecret: true }],
      buttons: [{ id: 'protect', label: 'Protect', submits: true }, { id: 'cancel', label: 'Back' }],
    };
    const { button, values } = await dialog.ask({ ...content, problem });
    if (button === 'cancel') return undefined;
    const password = values.password ?? '';
    if (password.length < SHORTEST) problem = `At least ${SHORTEST} characters.`;
    else if (password !== values.again) problem = 'The passwords do not match.';
    else return withProgress(dialog, { ...content, progress: 'Locking…' }, signal, () => newPassword(password, rounds));
  }
}

/**
 * Somebody has chosen the browser's own key. It only opens the logins when the browser has written it to the disk for
 * sure: if the PC lost power before that, nobody could read them any more. Until then, everything stays as it was.
 */
export async function lockWhenSafe({ logins, cookie }: LockOptions, sleep: (time: number) => Promise<unknown>): Promise<void> {
  for (let next = cookie.next; next; next = cookie.next) {
    if (next.wait > 0) {
      await sleep(next.wait);
      continue;
    }
    await logins.protect(byBrowser, next.key);
    // The same key, so it does not matter when this gets to the disk.
    if (cookie.next?.key === next.key) cookie.keep('stays', next.key);
  }
}
