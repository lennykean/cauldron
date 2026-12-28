import type { EnvironmentNeed, Login, LoginPermission, ProjectAccess } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byWhom, refusedOf, sectionsOf, wishesOf } from './access.ts';

const SHOP = { id: '1', name: 'shop' };
const ASKER = { project: SHOP, container: 'shop-dev', command: 'git push', startedBy: null, agent: null };
const access = (docker: 'always' | 'never' = 'always'): ProjectAccess => ({
  project: SHOP,
  lines: [
    { id: 'agents/change', section: 'agents', what: 'Change containers', covers: 'Start and stop them', state: 'asks', states: ['never', 'asks', 'always'], used: null },
    { id: 'containers/docker', section: 'programs', what: 'Use Docker', covers: 'docker', state: docker, states: ['never', 'asks', 'always'], used: null },
  ],
  running: [],
  leftovers: [],
  refused: [{ request: 'docker inspect blog-db', reason: 'it does not belong to shop', by: ASKER, time: 5, count: 2 }],
});
const permission = (change: Partial<LoginPermission> = {}): LoginPermission => ({ project: SHOP, at: null, mayWrite: false, gives: false, since: Date.now(), used: null, ...change });
const login = (change: Partial<Login>): Login => ({ id: 'a', kind: 'git', site: 'github.com', repository: null, name: 'ada', key: null, isSecret: true, value: null, created: 0, createdBy: null, permissions: [permission()], used: null, ...change });
const rowsIn = (logins: Login[], section: string) => sectionsOf(access(), { logins }).find(({ id }) => id === section)!.rows;

test('every permission of this project is a line, and those of others are not', () => {
  const git = login({ permissions: [permission({ at: 'github.com/acme/shop', mayWrite: true }), permission({ project: { id: '2', name: 'blog' } })] });
  const key = login({ id: 'k', kind: 'ssh', site: null, name: 'id_ed25519', permissions: [permission({ at: 'sign:git' }), permission({ at: 'github.com' })] });
  assert.deepEqual(rowsIn([git, key], 'logins').map(({ what, covers, login }) => [what, covers, login]), [
    ['github.com', 'Read and push acme/shop as ada', { id: 'a', at: 'github.com/acme/shop' }],
    ['SSH key id_ed25519', 'Sign in to github.com', { id: 'k', at: 'github.com' }],
    ['SSH key id_ed25519', 'Sign commits', { id: 'k', at: 'sign:git' }],
  ]);
  const unknown = login({ kind: 'ssh', permissions: [permission({ at: 'SHA256:abc' })] });
  assert.equal(rowsIn([unknown], 'logins')[0]!.covers, 'Sign in to the server with the key SHA256:abc');
});

test('says what a project could use, and why', () => {
  const need = (name: string, change: Partial<EnvironmentNeed> = {}): EnvironmentNeed => ({ kind: 'variable', name, why: '', isOptional: true, default: null, write: false, state: 'missing', ...change });
  const needs = [
    need('~/.npmrc', { kind: 'file', why: 'For private packages.', state: 'offered' }),
    need('TOKEN', { from: '.devcontainer/devcontainer.json' }),
    need('STRIPE_KEY', { isOptional: false, state: 'skipped' }),
    need('DSN', { state: 'allowed' }),
    need('LEVEL', { state: 'default' }),
    need('PORT', { state: 'given' }),
  ];
  assert.deepEqual(wishesOf(needs, new Set()).map(({ name, text }) => `${name} ${text}`), [
    '~/.npmrc Optional, For private packages',
    'TOKEN Optional, from .devcontainer/devcontainer.json',
    'STRIPE_KEY Missing, from .cauldron',
  ]);
  assert.deepEqual(wishesOf(needs, new Set(['DSN', 'TOKEN'])).filter(({ isGiven }) => isGiven).map(({ name, text }) => `${name} ${text}`), ['DSN Given. New terminals have it, other containers after a restart.']);
});

test('says what a project can keep', () => {
  const [row] = rowsIn([login({ id: 'v', kind: 'variable', site: null, name: 'STRIPE_KEY', permissions: [permission({ gives: true })] })], 'files');
  assert.deepEqual(row!.states, ['asks', 'always']);
  assert.equal(row!.after, 'Running programs of shop still have it, and others may have kept a copy: replace it to be safe.');
  const [git] = rowsIn([login({ repository: 'acme/shop', permissions: [permission({ gives: true })] })], 'logins');
  assert.equal(git!.covers, 'Read acme/shop as ada, can be copied by programs');
  assert.match(git!.after!, /^Programs of shop may have kept a copy: replace it at github\.com/);
  // Cauldron has signed in for it.
  assert.equal(rowsIn([login({})], 'logins')[0]!.after, undefined);
});

test('a line that somebody has taken back stays until the page closes', () => {
  const [row] = rowsIn([login({})], 'logins');
  const rows = sectionsOf(access(), { logins: [] }, [{ ...row!, state: 'asks' }]).find(({ id }) => id === 'logins')!.rows;
  assert.deepEqual(rows.map(({ id, state }) => [id, state]), [['a ', 'asks']]);
});

test('the line for the tools of agents does not promise more than it holds', () => {
  const covers = (docker: 'always' | 'never') => sectionsOf(access(docker), { logins: [] })[0]!.rows[0]!.covers;
  assert.match(covers('always'), /agents can do this without asking/);
  assert.equal(covers('never'), 'Start and stop them');
});

test('what was refused is one list', () => {
  const refusals = [{ time: 7, asker: ASKER, wants: { kind: 'text', text: '', isSecret: false } as never, isQuiet: false }];
  assert.deepEqual(refusedOf(access(), { refusals }).map(({ what, reason, by }) => [what, reason, byWhom(by)]), [
    ['git push', 'You said no', 'by git push'],
    ['docker inspect blog-db (2 times)', 'it does not belong to shop', 'by git push'],
  ]);
});
