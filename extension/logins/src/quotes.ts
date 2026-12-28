// Questions in the words of a program: the passphrase of an SSH key, whether a server is the right one, or a login
// for an older version of Git.
//
// A program can say anything, and gets what somebody types. So a dialog shows its words as a quote, and says who
// gets the answer. Only for a server's key, where the answer is no secret, does it say things in its own words.

import type { LoginAsker, LoginWant } from '@cauldron/api-client';
import type { Dialog } from './dialog.ts';
import { code } from './marks.ts';
import { sentence } from './words.ts';

type TextWant = Extract<LoginWant, { kind: 'text' }>;

const NEW_HOST = /authenticity of host '([^' ]+)[^']*' can't be established[^]*?(\w+) key fingerprint is (SHA256:[\w+/=]+)/;

/** GitHub says itself which keys it has. A page can read that. */
const GITHUB_KEYS = 'https://api.github.com/meta';

/** Undefined if nobody can say. */
export const githubKeys = (get: typeof fetch): Promise<string[] | undefined> =>
  get(GITHUB_KEYS).then((answer) => answer.json()).then(({ ssh_key_fingerprints: keys }) => Object.values(keys as Record<string, string>).map((key) => `SHA256:${key}`), () => undefined);

/** Undefined if somebody does not want to answer. */
export async function answerText(dialog: Dialog, { text, prompt }: TextWant, asker: LoginAsker, get: typeof fetch = fetch): Promise<string | undefined> {
  const [, host, type, fingerprint] = NEW_HOST.exec(text) ?? [];
  if (host) return isKnown(dialog, asker, get, host, type!, fingerprint!);
  const quote = text.trim();
  if (prompt === 'none') {
    await dialog.ask({ title: sentence(asker, 'says something'), quote, buttons: [{ id: 'close', label: 'Close' }] });
    return undefined;
  }
  const title = sentence(asker, 'asks');
  if (prompt === 'confirm' || /\(yes\/no/.test(quote)) {
    const { button } = await dialog.ask({ title, quote, buttons: [{ id: 'yes', label: 'Yes' }, { id: 'cancel', label: 'No' }] });
    return button === 'yes' ? 'yes' : undefined;
  }
  const { button, values } = await dialog.ask({
    title,
    quote,
    fields: [{ name: 'text', label: `Your answer goes to ${asker.container}`, isSecret: !/^username/i.test(quote) }],
    buttons: [{ id: 'send', label: 'Send', submits: true }, { id: 'cancel', label: 'Cancel' }],
  });
  return button === 'send' ? values.text : undefined;
}

/** SSH has never seen this server, and wants to know whether it is the right one. */
async function isKnown(dialog: Dialog, asker: LoginAsker, get: typeof fetch, host: string, type: string, fingerprint: string): Promise<string | undefined> {
  let problem: string | undefined;
  if (host === 'github.com') {
    const keys = await githubKeys(get);
    if (keys?.includes(fingerprint)) return 'yes';
    if (keys) problem = 'This is not GitHub’s key. Somebody else may be answering.';
  }
  const cancel = { id: 'cancel', label: 'Cancel' };
  const { button } = await dialog.ask({
    title: `Connect to ${host} for the first time?`,
    text: [sentence(asker, 'connects to it with SSH'), 'Compare the key if you know it.', `${type}: ${code(fingerprint)}`],
    problem,
    buttons: problem ? [cancel, { id: 'ok', label: 'Connect Anyway' }] : [{ id: 'ok', label: 'Connect' }, cancel],
  });
  return button === 'ok' ? 'yes' : undefined;
}
