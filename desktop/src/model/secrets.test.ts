import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ContainerSummary, FileEntry, Login, LoginAsker } from '@cauldron/api-client';
import { PROGRAMS, protectionOf, secretsOf, whoOf, type HomeFiles } from './secrets.ts';

const shop = { id: 'p1', name: 'shop' };
const blog = { id: 'p2', name: 'blog' };
const push: LoginAsker = { project: shop, container: 'shop-dev', command: 'git push', startedBy: null, agent: null };
const now = Date.now();
const login = (more: Partial<Login>): Login => ({ id: 'l1', kind: 'git', site: 'git.test', repository: null, name: 'ada', key: null, isSecret: true, value: null, created: now, createdBy: null, permissions: [], used: null, ...more });
const allowed = (project = shop, more = {}) => ({ project, at: null, mayWrite: false, gives: true, since: now, used: null, ...more });
const entry = (name: string, type: FileEntry['type'] = 'file'): FileEntry => ({ name, type, size: 120, mode: 0o600, user: 0, group: 0, modified: now });
const files = (entries: FileEntry[] = [], others: [string, FileEntry | null][] = []): HomeFiles => ({ entries, others: new Map(others) });
const rowsOf = (logins: Login[], home = files(), containers: ContainerSummary[] = []) => Object.fromEntries(secretsOf({ logins, lock: 'none' }, home, containers).map(({ id, rows }) => [id, rows]));

test('a login says where, as whom, who may use it and who did', () => {
  const { logins } = rowsOf([login({ createdBy: push, used: { time: now, asker: push, at: null }, permissions: [allowed(shop, { at: 'git.test/acme/shop', mayWrite: true, gives: false })] })]);
  const [row] = logins!;
  assert.equal(row!.name, 'git.test');
  assert.equal(row!.about, 'Git, as ada');
  assert.match(row!.origin!, /^Added today at \d\d:\d\d, by git push in shop-dev$/);
  assert.equal(row!.used!.by, 'by git push in shop');
  assert.equal(whoOf(row!), 'shop');
  assert.equal(row!.permissions[0]!.covers, 'Read and push acme/shop as ada');
  // The project has never seen it, so there is nothing to warn about.
  assert.equal(row!.permissions[0]!.after, undefined);
});

test('a container that somebody has started with -e is no project', () => {
  const [row] = secretsOf({ logins: [login({ kind: 'variable', site: null, name: 'STRIPE_KEY', permissions: [allowed({ id: 'c1', name: 'redis' }), allowed()] })], lock: 'none' }, files(), [{ Id: 'c1', Names: ['/redis'], Labels: {} } as unknown as ContainerSummary])[1]!.rows;
  assert.deepEqual(row!.permissions.map(({ project, isContainer }) => [project.name, isContainer]), [['redis', true], ['shop', false]]);
});

test('no line has a value, also not that of a setting', () => {
  const all = secretsOf({ logins: [login({ kind: 'variable', site: null, name: 'EDITOR', isSecret: false, value: 'vim-8812' })], lock: 'none' }, files(), []);
  assert.ok(!JSON.stringify(all).includes('vim-8812'));
  assert.equal(whoOf(all[1]!.rows[0]!), 'All environments');
});

test('the login of a program is a login and not a file', () => {
  const { logins, files: own } = rowsOf([login({ kind: 'file', site: null, name: '/root/.claude/.credentials.json', permissions: [allowed()] })], files([entry('.claude', 'directory')]));
  assert.deepEqual(logins!.map(({ name, canReplace }) => [name, canReplace]), [['Claude Code', false]]);
  // The folder says who can read something in it.
  assert.deepEqual(own!.map(({ name, permissions }) => [name, permissions[0]!.covers]), [['~/.claude', 'Read: ~/.claude/.credentials.json']]);
});

test('files are there without a project, below the home folder, and after somebody has deleted them', () => {
  const file = (id: string, name: string, more = {}) => login({ id, kind: 'file', site: null, name, ...more });
  const { files: own } = rowsOf(
    [file('f1', '/root/.aws/config', { permissions: [allowed(), allowed(blog)] }), file('f2', '/root/.gone')],
    files([entry('.npmrc'), entry('.aws', 'directory')], [['/root/.aws/config', entry('config')], ['/root/.gone', null]]),
  );
  assert.deepEqual(own!.map(({ name, about, isMissing, login }) => [name, about, isMissing, login]), [
    ['~/.aws', 'Folder', false, undefined],
    ['~/.aws/config', '120 B', false, 'f1'],
    ['~/.gone', 'Missing', true, 'f2'],
    ['~/.npmrc', '120 B', false, undefined],
  ]);
  assert.equal(whoOf(own![1]!), 'shop and blog');
  assert.equal(whoOf(own![3]!), 'None');
});

test('a container that somebody has started with a file has it as well', () => {
  const redis = { Id: 'c1', Names: ['/redis'], Labels: {}, Mounts: [{ Type: 'bind', Source: '/root/.npmrc', Destination: '/x' }] } as unknown as ContainerSummary;
  const { files: own } = rowsOf([], files([entry('.npmrc')]), [redis]);
  assert.equal(whoOf(own![0]!), 'redis');
});

test('only what is encrypted is called so', () => {
  assert.doesNotMatch(protectionOf(null).text, /encrypted/i);
  assert.match(protectionOf({ kind: 'password', salt: '', rounds: 1, credential: '' }).text, /^Encrypted.*password/);
});

test('the programs are those of the engine', () => {
  const source = readFileSync(new URL('../../../core/crates/logins/src/programs.rs', import.meta.url), 'utf8');
  const known = [...source.matchAll(/name: "([^"]+)",\s+file: "([^"]+)"/g)].map(([, name, file]) => [`/root/${file}`, name]);
  assert.deepEqual(Object.entries(PROGRAMS), known);
});
