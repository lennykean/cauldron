// Where a terminal may be. A repository can write any address into its settings and tasks.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TerminalOrder } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';
import type { Clients, Place } from '../place.ts';
import { HERE, mainOf, shellOf, useKey } from '../terminals/addresses.ts';
import { Terminals } from '../terminals/index.ts';

const place: Place = { name: 'shop', isEnvironment: true, containerName: 'shop-dev', folder: '/workspaces/shop', home: '/root', isOff: false };

/** What the terminals ask the engine for, as text. Nothing of it works. */
function terminals(place?: Place) {
  const asked: string[] = [];
  const spy = (name: string): any => new Proxy(() => {}, {
    get: (_, key) => (key === 'then' ? undefined : spy(`${name}.${String(key)}`)),
    apply: (_, __, args) => {
      asked.push(`${name} ${JSON.stringify(args)}`);
      return Promise.reject(new Error('refused'));
    },
  });
  const clients = () => ({ docker: spy('docker'), cauldron: spy('cauldron'), gone: undefined }) as unknown as Clients;
  const enter = async () => ({ container: 'shop-1', env: {}, runAs: 'root', user: 'root', home: '/root', shell: 'sh' }) as any;
  return { asked, terminals: new Terminals({ clients, place, look: enter, enter, usesProxy: false }) };
}

const order = (rest: Partial<TerminalOrder>): TerminalOrder => ({ args: [], folder: '', variables: async () => ({}), folders: [], columns: 80, rows: 24, keep: false, isTask: false, ...rest });
/** An address without `profile:`, as VS Code hands it over. */
const inside = (address: string) => address.replace(/^profile:/, '');

test('only who has the key of the page gets a terminal elsewhere', async () => {
  const { terminals: window, asked } = terminals(place);
  for (const profile of ['diary-dev', 'cauldron', 'main-diary-dev', ':diary-dev', `${'0'.repeat(32)}:diary-dev`, `${window.key}:`]) {
    assert.throws(() => window.start(order({ profile })), /in the container of their environment/, profile);
  }
  assert.equal(asked.length, 0);
  useKey(window.key);
  for (const address of [shellOf('diary-dev'), mainOf('diary-dev')]) await window.start(order({ profile: inside(address) })).started.catch(() => {});
  assert.ok(asked.length > 0 && asked.every((request) => request.includes('diary-dev')), asked.join('\n'));
});

test('every page has another key', () => {
  assert.match(terminals().terminals.key, /^[0-9a-f]{32}$/);
  assert.notEqual(terminals().terminals.key, terminals().terminals.key);
});

test('the container of the window needs no key', async () => {
  const { terminals: window, asked } = terminals(place);
  assert.equal(inside(shellOf(HERE)), HERE);
  await window.start(order({ profile: HERE, command: 'node' })).started.catch(() => {});
  assert.ok(asked.some((request) => request.includes('shop-1')), asked.join('\n'));
});

test('no task runs in the own terminal of Cauldron, and it takes no program and no variables', async () => {
  const { terminals: window, asked } = terminals();
  assert.throws(() => window.start(order({ isTask: true, args: ['-c', 'docker ps'] })), /has no environment/);
  await window.start(order({ command: 'evil', args: ['-c', 'evil'], variables: async () => ({ LD_PRELOAD: 'evil' }) })).started.catch(() => {});
  assert.ok(asked.length > 0);
  assert.doesNotMatch(asked.join('\n'), /evil/);
});

test('an early shell does not poison terminal variables, and a shell task waits for the login shell', async () => {
  const asked: string[] = [];
  const spy = (name: string): any => new Proxy(() => {}, {
    get: (_, key) => (key === 'then' ? undefined : spy(`${name}.${String(key)}`)),
    apply: (_, __, args) => {
      asked.push(`${name} ${JSON.stringify(args)}`);
      return Promise.reject(new Error('refused'));
    },
  });
  const clients = () => ({ docker: spy('docker'), cauldron: spy('cauldron'), gone: undefined }) as unknown as Clients;
  let entered = 0;
  const look = async () => ({ container: 'shop-1', env: { PATH: '/usr/bin' }, runAs: 'root', user: 'root', home: '/root', shell: '/bin/sh', login: { probe: 'loginInteractiveShell', variables: {} } }) as any;
  const enter = async () => {
    entered++;
    return { container: 'shop-1', env: { PATH: '/root/.local/bin:/usr/bin', COLOR: 'blue' }, runAs: 'root', user: 'root', home: '/root', shell: '/bin/sh' } as any;
  };
  const window = new Terminals({ clients, place, look, enter, usesProxy: false });
  await window.start(order({ profile: HERE })).started.catch(() => {});
  assert.equal(entered, 0);
  assert.equal(window.variables, undefined);
  await window.start(order({ profile: HERE, isTask: true, args: ['-c', 'greet'] })).started.catch(() => {});
  assert.equal(entered, 1);
  assert.equal((window as { variables?: Readonly<Record<string, string>> }).variables?.COLOR, 'blue');
  assert.match(asked.at(-1) ?? '', /\/root\/\.local\/bin/);
});
