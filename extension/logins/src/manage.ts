// Adding, replacing and removing what belongs to the person, from the page Logins and Secrets. What somebody types here
// goes from the window to the engine: neither the page nor an extension sees it. In the dialog that opens, nothing is
// about a project. What a project needs has its own question, in needs.ts.

import type { CauldronClient, Login, NewLogin } from '@cauldron/api-client';
import { computer } from '../../../desktop/src/model/computer.ts';
import type { LoginTask } from '../../../desktop/src/protocol.ts';
import type { Dialog, DialogAnswer, DialogButton, DialogContent } from './dialog.ts';
import { storeFiles } from './files.ts';
import { clean, code } from './marks.ts';
import { readVariables } from './needs.ts';
import { isForSomeRepositories } from './sign-in.ts';
import { siteOf } from './sites.ts';
import { addSshKey } from './ssh-key.ts';
import { pathOf } from './words.ts';

export interface ManageOptions {
  logins: Pick<CauldronClient['logins'], 'list' | 'add' | 'addVariables' | 'remove'>;
  files: Pick<CauldronClient['files'], 'write' | 'createFolder' | 'stat' | 'remove'>;
}

const HOST = { host: true } as const;
const CANCEL: DialogButton = { id: 'cancel', label: 'Cancel' };

/** Resolves when it is done, or when somebody does not want to any more. */
export async function manage(dialog: Dialog, task: Exclude<LoginTask, { task: 'unlock' | 'protect' }>, options: ManageOptions): Promise<void> {
  if (task.task === 'add') {
    if (task.kind === 'login') return addLogin(dialog, options);
    if (task.kind === 'variable') return addVariable(dialog, options);
    if (task.kind === 'file') return addFile(dialog, options);
    await addSshKey(dialog, { logins: options.logins, title: 'Add SSH key', text: [] });
    return;
  }
  // Somebody can have removed it in another window.
  const login = 'id' in task ? (await options.logins.list()).logins.find(({ id }) => id === task.id) : undefined;
  if ('id' in task && !login) return void (await dialog.ask({ title: 'Already removed', text: [], buttons: [{ id: 'close', label: 'Close' }] }));
  const path = login?.kind === 'file' ? login.name : 'path' in task ? task.path : undefined;
  if (task.task === 'remove') return remove(dialog, login, path, options);
  return path ? replaceFile(dialog, path, options) : replaceSecret(dialog, login!, options);
}

/**
 * Shows this until `work` is through, with its problem if there is one. `work` returns a text for a problem that the
 * person can solve, and undefined if everything is done.
 */
async function until(dialog: Dialog, content: () => DialogContent, work: (answer: DialogAnswer) => Promise<string | undefined>): Promise<void> {
  for (let problem: string | undefined; ; ) {
    const answer = await dialog.ask({ ...content(), problem });
    if (answer.button === 'cancel') return;
    try {
      problem = await work(answer);
      if (!problem) return;
    } catch (error) {
      problem = `${clean((error as Error).message).replace(/\.$/, '')}.`;
    }
  }
}

/** Whether somebody wants to have the new one in place of the old one. */
async function mayReplace(dialog: Dialog, title: string, warning: string): Promise<boolean> {
  const { button } = await dialog.ask({
    title,
    text: [warning],
    buttons: [{ id: 'replace', label: 'Replace' }, { id: 'cancel', label: 'Back' }],
  });
  return button === 'replace';
}

/** What is lost, and who gets the new one without another question. */
const replacing = (users: readonly string[]): string => `The old one is lost.${users.length ? ` ${listOf(users)} ${users.length === 1 ? 'gets' : 'get'} the new one.` : ''}`;
const usersOf = (login: Login | undefined): string[] => [...new Set((login?.permissions ?? []).map(({ project }) => project.name))];
const same = (login: Login, other: { kind: string; name: string; site?: string | null; repository?: string | null }) =>
  login.kind === other.kind && login.name === other.name && (login.site ?? '') === (other.site ?? '') && (login.repository ?? '') === (other.repository ?? '');

async function addLogin(dialog: Dialog, { logins }: ManageOptions): Promise<void> {
  /** Somebody has pasted a token that can be for one repository only. */
  let asksForRepository = false;
  const content = (): DialogContent => ({
    title: 'Add login',
    text: [],
    fields: [
      { name: 'kind', label: 'Type', choices: [{ value: 'git', label: 'Git' }, { value: 'registry', label: 'Registry' }] },
      { name: 'site', label: `Server, such as ${code('github.com')}` },
      { name: 'name', label: 'User name' },
      { name: 'secret', label: 'Token or password', isSecret: true },
      ...(asksForRepository ? [{ name: 'repository', label: `Repository, such as ${code('acme/shop')} (empty: several)` }] : []),
    ],
    buttons: [{ id: 'add', label: 'Add', submits: true }, CANCEL],
    note: 'Not checked with the server',
  });
  await until(dialog, content, async ({ values }) => {
    const kind = values.kind === 'registry' ? 'registry' : 'git';
    const [site, secret, repository] = [values.site!.trim(), values.secret!.trim(), values.repository?.trim() ?? ''];
    if (!site) return 'The server is missing.';
    if (!secret) return 'The token or password is missing.';
    // Some servers only look at the token, and people do not know which name they should take then.
    const name = values.name!.trim() || nameFor(kind, site);
    if (!name) return 'The user name is missing.';
    if (kind === 'git' && isForSomeRepositories(secret) && !asksForRepository) {
      asksForRepository = true;
      return 'Is this token for one repository only?';
    }
    const login: NewLogin = { kind, site, name, secret, ...(repository && { repository }) };
    const old = (await logins.list()).logins.find((one) => same(one, { ...login, site: hostOf(site) }));
    if (old && !(await mayReplace(dialog, `Replace the login for ${old.site} as ${code(old.name)}?`, replacing(usersOf(old))))) return 'Not replaced.';
    await logins.add(login);
  });
}

/** People paste a whole address. The engine reads it properly, and this only looks whether there is one already. */
const hostOf = (site: string): string => {
  const [, open = '', host = ''] = /^(?:https:\/\/|(http:\/\/))?(?:[^/@]*@)?([^/]*)/.exec(site.toLowerCase()) ?? [];
  return open + host;
};

function nameFor(kind: 'git' | 'registry', site: string): string | undefined {
  try {
    const known = hostOf(site);
    return siteOf(kind === 'git' ? { kind, site: known, repository: '', address: '', write: true, gives: false, account: null, realm: null } : { kind, site: known, repository: '', write: true }).anyAccount;
  } catch {
    return undefined;
  }
}

function replacingValue(users: readonly string[], isPublic: boolean): string {
  if (isPublic) return 'All environments can read the new value.';
  if (!users.length) return 'The saved value will be overwritten.';
  return `${listOf(users.map(code))} ${users.length === 1 ? 'retains' : 'retain'} access.`;
}

const [ASKS, ALL] = ['asks', 'all'];
const WHO = { name: 'who', label: 'Access', choices: [{ value: ASKS, label: 'Approval required' }, { value: ALL, label: 'All environments', about: 'All environments can read the value without approval.' }] };

async function addVariable(dialog: Dialog, { logins }: ManageOptions): Promise<void> {
  let pasted = Promise.withResolvers<string>();
  const content: DialogContent = {
    title: 'Add variable',
    text: [],
    fields: [{ name: 'name', label: 'Name' }, { name: 'value', label: 'Value', isSecret: true }, WHO],
    onPaste: (text): Record<string, string> | undefined => {
      const names = Object.entries(readVariables(text) ?? {});
      if (names.length > 1) pasted.resolve(text);
      return names.length === 1 ? { name: names[0]![0], value: names[0]![1] } : names.length ? { name: '' } : undefined;
    },
    buttons: [{ id: 'add', label: 'Add', submits: true }, CANCEL],
    note: `Paste ${code('.env')}`,
  };
  for (let problem: string | undefined; ; ) {
    const answer = await Promise.race([dialog.ask({ ...content, problem }), pasted.promise]);
    pasted = Promise.withResolvers();
    try {
      if (typeof answer === 'string') {
        if (await addAll(dialog, answer, logins)) return;
        problem = undefined;
        continue;
      }
      if (answer.button === 'cancel') return;
      const { values } = answer;
      const name = values.name!.trim();
      if (!name) problem = 'The name is missing.';
      else {
        const old = (await logins.list()).logins.find((one) => same(one, { kind: 'variable', name }));
        if (!old || (await mayReplace(dialog, `Replace ${code(name)}`, replacingValue(usersOf(old), values.who === ALL)))) return void (await logins.add({ kind: 'variable', name, secret: values.value!, isPublic: values.who === ALL }));
        problem = 'Not replaced.';
      }
    } catch (error) {
      problem = `${clean((error as Error).message).replace(/\.$/, '')}.`;
    }
  }
}

/** Somebody has pasted a whole `.env`. Their values are not shown again. Returns whether they are there now. */
async function addAll(dialog: Dialog, text: string, logins: ManageOptions['logins']): Promise<boolean> {
  const names = Object.keys(readVariables(text)!);
  const known = (await logins.list()).logins.filter(({ kind, name }) => kind === 'variable' && names.includes(name)).map(({ name }) => name);
  const { button } = await dialog.ask({
    title: `Add ${names.length} variables`,
    text: [
      listOf(names.map(code)),
      ...(known.length ? [`The saved ${known.length === 1 ? 'value' : 'values'} of ${listOf(known.map(code))} will be overwritten.`] : []),
    ],
    buttons: [{ id: 'add', label: `Add ${names.length} Variables` }, { id: 'cancel', label: 'Back' }],
    note: known.length ? 'Existing environment approvals still apply.' : 'Approval required',
  });
  if (button !== 'add') return false;
  await logins.addVariables(text);
  return true;
}

const HIDDEN = computer === 'Mac' ? '⌘⇧. shows hidden files' : undefined;

async function addFile(dialog: Dialog, { logins, files }: ManageOptions): Promise<void> {
  const content = (): DialogContent => ({
    title: 'Add file or folder',
    text: [],
    fields: [{ name: 'file', label: `From this ${computer}`, takesFiles: true }, { name: 'name', label: `Path in Cauldron, such as ${code('~/.npmrc')} (empty: same name)` }],
    buttons: [{ id: 'add', label: 'Add', submits: true }, CANCEL],
    note: HIDDEN,
  });
  await until(dialog, content, async ({ values, files: chosen }) => {
    const all = chosen?.file ?? [];
    if (!all.length) return 'Choose a file or folder.';
    const name = values.name!.trim().replace(/\/+$/, '') || `~/${all[0]!.webkitRelativePath.split('/')[0] || all[0]!.name}`;
    if (!/^~\/[^/]/.test(name)) return `The path has to begin with ${code('~/')}.`;
    if (await isThere(files, name)) {
      const old = (await logins.list()).logins.find((login) => login.kind === 'file' && pathOf(login.name) === name);
      if (!(await mayReplace(dialog, `Replace ${code(name)}?`, replacing(usersOf(old))))) return 'Not replaced.';
    }
    await storeFiles(files, name, all);
    // So that it says since when, and somebody can allow it.
    await logins.add({ kind: 'file', name });
  });
}

const isThere = (files: ManageOptions['files'], name: string): Promise<boolean> => files.stat(HOST, name.replace(/^~/, '/root')).then(() => true, (error: { status?: number }) => {
  if (error.status === 404) return false;
  throw error;
});

async function replaceFile(dialog: Dialog, path: string, { files }: ManageOptions): Promise<void> {
  const name = pathOf(path);
  const isFolder = (await files.stat(HOST, path).catch(() => undefined))?.type === 'directory';
  const content = (): DialogContent => ({
    title: `Replace ${code(name)}?`,
    text: [`${isFolder ? 'Files with the same names are lost.' : 'The old one is lost.'} Environments with access get the new ${isFolder ? 'ones' : 'one'}.`],
    fields: [{ name: 'file', label: `From this ${computer}`, takesFiles: true }],
    buttons: [{ id: 'replace', label: 'Replace', submits: true }, CANCEL],
    note: HIDDEN,
  });
  await until(dialog, content, async ({ files: chosen }) => {
    const all = chosen?.file ?? [];
    if (!all.length) return isFolder ? 'Choose a folder.' : 'Choose a file.';
    // A folder in the place of a file would need the file to go first, and the other way round.
    if (!!all[0]!.webkitRelativePath !== isFolder) return isFolder ? `${code(name)} is a folder. Choose a folder.` : `${code(name)} is a file. Choose a file.`;
    await storeFiles(files, name, all);
  });
}

/** Its projects keep their permissions, and nobody has to allow it again. */
async function replaceSecret(dialog: Dialog, login: Login, { logins }: ManageOptions): Promise<void> {
  const { kind, site, name, repository, isSecret } = login;
  const users = usersOf(login);
  const isVariable = kind === 'variable';
  const content = (): DialogContent => ({
    title: isVariable ? `Replace ${code(name)}` : `Replace the login for ${site}`,
    text: [
      ...(isVariable ? [] : [`${code(name)}${repository ? `, ${repository}` : ''}`]),
      isVariable ? replacingValue(users, !isSecret) : replacing(users),
    ],
    fields: [{ name: 'secret', label: isVariable ? 'New value' : 'New token or password', isSecret }],
    buttons: [{ id: 'replace', label: 'Replace', submits: true, ...(isVariable && { tip: 'Running programs keep the old value until they restart' }) }, CANCEL],
  });
  await until(dialog, content, async ({ values }) => {
    const secret = isVariable ? values.secret! : values.secret!.trim();
    if (!secret) return isVariable ? 'The value is missing.' : 'The token or password is missing.';
    if (isVariable) await logins.add({ kind, name, secret, isPublic: !isSecret });
    else await logins.add({ kind: kind as 'git' | 'registry', site: site!, name, secret, ...(repository && { repository }) });
  });
}

async function remove(dialog: Dialog, login: Login | undefined, path: string | undefined, { logins, files }: ManageOptions): Promise<void> {
  const users = usersOf(login);
  const content = (): DialogContent => ({
    title: path ? `Delete ${code(pathOf(path))}?` : `Remove ${whatIs(login!)}${login?.kind === 'variable' ? '' : '?'}`,
    text: login?.kind === 'variable' ? [removingValue(users, !login.isSecret)] : [
      ...(users.length ? [`Used by ${listOf(users)}.`] : []),
      `This cannot be undone.${elsewhere(login)}`,
    ],
    buttons: [{ id: 'remove', label: path ? 'Delete' : 'Remove' }, CANCEL],
  });
  await until(dialog, content, async () => {
    // First the file: without its line, a file that is still there would have no projects any more, but all of its contents.
    if (path && (await isThere(files, path))) await files.remove(HOST, path);
    if (login) await logins.remove(login.id);
    return undefined;
  });
}

const whatIs = ({ kind, site, name }: Login): string => (kind === 'ssh' ? `the SSH key ${code(name)}` : site ? `the login for ${site} as ${code(name)}` : code(name));

function removingValue(users: readonly string[], isPublic: boolean): string {
  const projects = isPublic ? 'all environments' : listOf(users.map(code));
  return projects ? `Removal is permanent. Running programs in ${projects} keep the current value.` : 'Removal is permanent.';
}

/** To Cauldron it is gone, and the server does not know that. */
function elsewhere(login: Login | undefined): string {
  if (login?.kind === 'ssh') return ' Delete the public key at the server too.';
  return login?.site ? ` The token still works until you delete it at ${login.site}.` : '';
}

const listOf = (names: readonly string[]): string => (names.length < 2 ? names.join() : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
