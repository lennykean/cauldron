// A key for SSH, for somebody who has none here yet: Cauldron makes one, or takes the one that they have. The key stays in
// the engine's list, and the servers only get its public half.

import type { CauldronClient, Login } from '@cauldron/api-client';
import type { Dialog, DialogButton } from './dialog.ts';
import { clean, code } from './marks.ts';

export interface AddKey {
  logins: Pick<CauldronClient['logins'], 'add'>;
  title: string;
  /** Why somebody sees this. */
  text: string[];
  /** What programs can do with the key, next to the buttons that allow it. */
  gives?: string;
  /** Instead of "Done", with the key in place: what programs may do with it. */
  buttons?: DialogButton[];
  /** For the last step. */
  note?: string;
}

const CANCEL: DialogButton = { id: 'cancel', label: 'Cancel' };
const NAME = { name: 'name', label: 'Name', value: 'cauldron' };

/** Undefined if somebody does not want to. `button` is the last one that they have pressed. */
export async function addSshKey(dialog: Dialog, request: AddKey): Promise<{ key: Login; button: string } | undefined> {
  const key = await newKey(dialog, request);
  if (!key) return undefined;
  const { text } = key.key!;
  let hasCopied = false;
  for (;;) {
    const { button } = await dialog.ask({
      title: `Add ${code(key.name)} to the server`,
      text: ['Paste this public key into your account at the server.', ...(request.gives ? [request.gives] : [])],
      command: text,
      buttons: [{ id: 'copy', label: hasCopied ? 'Copied' : 'Copy', copies: text }, ...(request.buttons ?? [{ id: 'done', label: 'Done' }])],
      note: request.note,
    });
    if (button !== 'copy') return { key, button };
    hasCopied = true;
  }
}

async function newKey(dialog: Dialog, { logins, title, text }: AddKey): Promise<Login | undefined> {
  let isOwn = false;
  let problem: string | undefined;
  let name = NAME.value;
  for (;;) {
    const { button, values } = await dialog.ask({
      title,
      text,
      fields: [{ ...NAME, value: name }, ...(isOwn ? [{ name: 'secret', label: `Private key, such as the text of ${code('~/.ssh/id_ed25519')}`, isSecret: true }] : [])],
      buttons: [{ id: 'make', label: isOwn ? 'Add' : 'Create Key', submits: true }, CANCEL],
      link: isOwn ? { id: 'new', label: 'Create New Key…' } : { id: 'own', label: 'Use Existing Key…' },
      problem,
    });
    if (button === 'cancel') return undefined;
    problem = undefined;
    name = values.name?.trim() || name;
    if (button !== 'make') {
      isOwn = button === 'own';
      continue;
    }
    if (isOwn && !values.secret?.trim()) continue;
    try {
      return await logins.add({ kind: 'ssh', name, ...(isOwn && { secret: values.secret }) });
    } catch (error) {
      problem = `${clean((error as Error).message)}.`;
    }
  }
}
