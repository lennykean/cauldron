// What the panel for agents says about a terminal, and how a program gets out of its package.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ProgramStatus, Terminal } from '@cauldron/api-client';
import { Agents, isFrom, shouldSnapshotOnEnter, workOf } from '../agents/index.ts';
import { AGENTS, integrated } from '../agents/kinds.ts';
import { AGENT, AGENT_NAME, PROMPT_HOOK, SESSION } from '../agents/labels.ts';
import { readTar } from '../agents/tar.ts';
import type { Clients, Place } from '../place.ts';

const status = (state: ProgramStatus['state'], more: Partial<ProgramStatus> = {}): ProgramStatus[] => [
  { id: '', state, kind: null, progress: null, app: 'claude-code', title: 'Say when a code has ended', message: null, since: 5000, began: null, ...more },
];
const running = { state: 'running', exitCode: null, title: 'Claude Code' } as const;
const look = (terminal: Parameters<typeof workOf>[0]) => workOf(terminal, 'Claude Code', '/workspaces/shop');

test('every agent that the editor can start has a name in login questions', () => {
  const source = readFileSync(new URL('../../../core/crates/logins/src/asker.rs', import.meta.url), 'utf8');
  const table = /^const AGENTS:[^=]+=\s*\[([\s\S]*?)\];/m.exec(source)?.[1];
  assert.ok(table, 'asker.rs has no AGENTS table');
  const pairs = [...table.matchAll(/^\s*\(\s*"([^"]+)",\s*"([^"]+)"\s*\)/gm)];
  for (const { command, name } of AGENTS) assert.equal(pairs.find(([, program]) => program === command)?.[2], name, command);
});

test('a session says what the program does, from its first prompt to its end', () => {
  const title = 'Say when a code has ended';
  assert.deepEqual(look({ ...running, status: [] }), { state: 'new', title: '', text: '' });
  assert.deepEqual(look({ ...running, status: status('idle') }), { state: 'new', title, text: '' });
  assert.deepEqual(look({ ...running, status: status('working', { began: 2000, message: 'Reading db/old.sql' }) }), { state: 'working', title, text: 'Reading db/old.sql', since: 2000 });
  assert.deepEqual(look({ ...running, status: status('blocked', { began: 2000, message: 'approve Bash: rm db/old.sql' }) }), { state: 'asks', title, text: 'Run rm db/old.sql', since: 5000 });
  assert.deepEqual(look({ ...running, status: status('idle', { began: 2000 }) }), { state: 'done', title, text: '', since: 5000, took: 3000 });
  assert.equal(look({ state: 'ended', exitCode: 1, status: status('working'), title: '' }).text, 'Exit code 1');
});

test('terminal states use the exit code or a single pending label', () => {
  for (const code of [0, 7]) assert.equal(look({ ...running, state: 'ended', exitCode: code, status: [] }).text, 'Exit code ' + code);
  assert.equal(look({ ...running, state: 'ended', status: [] }).text, 'Exited');
  assert.equal(look({ ...running, status: status('blocked', { kind: 'question' }) }).text, 'Question');
});

test('a live agent error permits another turn and only a terminal exit ends the session', async () => {
  const errors = status('error', { message: 'Limit reached' });
  const record = { ...running, id: '1', container: 'dev', labels: { [AGENT]: 'claude', [SESSION]: 'one', [PROMPT_HOOK]: '1' }, status: errors };
  const feed = new TransformStream();
  const writer = feed.writable.getWriter();
  const states: string[] = [];
  const agents = new Agents({
    clients: () => ({ cauldron: { terminals: { follow: () => feed.readable } } }) as unknown as Clients,
    place: { name: 'dev', isEnvironment: false, container: 'dev', containerName: 'dev' } as Place,
    open() {}, enter: async () => assert.fail(), onState: async (_, state) => states.push(state),
  });
  const publish = async (change: Partial<Terminal> = {}) => {
    const changed = once(agents, 'change');
    await writer.write([{ ...record, ...change }]);
    await changed;
    return agents.sessions[0]!;
  };
  const failed = await publish();
  assert.equal(failed.state, 'error');
  assert.equal(failed.text, 'Limit reached');
  assert.equal(failed.needsEndConfirmation, true);
  assert.equal(shouldSnapshotOnEnter({ labels: {} }, failed, new TextEncoder().encode('\r')), true);
  assert.equal((await publish({ status: status('working') })).id, failed.id);
  const ended = await publish({ state: 'ended', exitCode: 1 });
  assert.equal(ended.text, 'Exit code 1');
  assert.equal(ended.needsEndConfirmation, undefined);
  assert.deepEqual(states, ['error', 'working', 'ended']);
});

test('a question says what somebody has to decide', () => {
  const asks = (more: Partial<ProgramStatus>) => look({ ...running, status: status('blocked', more) }).text;
  assert.equal(asks({ kind: 'permission', message: 'approve Update: /workspaces/shop/web/src/api.ts' }), 'Change web/src/api.ts');
  assert.equal(asks({ kind: 'permission', message: 'approve Write: /etc/hosts' }), 'Change /etc/hosts');
  assert.equal(asks({ kind: 'permission', message: 'approve WebFetch: example.com' }), 'Use WebFetch');
  assert.equal(asks({ kind: 'question', message: 'Which one?' }), 'Question');
  assert.equal(asks({ kind: 'auth' }), 'Sign in');
});

test('a question of Cauldron belongs to the session that waits for it', () => {
  const session = (id: string, state: ProgramStatus['state']) => ({ ...running, id, container: 'c', labels: { 'cauldron.session': id }, status: status(state) }) as unknown as Terminal;
  const from = (asked: string | undefined, all: Terminal[], container = 'shop-dev') => all
    .filter((terminal) => isFrom({ asker: { project: null, container, command: 'docker', startedBy: null, agent: 'Claude Code', session: asked }, since: 0 }, { agent: 'Claude Code', container: 'shop-dev', terminal, others: all.filter((one) => one !== terminal) }))
    .map(({ id }) => id);
  const [a, b, busy, other] = [session('a', 'idle'), session('b', 'idle'), session('busy', 'working'), session('other', 'working')];
  assert.deepEqual(from('a', [a, busy]), ['a'], 'its tools say who they are');
  assert.deepEqual(from(undefined, [a]), ['a']);
  assert.deepEqual(from(undefined, [a, busy]), ['busy'], 'the socket does not say it, but only one works');
  assert.deepEqual(from(undefined, [busy, other]), [], 'better none than the wrong one');
  assert.deepEqual(from(undefined, [a, b]), []);
  assert.deepEqual(from(undefined, [a], 'blog-dev'), []);
});

test('its own name is no title', () => {
  assert.equal(look({ ...running, status: status('working', { title: null }) }).title, '');
  assert.equal(look({ ...running, title: 'A greeting', status: status('working', { title: null }) }).title, 'A greeting');
});

test('Enter fallback snapshots only non-hook sessions in this project when not answering a question', () => {
  const enter = new TextEncoder().encode('\r');
  const shiftEnter = new TextEncoder().encode('\x1b[13;2u');
  const hooked = { labels: { [PROMPT_HOOK]: '1' } };
  const plain = { labels: {} };
  const active = { isHere: true, session: 's1', state: 'new' as const };
  assert.equal(shouldSnapshotOnEnter(plain, active, enter), true);
  assert.equal(shouldSnapshotOnEnter(plain, { ...active, state: 'done' }, enter), true);
  assert.equal(shouldSnapshotOnEnter(hooked, active, enter), false, 'hook-reporting sessions skip Enter interception');
  assert.equal(shouldSnapshotOnEnter(plain, active, shiftEnter), false, 'Shift+Enter is not a submit');
  assert.equal(shouldSnapshotOnEnter(plain, { ...active, state: 'asks' }, enter), false, 'answering a permission prompt must not reset the snapshot');
  assert.equal(shouldSnapshotOnEnter(plain, { ...active, state: 'ended' }, enter), false);
  assert.equal(shouldSnapshotOnEnter(plain, { ...active, isHere: false }, enter), false);
});

test('Enter skips the bare shell by ID even when a custom harness is named Terminal', () => {
  const enter = new TextEncoder().encode('\r');
  const session = { isHere: true, session: 's1', state: 'new' as const };
  for (const id of ['terminal', 'custom', 'saved:fruit']) {
    const labels = { [AGENT]: id, [AGENT_NAME]: 'Terminal' };
    assert.equal(shouldSnapshotOnEnter({ labels }, session, enter), id !== 'terminal', id);
  }
});

test('only harnesses participate in change tracking and review', async () => {
  const records = ['terminal', 'custom'].map((id) => ({
    ...running, id, container: 'dev', status: [], labels: { [AGENT]: id, [SESSION]: id },
  }));
  const terminals = { follow: () => new ReadableStream({ start(controller) { controller.enqueue(records); } }) };
  const containers = { inspect: async () => ({ Name: '/dev', Config: {} }) };
  const states: string[] = [];
  const reviews: string[] = [];
  const agents = new Agents({
    clients: () => ({ cauldron: { terminals }, docker: { containers } }) as unknown as Clients,
    place: { name: 'dev', isEnvironment: false, container: 'dev', containerName: 'dev' } as Place, open() {}, enter: async () => assert.fail(),
    onState: async (session) => states.push(session),
    onReview: async (session) => reviews.push(session),
  });
  await once(agents, 'change');
  assert.equal(agents.sessions.length, 2);
  for (const { id } of agents.sessions) await agents.review(id);
  assert.deepEqual(states, ['custom']);
  assert.deepEqual(reviews, ['custom']);
});

test('session destinations retain standalone IDs, project names and the local project boundary', async () => {
  const buildbox = 'b'.repeat(64), unknown = 'f'.repeat(64);
  const records = [buildbox, 'blog-dev', 'namesake', unknown, 'shop-dev'].map((container) => ({
    ...running, container, id: container, status: [], labels: { [AGENT]: 'custom', [AGENT_NAME]: container, [SESSION]: container },
  }));
  const terminals = { follow: () => new ReadableStream({ start(controller) { controller.enqueue(records); } }) };
  const containers = { async inspect(id: string) {
    if (id === unknown) throw new Error('Unavailable');
    if (id === 'blog-dev') return { Name: '/blog-dev', Config: { Labels: { 'cauldron.environment': 'blog' } } };
    return { Name: id === 'namesake' ? '/shop' : '/buildbox', Config: {} };
  } };
  const opened: unknown[] = [], apart: unknown[] = [], states: string[] = [], reviews: string[] = [];
  const agents = new Agents({
    clients: () => ({ cauldron: { terminals }, docker: { containers } }) as unknown as Clients,
    place: { name: 'shop', isEnvironment: true, container: 'shop-dev', containerName: 'shop-dev' } as Place,
    open: (wanted, options) => (options?.apart ? apart : opened).push(wanted), enter: async () => assert.fail(),
    onState: async session => states.push(session),
    onReview: async session => reviews.push(session),
  });
  await once(agents, 'change');
  assert.deepEqual(agents.sessions.map(row => row.project), ['buildbox', 'blog', 'shop', unknown.slice(0, 12), 'shop']);
  for (const { id } of agents.sessions) agents.open(id);
  agents.open(-1);
  assert.deepEqual(opened, [
    { container: buildbox }, { environment: 'blog' }, { container: 'namesake' }, { container: unknown }, { environment: 'shop' },
  ]);
  assert.deepEqual(agents.sessions.map(row => row.isHere), [false, false, false, false, true]);
  assert.deepEqual(states, ['shop-dev']);
  await agents.review(agents.sessions[2]!.id);
  assert.deepEqual(opened.at(-1), { container: 'namesake' });
  assert.deepEqual(reviews, []);
  agents.open(agents.sessions[0]!.id, { apart: true });
  agents.open(agents.sessions[1]!.id, { apart: true });
  assert.deepEqual(apart, [{ container: buildbox }, { environment: 'blog' }]);
});

test('only the stock Claude command integrates with a previous managed Claude installation', () => {
  const root = '/opt/cauldron-agents/claude';
  const path = root + '/2.1.0-rc_1+build/claude';
  assert.equal(integrated('claude', 'claude', path, '/home/user'), true);
  for (const version of ['', 'latest', '1/extra', '1 beta', '..']) {
    assert.equal(integrated('claude', 'claude', `${root}/${version}/claude`, '/home/user'), false, version);
  }
  for (const other of [path + '.part', '/tmp' + path, path.replace('/claude/', '/other/')]) {
    assert.equal(integrated('claude', 'claude', other, '/home/user'), false, other);
  }
  assert.equal(integrated('saved:claude', 'claude', path, '/home/user'), false);
  assert.equal(integrated('claude', path, path, '/home/user'), false);
  assert.equal(integrated('codex', 'codex', path, '/home/user'), false);
});

test('reads the files of an archive, however it is cut', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-tar-'));
  try {
    const long = `${'a-long-name/'.repeat(12)}file`;
    const files: Record<string, string> = { LICENSE: 'MIT', claude: 'x'.repeat(100_000), empty: '', [long]: 'deep' };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(folder, 'package', path, '..'), { recursive: true });
      writeFileSync(join(folder, 'package', path), text);
    }
    const archive = new Uint8Array(execFileSync('tar', ['-cf', '-', 'package'], { cwd: folder, maxBuffer: 1e7, env: { ...process.env, COPYFILE_DISABLE: '1' } }));
    for (const size of [7, 512, 1000, archive.length]) {
      const read: Record<string, string> = {};
      let isSecond = false;
      for await (const { path, content } of readTar(cut(archive, size))) {
        // Nobody has to read all of them.
        if (path === 'package/LICENSE' && (isSecond = !isSecond)) read.LICENSE = 'MIT';
        else read[path.replace('package/', '')] = await new Response(content as ReadableStream<Uint8Array<ArrayBuffer>>).text();
      }
      assert.deepEqual(Object.keys(read).sort(), Object.keys(files).sort());
      for (const [path, text] of Object.entries(files)) assert.ok(read[path] === text, `${path} in pieces of ${size}`);
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});

function cut(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream({
    pull(controller) {
      if (position >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(position, (position += size)));
    },
  });
}
