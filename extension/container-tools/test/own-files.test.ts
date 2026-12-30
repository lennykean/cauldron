import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import type { ContainerSummary, Login } from '@cauldron/api-client';
import type { Readers } from '../src/readers.ts';

register(`data:text/javascript,${encodeURIComponent("export const resolve = (name, context, next) => (name === 'vscode' ? { url: 'data:text/javascript,', shortCircuit: true } : next(name, context));")}`);
const { manifest } = await import('../manifest.ts');
const { accessBar, lineAbout, markFor, mountOption, readersOf, wordsAbout } = await import('../src/readers.ts');
const { pathsIn } = await import('../src/file-links.ts');

const now = Date.now();
const permission = (name: string) => ({ project: { id: name, name }, at: null, mayWrite: false, gives: true, since: now, used: null });
const file = (name: string, projects: string[], isSecret = true) => ({ id: name, kind: 'file', name, isSecret, permissions: projects.map(permission) }) as unknown as Login;
const container = (name: string, source: string, Labels = {}) => ({ Id: name, Names: [`/${name}`], Labels, Mounts: [{ Type: 'bind', Source: source, Destination: '/there', RW: true }] }) as unknown as ContainerSummary;
const read = (path: string, logins: Login[], containers: ContainerSummary[] = []) => readersOf(path, { logins, lock: 'none' }, containers);

const entry: Readers = { name: '~/notes', isKnown: true, isForAll: false, projects: [], containers: [] };
const uri = 'cauldron-home:/root/notes';
const button = { label: 'File Access…', command: 'cauldron.whoCanSee', args: [uri] };

test('file access shows only a lock and Private for a known private entry', () => {
  assert.equal(lineAbout(entry), 'Private');
  assert.deepEqual(accessBar(entry, uri, true), { icon: 'lock', text: 'Private', buttons: [] });
  assert.equal(wordsAbout(entry), 'Private');
});

test('file access keeps the warning and action for locked or pending data', () => {
  const locked = { ...entry, isKnown: false };
  assert.deepEqual(accessBar(locked, uri, true), { icon: 'warning', text: 'Environment access unknown · Logins locked', buttons: [button] });
  assert.equal(wordsAbout(locked), 'Environment access unknown · Logins locked');
  assert.deepEqual(accessBar(entry, uri, false), { icon: 'warning', text: 'Access unknown', buttons: [button] });
  assert.equal(wordsAbout(entry, false), 'Access unknown');
});

test('file access names readers and retains usage and mount details', () => {
  const project = { name: 'shop', id: 'shop', login: 'notes', what: entry.name, since: now, used: now };
  const shared = { ...entry, projects: [project] };
  const mounted = { ...entry, containers: [{ name: 'web', at: '/notes' }] };
  assert.deepEqual(accessBar(shared, uri, true), { icon: 'eye', text: 'Read access · “shop” · last used today', buttons: [button] });
  assert.equal(wordsAbout(shared), 'Environment “shop” · last used today');
  assert.equal(lineAbout({ ...shared, containers: mounted.containers }), 'Read access · “shop” and “web”');
  assert.deepEqual(accessBar(mounted, uri, true), { icon: 'eye', text: 'Read access · “web”', buttons: [button] });
  assert.equal(wordsAbout({ ...mounted, isKnown: false }), 'Environment access unknown · Logins locked\nContainer “web” · mounted at /notes until removed');
  assert.equal(wordsAbout({ ...entry, isForAll: true }), 'All environments');
  assert.deepEqual(accessBar({ ...entry, isForAll: true }, uri, true), { icon: 'eye', text: 'All environments', buttons: [button] });
});

test('file access command matches the bar action', () => {
  assert.equal(manifest.contributes.commands.find(({ command }) => command === button.command)?.title, button.label);
});

test('a file belongs to whoever may read the folder around it', () => {
  const logins = [file('~/.aws/', ['shop']), file('~/.npmrc', ['blog'])];
  assert.equal(lineAbout(read('/root/.aws/config', logins)), 'Read access · “shop”');
  assert.equal(lineAbout(read('/root/.aws2/config', logins)), 'Private');
  assert.deepEqual(markFor(read('/root/.aws', logins)), { badge: '1', tooltip: 'Read by “shop”' });
  assert.equal(markFor(read('/root/.ssh', logins)), undefined);
  assert.equal(read('/root/.aws', [file('/root/.aws/', ['shop'])]).projects[0]?.what, '~/.aws');
  // Somebody asks about the folder, and has to hear of everything in it.
  assert.equal(wordsAbout(read('/root', logins)), 'Environment “shop” · ~/.aws\nEnvironment “blog” · ~/.npmrc');
});

test('a container that was started with a file has it as well', () => {
  const both = [container('web', '/root/.aws'), container('shop-api-1', '/root/.aws', { 'cauldron.project': 'shop' }), container('else', '/root/.kube')];
  assert.equal(lineAbout(read('/root/.aws/config', [file('~/.aws', ['shop'])], both)), 'Read access · “shop” and “web”');
  // The project may not read it any more, and what runs still has it.
  assert.equal(lineAbout(read('/root/.aws/config', [file('~/.aws', [])], both)), 'Read access · “web” and “shop-api-1”');
  // Cauldron's own terminal is the person.
  assert.equal(lineAbout(read('/root/.aws/config', [], [container('terminal', '/root', { 'cauldron.terminal': 'x' })])), 'Private');
});

test('it does not promise what it cannot know', () => {
  assert.match(lineAbout(readersOf('/root/.aws', { logins: [], lock: 'closed' }, [])), /locked/);
  assert.match(wordsAbout(readersOf('/root/.aws', { logins: [], lock: 'closed' }, [])), /unknown/);
  assert.match(lineAbout(read('/root/.gitconfig', [file('~/.gitconfig', [], false)])), /^All environments/);
});

test('the option for docker run', () => assert.equal(mountOption('~/.aws'), '-v ~/.aws:/root/.aws'));

test('names of files in the terminal', () => {
  const found = (line: string) => pathsIn(line).map(({ startIndex, length, place, path }) => [line.slice(startIndex, startIndex + length), JSON.stringify(place), path]);
  assert.deepEqual(found("saved ~/notes.sql, and '/root/.aws/config'."), [['~/notes.sql', '{"host":true}', '/root/notes.sql'], ['/root/.aws/config', '{"host":true}', '/root/.aws/config']]);
  assert.deepEqual(found('/volumes/shop/src/a.js:3: no'), [['/volumes/shop/src/a.js', '{"volume":"shop"}', '/src/a.js']]);
  assert.deepEqual(found('~ $ cat x~/y /rooted/a https://a.test/root/b'), []);
});
