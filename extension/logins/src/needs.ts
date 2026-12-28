// What a project needs before it can start, as its file `.cauldron` says it: one window for all of it. People have
// opened the project already and can look at its files, so the window leaves them their work and waits. The page Access
// asks for one thing in the same window, also for what the project only could use.

import type { LoginGift, LoginNeed, LoginProject, LoginWant } from '@cauldron/api-client';
import type { Dialog, DialogAnswer, DialogField } from './dialog.ts';
import { code } from './marks.ts';
import { pathOf } from './words.ts';

export type NeedsWant = Extract<LoginWant, { kind: 'needs' }>;

export interface NeedsOptions {
  project: LoginProject;
  /** Puts files into Cauldron's own home folder: `~/.aws`. */
  store(name: string, files: readonly File[]): Promise<void>;
  /** Hands everything over. The question is answered with that. */
  give(gifts: LoginGift[]): Promise<void>;
}

const [NEW, YES, WITHOUT] = ['new', 'yes', ''] as const;

/** Resolves with whether the project may start now. */
export async function bringAlong(dialog: Dialog, { needs }: NeedsWant, { project, store, give }: NeedsOptions): Promise<boolean> {
  const necessary = needs.filter(({ need }) => !need.isOptional);
  // It can be called `pictures`, and in a sentence that would read like any other word.
  const its = `“${project.name}”`;
  // Then somebody has asked for this window, and nothing waits.
  const isWish = necessary.length === 0;
  const kinds = new Set(needs.map(({ need }) => need.kind));
  const them = kinds.size > 1 ? 'all of this' : kinds.has('file') ? 'these files' : needs.length > 1 ? 'these values' : 'this value';
  const wanted = (isWish ? needs : necessary).map(({ need }) => need.name);
  const content = {
    title: `${its} ${isWish ? 'could use' : 'needs'} ${listOf(wanted)}`,
    text: [`Programs in ${its} can read and copy ${them}.`],
    fields: needs.map((needed) => fieldFor(needed, isWish)),
    onPaste: (text: string) => readVariables(text),
    buttons: [{ id: 'give', label: `Give to ${project.name}`, submits: true }, ...(isWish ? [] : [{ id: 'skip', label: 'Start Without' }]), { id: 'cancel', label: 'Not Now' }],
  };
  for (let problem: string | undefined; ; ) {
    const { button, values, files = {} } = await dialog.ask({ ...content, problem });
    if (button === 'cancel') return false;
    const gifts = needs.map((needed) => giftFor(needed, values, files));
    const missing = needs.filter(({ need }, index) => (isWish || !need.isOptional) && !gifts[index]);
    if (button === 'give' && missing.length) {
      problem = `${listOf(missing.map(({ need }) => need.name))} ${missing.length === 1 ? 'is' : 'are'} missing.`;
      continue;
    }
    try {
      for (const { need } of needs) if (files[need.name]?.length) await store(need.name, files[need.name]!);
      await give(gifts.filter((gift) => !!gift));
      return true;
    } catch (error) {
      problem = (error as Error).message;
    }
  }
}

function fieldFor({ need, offers }: LoginNeed, isWish: boolean): DialogField {
  const canWait = need.isOptional && !isWish;
  const label = `${code(pathOf(need.name))}${canWait ? ' (optional)' : ''}`;
  const field = { name: need.name, label, quote: need.why || undefined };
  const without = canWait ? [{ value: WITHOUT, label: 'Skip' }] : [];
  if (need.kind === 'file') {
    if (need.state !== 'offered') return { ...field, takesFiles: true };
    return { ...field, choices: [...without, { value: YES, label: `Yours, ${need.write ? 'can be changed' : 'read only'}${need.contents ? `: ${need.contents}` : ''}` }] };
  }
  if (!offers.length) return { ...field, isSecret: true };
  const yours = offers.map(({ id, permissions }) => {
    const others = permissions.map(({ project }) => project.name);
    return { value: id, label: others.length ? `Yours, as in ${listOf(others)}` : 'Yours' };
  });
  return { ...field, isSecret: true, choices: [...without, ...yours, { value: NEW, label: 'Another value…' }], typed: NEW };
}

/** Undefined if somebody has left it out. */
function giftFor({ need, offers }: LoginNeed, values: DialogAnswer['values'], files: NonNullable<DialogAnswer['files']>): LoginGift | undefined {
  const { kind, name } = need;
  const value = values[name];
  if (kind === 'file') return value === YES || files[name]?.length ? { kind, name } : undefined;
  if (!value) return undefined;
  return offers.some(({ id }) => id === value) ? { kind, name, login: value } : { kind, name, value };
}

/** Somebody has pasted a whole `.env`. Undefined if it is only a value. */
export function readVariables(text: string): Record<string, string> | undefined {
  const lines = text.split(/\r?\n/).map((line) => /^\s*(?:export\s+)?([A-Za-z_]\w*)=(.*)$/.exec(line)).filter((line) => !!line);
  if (!lines.length) return undefined;
  return Object.fromEntries(lines.map(([, name, value]) => [name, value!.trim().replace(/^(["'])(.*)\1$/, '$2')]));
}

/** "A", "A and B", "A, B and C" */
function listOf(names: readonly string[]): string {
  const all = names.map(pathOf);
  return all.length < 2 ? all.join() : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`;
}
