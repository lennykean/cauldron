// What somebody sees who has to sign in to a Git server or a registry. The dialog stays until the server has taken
// the login, or until they do not want to any more.

import type { LoginAnswer, LoginAsker } from '@cauldron/api-client';
import type { Dialog, DialogButton, DialogContent } from './dialog.ts';
import { clean, named } from './marks.ts';
import type { Site } from './sites.ts';
import { sentence } from './words.ts';

export type NewLogin = NonNullable<LoginAnswer['signIn']>;

/** GitHub's login with a code, by its own program. */
export interface CodeLogin {
  /** What to type at GitHub. It takes a few seconds. */
  code: Promise<string>;
  /** Where to type it. */
  page: string;
  /** Resolves when somebody has allowed it there. */
  token: Promise<string>;
  stop(): void;
}

export interface SignIn {
  site: Site;
  repository: string;
  asker: LoginAsker;
  /** The name in the address of the repository, or the one that somebody had before. */
  account?: string;
  /** Why it asks again. */
  problem?: string;
  /** Hands the login over. Resolves with what is wrong with it, if anything is. */
  use(login: NewLogin): Promise<string | undefined>;
  /** Missing if the site has no such way, or if it cannot be used now. */
  startCodeLogin?(): CodeLogin;
}

const CANCEL: DialogButton = { id: 'cancel', label: 'Cancel' };

/** Resolves with whether somebody has signed in. */
export async function signIn(dialog: Dialog, request: SignIn): Promise<boolean> {
  let { problem } = request;
  if (request.startCodeLogin) {
    const result = await withCode(dialog, request, request.startCodeLogin());
    if (typeof result === 'boolean') return result;
    problem = result.problem;
  }
  return withSecret(dialog, { ...request, problem });
}

/** What is the same in all steps. */
const base = ({ site, asker }: SignIn) => ({
  title: `Sign in to ${site.name}`,
  text: [sentence(asker, 'needs it')],
  note: `Saved in this browser. ${asker.project ? `${asker.project.name} can use it from now on, other environments` : 'Environments'} ask first.`,
});

/** Resolves without an answer, and perhaps with the reason, if it has to be the other way. */
async function withCode(dialog: Dialog, request: SignIn, login: CodeLogin): Promise<boolean | { problem?: string }> {
  const content = base(request);
  const link: DialogButton = { id: 'token', label: 'Use a Token…' };
  const token = login.token.then((secret) => ({ secret }), (error: Error) => ({ problem: `GitHub gave no code: ${clean(error.message)}` }));
  try {
    const waiting = dialog.ask({ ...content, progress: 'Asking GitHub for a code…', buttons: [CANCEL], link });
    const first = await Promise.race([login.code.then((code) => ({ code }), () => token), waiting]);
    if ('button' in first) return first.button === 'token' && {};
    if (!('code' in first)) return 'secret' in first ? {} : first;
    const { code } = first;
    for (let hasOpened = false; ; hasOpened = true) {
      const pressed = dialog.ask({
        ...content,
        text: [...content.text, `Enter this code at GitHub, and allow ${named('GitHub CLI')}, which signs you in for Cauldron.`],
        code,
        ...(hasOpened && { progress: 'Waiting for GitHub…' }),
        buttons: [{ id: 'open', label: hasOpened ? 'Open GitHub Again' : 'Copy Code and Open GitHub', copies: code, opens: login.page }, CANCEL],
        link,
      });
      const next = await Promise.race([pressed, token]);
      if ('secret' in next) {
        const problem = await request.use({ account: '', secret: next.secret });
        return problem ? { problem } : true;
      }
      if ('problem' in next) return next;
      if ('button' in next && next.button !== 'open') return next.button === 'token' && {};
    }
  } finally {
    login.stop();
  }
}

/** With a token, or with a name and a password. */
async function withSecret(dialog: Dialog, request: SignIn): Promise<boolean> {
  const { site, repository } = request;
  const { title, text, note } = base(request);
  const open: DialogButton[] = site.tokenPage ? [{ id: 'open', label: `Open ${site.name}`, opens: site.tokenPage }] : [];
  const submit: DialogButton = { id: 'signIn', label: 'Sign In', submits: true };
  const content: DialogContent = site.anyAccount
    ? {
        title,
        text: [...text, site.tokenSteps!],
        fields: [{ name: 'secret', label: 'Token', isSecret: true, answersPaste: true }],
        buttons: [...open, submit, CANCEL],
        note,
      }
    : {
        title,
        text,
        fields: [{ name: 'account', label: 'User name', value: request.account }, { name: 'secret', label: 'Password or token', isSecret: true }],
        buttons: [submit, ...open, CANCEL],
        note,
      };
  let { problem } = request;
  for (;;) {
    const { button, values } = await dialog.ask({ ...content, problem });
    if (button === 'cancel') return false;
    const [account, secret] = site.anyAccount ? ['', values.secret!.trim()] : [values.account!.trim(), values.secret!];
    problem = undefined;
    if (button === 'open' || !secret) continue;
    const isForOne = isForSomeRepositories(secret) && repository;
    const cancelled = dialog.ask({ ...content, progress: `Signing in to ${site.name}…`, buttons: [CANCEL] }).then(() => 'cancelled' as const);
    const used = request.use({ account, secret, ...(isForOne && { repository }) }).then((problem) => ({ problem }));
    const result = await Promise.race([used, cancelled]);
    if (result === 'cancelled') return false;
    if (!result.problem) return true;
    problem = result.problem;
  }
}

/** GitHub's tokens for single repositories begin like this. */
export const isForSomeRepositories = (secret: string): boolean => secret.startsWith('github_pat_');
