// No package, model, status protocol or editor is required for a dedicated terminal.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { getEventListeners, once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApiError, type ExecOptions, type NewTerminal, type Terminal } from '@cauldron/api-client';
import type { AgentPreferences } from '../../../editor/web/agent-preferences-model.ts';
import { Agents, type AgentsOptions } from '../agents/index.ts';
import { AGENT, AGENT_NAME, SESSION } from '../agents/labels.ts';
import { STARTERS, type Clients, type Place } from '../place.ts';

const place = { name: 'orchard', isEnvironment: true, folder: '/workspaces/orchard', container: 'dev' } as Place;
const enter = async () => ({ container: 'dev', shell: '/bin/ash', env: { VISITOR: 'present', PATH: '/usr/bin' }, user: 'worker', runAs: '123', home: '/home/worker' });

function panel(list?: (place: { container: string }, path: string) => Promise<{ name: string }[]>) {
  const executions: (ExecOptions & { container: string })[] = [];
  const replies: { code: number | null; text?: string }[] = [];
  const logins: string[] = [];
  /** They take no replies. */
  const connects: ExecOptions[] = [];
  let connected = 0;
  let refusal = '';
  const exec = {
    async create(container: string, options: ExecOptions) {
      if (options.Cmd[2]?.includes('/mcp-$1')) return { Id: 'connect' + connects.push(options) };
      return { Id: String(executions.push({ container, ...options })) };
    },
    async start(id: string) {
      if (id.startsWith('connect')) return { output: new ReadableStream({ start(controller) {
        controller.enqueue({ stream: 'stderr', data: new TextEncoder().encode(refusal) });
        controller.close();
      } }) };
      const cmd = executions[Number(id) - 1]!.Cmd;
      const text = replies[0]?.text ?? cmd[4] ?? '';
      return { output: new ReadableStream({ start(controller) {
        controller.enqueue({ stream: 'stdout', data: new TextEncoder().encode(text) });
        controller.close();
      } }) };
    },
    async inspect(id: string) {
      if (id.startsWith('connect')) return { Running: false, ExitCode: connected };
      const { code } = replies.shift() ?? { code: 0 };
      return { Running: code === null, ExitCode: code };
    },
  };

  let version = new AbortController();
  let interrupt = false;
  let attempts = 0;
  let refuse = 0;
  let loseCreated = false;
  const saves: string[] = [];
  const removals: string[] = [];
  const records: Terminal[] = [];
  const requests: NewTerminal[] = [];
  const followers: ReadableStreamDefaultController<Terminal[]>[] = [];
  const created = Promise.withResolvers<void>();
  let hold = false;
  const notify = () => followers.forEach((next) => next.enqueue([...records]));
  const terminals = {
    follow: () => new ReadableStream<Terminal[]>({ start(next) { attempts++; followers.push(next); next.enqueue([...records]); } }),
    async label(id: string, labels: Record<string, string>) {
      saves.push(id);
      if (id === '1' && refuse-- > 0) throw new Error('unavailable');
      const record = records.find((one) => one.id === id)!;
      record.labels = { ...record.labels, ...labels };
      notify();
    },
    async remove(id: string) {
      removals.push(id);
      records.splice(records.findIndex((one) => one.id === id), 1);
      notify();
    },
    async create(request: NewTerminal) {
      const id = String(requests.push(request));
      records.push({ id, created: requests.length, labels: { ...request.labels, extra: 'preserved' }, status: [], container: request.container, title: '', state: 'created' } as unknown as Terminal);
      if (interrupt) {
        if (loseCreated) records.pop();
        interrupt = false;
        // Let the receipt reach the caller, then drop the feed before the first observation.
        setImmediate(disconnect);
      } else if (!hold) notify();
      created.resolve();
      return id;
    },
  };
  const inspect = async () => ({ Name: '/orchard-dev', Config: { Labels: { 'cauldron.environment': 'orchard' } } });
  const clients = () => ({
    gone: version.signal,
    cauldron: {
      files: { list: list ?? (async () => { throw new ApiError(404, 'Not found.'); }) },
      terminals,
      logins: { prepareProgram: async (id: string) => { logins.push(id); } },
    },
    docker: { exec, containers: { inspect } },
  }) as unknown as Clients;
  const open = (options: Partial<AgentsOptions> = {}) => new Agents({ clients, place, enter, open: () => {}, ...options });
  const disconnect = () => followers.splice(0).forEach((next) => next.close());
  return {
    open, clients, requests, executions, connects, replies, logins, records, notify, saves, removals, disconnect,
    refuse(n: number) { refuse = n; },
    failToConnect(code: number, reason: string) { connected = code; refusal = reason; },
    hold() { hold = true; return created.promise; },
    get connections() { return attempts; },
    interrupt(lost = false) { interrupt = true; loseCreated = lost; },
    replace() { version.abort(); version = new AbortController(); disconnect(); },
  };
}

test('a shell and two commands have independent records, even without preference storage', { timeout: 3000 }, async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('storage unavailable'); } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const { open, requests, records } = panel();
  const agents = open();
  assert.equal(agents.kinds[0]?.name, 'Terminal');
  assert(agents.kinds.some(({ name }) => name === 'Another Command…'));
  const start = (id: string, text?: string) => agents.start(id, undefined, () => {}, text);
  assert.equal(agents.commandError(''), 'Command required.');
  for (const text of ['', '  ', '""', 'bad "quote']) {
    assert.ok(agents.commandError(text));
    await assert.rejects(start('custom', text));
  }
  assert.equal(requests.length, 0);
  await start('terminal');
  assert.equal(agents.sessions[0]?.needsEndConfirmation, true);
  const [a, b] = await Promise.all([start('custom', './fruit "green pear"'), start('custom', "./fruit '' red")]);
  assert.notEqual(a, b);
  assert.deepEqual(requests.map(({ exec }) => exec.Cmd), [['/bin/ash'], ['./fruit', 'green pear'], ['./fruit', '', 'red']]);
  for (const { exec, container } of requests) {
    assert.equal(container, 'dev');
    assert.equal(exec.WorkingDir, place.folder);
    assert.equal(exec.User, '123');
    assert.ok(exec.Env?.includes('VISITOR=present'));
  }
  assert.deepEqual(records.map(({ labels }) => [labels[AGENT], labels[AGENT_NAME]]), [['terminal', 'Terminal'], ['custom', 'fruit'], ['custom', 'fruit']]);
  assert.equal(new Set(records.map(({ labels }) => labels[SESSION])).size, 3);
  assert.deepEqual(agents.sessions.map(({ label }) => label), ['Terminal', 'fruit 1', 'fruit 2']);
  assert(agents.sessions.every((item) => item.needsEndConfirmation));

  // A later page may have different integrations. A regular record without agent labels stays out.
  records[2]!.labels[AGENT] = 'unknown-later';
  records.push({ ...records[0]!, id: 'plain', labels: {} });
  // A tool typed into a project shell must not take the shell into the Agent panel.
  records.push({ ...records[0]!, id: 'project', labels: { 'cauldron.shell': '42' }, status: [{ id: '', app: 'claude-code', state: 'working' } as Terminal['status'][number]] });
  const next = open();
  await new Promise<void>((resolve) => next.addEventListener('change', () => resolve(), { once: true }));
  assert.deepEqual(next.sessions.map(({ session }) => session), agents.sessions.map(({ session }) => session));
  assert.equal(requests.length, 3);
});

test('the same two terminal names survive reversed discovery, close and reload', { timeout: 3000 }, async () => {
  const fixture = panel();
  const first = fixture.open();
  for (const arg of ['a', 'b']) await first.start('custom', undefined, () => {}, './fruit ' + arg);
  const [oldest, newest] = first.sessions;
  assert.deepEqual(first.sessions.map((item) => item.label), ['fruit 1', 'fruit 2']);
  const labels = new Map(first.sessions.map((item) => [item.session, item.label]));
  const independentlyReversed = panel();
  independentlyReversed.records.push(...fixture.records.map((one) => ({ ...one, labels: {
    [AGENT]: one.labels[AGENT]!, [AGENT_NAME]: one.labels[AGENT_NAME]!, [SESSION]: one.labels[SESSION]!,
  } })).reverse());
  const reversed = independentlyReversed.open();
  await once(reversed, 'change');
  assert.deepEqual(reversed.sessions.map((item) => item.label), ['fruit 2', 'fruit 1']);
  fixture.records.reverse();
  const other = fixture.open();
  await once(other, 'change');
  for (const session of other.sessions) assert.equal(session.label, labels.get(session.session));
  assert.deepEqual(fixture.records.map((item) => item.labels.extra), ['preserved', 'preserved']);
  assert.deepEqual(fixture.records.map((item) => item.labels[AGENT_NAME]), ['fruit', 'fruit']);
  assert.deepEqual(fixture.saves.sort(), ['1', '2']);
  const removed = once(first, 'change');
  await first.end(oldest!.id);
  await removed;
  const later = fixture.open();
  await once(later, 'change');
  assert.deepEqual(later.sessions.map((item) => [item.session, item.label]), [[newest!.session, 'fruit 2']]);
  assert.equal(first.sessions[0]!.label, 'fruit 2');
  assert.equal(fixture.requests.length, 2);
});

test('loss of the terminal feed after create still returns the one created session', { timeout: 2400 }, async () => {
  const fixture = panel();
  const agents = fixture.open();
  await once(agents, 'change');
  fixture.interrupt();
  const id = await agents.start('custom', undefined, () => {}, './bud');
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.connections, 2);
  assert.equal(agents.sessions[0]?.id, id);
  assert.equal(agents.sessions[0]?.session, fixture.records[0]!.labels[SESSION]);
});

test('a new session belongs to the current project even when container inspection is unavailable', async () => {
  const fixture = panel();
  const clients = fixture.clients();
  clients.docker.containers.inspect = async () => { throw new Error('Unavailable'); };
  const states: string[] = [];
  const agents = fixture.open({
    clients: () => clients,
    // The window opened before the project had a container. Only enter knows the ID.
    place: { ...place, container: undefined, containerName: 'orchard-dev' },
    onState: async (session) => states.push(session),
  });
  const id = await agents.start('custom', undefined, () => {}, './bud');
  const session = agents.sessions.find(one => one.id === id)!;
  assert.equal(session.project, place.name);
  assert.equal(session.isHere, true);
  assert.deepEqual(states, [session.session]);
  assert.equal(fixture.requests.length, 1);
  const changed = once(agents, 'change');
  fixture.records.push({ ...fixture.records[0]!, id: 'other', container: 'elsewhere', labels: { [AGENT]: 'terminal' } });
  fixture.notify();
  await changed;
  assert.equal(agents.sessions[1]?.isHere, false);
  assert.deepEqual(states, [session.session]);
});

test('an interrupted launch absent from the next engine list terminates without replay', { timeout: 2400 }, async () => {
  const fixture = panel();
  const agents = fixture.open();
  await once(agents, 'change');
  fixture.interrupt(true);
  await assert.rejects(agents.start('custom', undefined, () => {}, './bud'));
  assert.equal(fixture.requests.length, 1);
});

test('a feed gap never substitutes a finished screen for a running session', { timeout: 3000 }, async () => {
  const fixture = panel();
  const agents = fixture.open();
  const finished = await agents.start('custom', undefined, () => {}, './brief');
  const live = await agents.start('terminal', undefined, () => {});
  // An attached screen is retained locally when the engine expires the record.
  assert(agents.attach(finished));
  const announced = once(agents, 'change');
  Object.assign(fixture.records[0]!, { state: 'ended', exitCode: 0 });
  fixture.notify();
  await announced;
  const expired = once(agents, 'change');
  const ended = fixture.records.shift()!;
  fixture.notify();
  await expired;
  assert.equal(agents.sessions.find((one) => one.id === finished)?.exitCode, 0);
  const before = agents.sessions.map((one) => one.id);
  const states: number[][] = [];
  agents.addEventListener('change', () => states.push(agents.sessions.map((one) => one.id)));
  const reconnected = once(agents, 'change');
  fixture.disconnect();
  await reconnected;
  assert.deepEqual(states, [before]);
  assert(agents.sessions.some((one) => one.id === live));
  const repeated = once(agents, 'change');
  fixture.records.unshift(ended);
  fixture.notify();
  await repeated;
  assert.equal(agents.sessions.filter((one) => one.id === finished).length, 1);
  const closed = once(agents, 'change');
  await agents.end(finished);
  await closed;
  assert(!agents.sessions.some((one) => one.id === finished));
  assert.deepEqual(fixture.removals, [ended.id]);
});

test('a replacement engine cannot inherit a stale close or a finished terminal number', { timeout: 2400 }, async () => {
  const fixture = panel();
  const agents = fixture.open();
  const old = await agents.start('terminal', undefined, () => {});
  const updated = once(agents, 'change');
  fixture.records[0]!.labels[SESSION] = 'replacement';
  fixture.replace();
  await agents.end(old);
  await updated;
  assert.deepEqual(fixture.removals, []);
  assert.notEqual(agents.sessions[0]?.id, old);
  assert.equal(agents.sessions[0]?.session, 'replacement');
});

test('Resume gives a live session a fresh terminal handle without a second launch', { timeout: 2400 }, async () => {
  const fixture = panel();
  const agents = fixture.open();
  const old = await agents.start('terminal', undefined, () => {});
  const session = agents.sessions[0]!.session;
  const updated = once(agents, 'change');
  fixture.replace();
  await updated;
  assert.equal(agents.sessions[0]?.session, session);
  assert.notEqual(agents.sessions[0]?.id, old);
  assert.equal(fixture.requests.length, 1);
});

test('slow connected creation tolerates an arbitrarily long pause without replay or a timer', { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = panel();
  const agents = fixture.open();
  await once(agents, 'change');
  const created = fixture.hold();
  const pending = agents.start('terminal', undefined, () => {});
  await created;
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(600_000);
  fixture.notify();
  const id = await pending;
  assert.equal(agents.sessions[0]?.id, id);
  assert.equal(fixture.requests.length, 1);
});

test('engine abort interrupts an unobserved start even before the next list', { timeout: 1500 }, async () => {
  const fixture = panel();
  const agents = fixture.open();
  await once(agents, 'change');
  const created = fixture.hold();
  const pending = agents.start('terminal', undefined, () => {});
  await created;
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.replace();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fixture.requests.length, 1);
});

test('after a rejected tab label write the next list can persist the survivor without a retry loop', { timeout: 3000 }, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const fixture = panel();
  fixture.refuse(2);
  const agents = fixture.open();
  for (const arg of ['a', 'b']) await agents.start('custom', undefined, () => {}, './fruit ' + arg);
  const send = async () => {
    const changed = once(agents, 'change');
    fixture.notify();
    await changed;
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  for (let i = 0; i < 4; i++) await send();
  assert.equal(fixture.saves.filter((id) => id === '1').length, 2);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(agents.sessions[0]?.label, 'fruit 1');
  await agents.end(agents.sessions[1]!.id);
  const ready = once(agents, 'change');
  fixture.disconnect();
  await ready;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const later = fixture.open();
  await once(later, 'change');
  assert.deepEqual(later.sessions.map((item) => item.label), ['fruit 1']);
  assert.equal(fixture.requests.length, 2);
});

for (const how of ['ended', 'removed']) {
  test('a known program ' + how + ' before idle releases its prompt listener', { timeout: 2400 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fixture = panel();
    const agents = fixture.open();
    agents.offerEditor();
    const id = await agents.start('claude', undefined, () => {});
    const listeners = () => getEventListeners(agents, 'change').length;
    const previous = listeners();
    assert(agents.attach(id));
    assert.equal(listeners(), previous + 1);
    const event = once(agents, 'change');
    if (how === 'ended') Object.assign(fixture.records[0]!, { state: 'ended', exitCode: 7 });
    else fixture.records.splice(0);
    fixture.notify();
    await event;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(listeners(), previous);
    assert.equal(fixture.requests.length, 1);
  });
}

class Preferences extends EventTarget {
  current: AgentPreferences = { harnesses: {}, commands: [] };
  set(next: AgentPreferences) {
    this.current = next;
    this.dispatchEvent(new Event('change'));
  }
}

const missing = { code: 44, text: 'missing' };
const originalPath = `${STARTERS}:/usr/bin:/opt/cauldron/bin`;
const userPath = ['.local/bin', 'bin', '.npm-global/bin', '.opencode/bin', '.bun/bin', '.cargo/bin'].map((dir) => '/home/worker/' + dir).join(':');
const withStarters = async () => ({
  ...await enter(),
  env: { PATH: originalPath, CAULDRON_EDITOR_TOKEN: 'stale' },
});

test('the bare terminal retains starters and user binaries without probing or installing', async () => {
  const f = panel();
  const agents = f.open({ enter: withStarters });
  agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
  await agents.start('terminal', undefined, () => {});
  assert.deepEqual(f.executions, []);
  assert.deepEqual(f.logins, []);
  const { exec } = f.requests[0]!;
  assert.deepEqual(exec.Cmd, ['/bin/ash']);
  assert.deepEqual(exec.Env!.filter((v) => v.startsWith('PATH=')), [`PATH=${originalPath}:${userPath}`]);
  assert(!exec.Env!.some((v) => /^(CAULDRON_EDITOR_TOKEN|npm_config_prefix)=/i.test(v)));
});

for (const installed of [true, false]) {
  test(`default presets with programs ${installed ? 'installed' : 'absent'} in the container`, async () => {
    const presets = [
      ['claude', 'Claude Code', ['bash', '-c', 'set -eo pipefail; curl -fsSL https://claude.ai/install.sh | bash']],
      ['codex', 'Codex', ['npm', 'install', '-g', '@openai/codex']],
      ['opencode', 'OpenCode', ['npm', 'install', '-g', '@opencode/cli']],
      ['agy', 'Antigravity', ['bash', '-c', 'set -eo pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash']],
    ] as const;
    for (const [id, name, installer] of presets) {
      const f = panel();
      const agents = f.open({ enter: withStarters, agentPreferences: new Preferences() });
      agents.offerEditor();
      assert.deepEqual(agents.kinds.slice(1, -1).map((k) => [k.id, k.name]), presets.map(([id, name]) => [id, name]));
      const path = '/home/worker/' + (installed && id === 'codex' ? 'bin/' : '.local/bin/') + id;
      if (!installed) {
        f.replies.push(missing);
        f.replies.push({ code: 0 });
      }
      f.replies.push({ code: 0, text: path });
      await agents.start(id, undefined, () => {});
      assert.equal(f.executions.length, installed ? 1 : 3);
      if (!installed) {
        assert.deepEqual(f.executions.at(-2)!.Cmd, installer);
        assert.deepEqual(f.executions.at(-1)!.Cmd, f.executions[0]!.Cmd);
      }
      const { exec, labels } = f.requests[0]!;
      assert.equal(labels?.[AGENT_NAME], name);
      const defaults = { claude: ['--ide', '--allowedTools=mcp__cauldron'], codex: ['--no-daemon'], opencode: ['--standalone'], agy: [] }[id];
      assert.deepEqual(exec.Cmd, [path, ...defaults]);
      for (const request of [...f.executions, exec]) {
        assert.equal(request.User, '123');
        assert.deepEqual(request.Env!.filter((v) => v.startsWith('PATH=')), [`PATH=${originalPath}:${userPath}`]);
        const npm = request === f.executions.at(-2) && installer[0] === 'npm';
        assert.deepEqual(request.Env!.filter((v) => /^npm_config_prefix=/i.test(v)), npm ? ['NPM_CONFIG_PREFIX=/home/worker/.local'] : []);
      }
    }
  });
}

test('every preset registers the same MCP server, which finds the editor in the variables of the agent', async () => {
  for (const [id, name] of [['claude', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode'], ['agy', 'Antigravity']] as const) {
    for (const connectMcp of [true, false]) {
      const f = panel();
      const agentPreferences = new Preferences();
      agentPreferences.set({ harnesses: { [id]: { enabled: true, connectMcp } }, commands: [] });
      const agents = f.open({ agentPreferences });
      agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
      const program = '/home/worker/.local/bin/' + id;
      f.replies.push({ code: 0, text: program });
      const progress: string[] = [];
      await agents.start(id, undefined, (text) => progress.push(text));
      const { exec } = f.requests[0]!;
      const own = exec.Env!.filter((v) => v.startsWith('CAULDRON_EDITOR_')).map((v) => v.replace(/(SESSION=).+/, '$1')).sort();
      assert.deepEqual(own, connectMcp ? ['CAULDRON_EDITOR_AGENT=' + name, 'CAULDRON_EDITOR_PORT=123', 'CAULDRON_EDITOR_SESSION=', 'CAULDRON_EDITOR_TOKEN=inert-test-marker'] : []);
      assert.equal(f.connects.length, connectMcp ? 1 : 0);
      if (!connectMcp) continue;
      assert.equal(progress.at(-1), 'Connecting ' + name);
      const { Cmd, User } = f.connects[0]!;
      assert.equal(User, '123');
      assert.match(Cmd[3]!, /^[0-9a-f]{64}$/);
      assert.deepEqual(Cmd.slice(4, 8), [id, program, 'mcp', 'add']);
      assert.equal(Cmd.at(-1), '/opt/cauldron/libexec/editor-mcp');
      assert(![...Cmd, ...exec.Cmd].join(' ').match(/inert-test-marker|123\/mcp/));
    }
  }
});

test('a failed MCP install command says why, and the agent starts without the tools', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  agentPreferences.set({ harnesses: { agy: { enabled: true, connectMcp: true, mcpInstallCommand: 'setup "a b" $VISITOR' } }, commands: [] });
  const problems: string[] = [];
  const agents = f.open({ agentPreferences, onWarning: (message) => problems.push(message) });
  agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
  f.failToConnect(7, 'first\nit already exists\n');
  await agents.start('agy', undefined, () => {});
  assert.deepEqual(problems, ['Antigravity: MCP install command failed (exit code 7): it already exists']);
  assert.deepEqual(f.connects[0]!.Cmd.slice(5), ['setup', 'a b', 'present']);
  assert.equal(f.requests.length, 1);
});

test('the variables of a preset reach its agent, unless the container sets them itself', async () => {
  for (const [id, own, expected] of [['claude', undefined, ['IS_SANDBOX=1']], ['claude', '0', ['IS_SANDBOX=0']], ['codex', undefined, []]] as const) {
    const f = panel();
    const around = await enter();
    if (own) Object.assign(around.env, { IS_SANDBOX: own });
    const agents = f.open({ enter: async () => around });
    f.replies.push({ code: 0, text: '/usr/bin/' + id });
    await agents.start(id, undefined, () => {});
    assert.deepEqual(f.requests[0]!.exec.Env!.filter((v) => v.startsWith('IS_SANDBOX=')), expected);
  }
});

/** Starts Codex while another window is installing it. */
async function queued(f: ReturnType<typeof panel>, agentPreferences: Preferences, meanwhile: () => void) {
  const progress: string[] = [];
  const release = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const holder = navigator.locks.request('install codex in dev', () => {
    held.resolve();
    return release.promise;
  });
  await held.promise;
  const isQueued = Promise.withResolvers<void>();
  const launch = f.open({ agentPreferences }).start('codex', undefined, (text) => {
    progress.push(text);
    if (text === 'Installation queued') isQueued.resolve();
  }).catch((error: unknown) => error);
  await Promise.race([isQueued.promise, launch]);
  assert.equal(progress.at(-1), 'Installation queued');
  meanwhile();
  return { launch, release: () => { release.resolve(); return holder; } };
}

for (const edit of [{ enabled: false }, { enabled: true, arguments: '--new' }]) {
  test(`a preset ${edit.enabled ? 'edited' : 'disabled'} in the queue is not installed`, async () => {
    const f = panel();
    const agentPreferences = new Preferences();
    const { launch, release } = await queued(f, agentPreferences, () => agentPreferences.set({ harnesses: { codex: edit }, commands: [] }));
    await release();
    assert.match(String(await launch), /Command settings changed/);
    assert.equal(f.executions.length, 0);
    assert.equal(f.requests.length, 0);
  });
}

test('losing the engine cancels a launch in the queue', { timeout: 3000 }, async () => {
  const f = panel();
  const { launch, release } = await queued(f, new Preferences(), () => f.replace());
  const error = await launch;
  await release();
  assert.ok(error instanceof Error && error.name === 'AbortError');
  assert.equal(f.executions.length, 0);
  assert.equal(f.requests.length, 0);
});

test('two windows that start the same agent install it once', async () => {
  const f = panel();
  const path = '/home/worker/.local/bin/codex';
  f.replies.push(missing, { code: 0 }, { code: 0, text: path }, { code: 0, text: path });
  await Promise.all([f.open(), f.open()].map((agents) => agents.start('codex', undefined, () => {})));
  assert.equal(f.executions.filter(({ Cmd }) => Cmd[0] === 'npm').length, 1);
  assert.deepEqual(f.requests.map(({ exec }) => exec.Cmd[0]), [path, path]);
});

test('a failed installation says why, and nothing starts', async () => {
  const f = panel();
  f.replies.push(missing, { code: 7, text: 'first\nno space left\n' });
  await assert.rejects(f.open().start('codex', undefined, () => {}), { message: 'Installation failed (exit code 7): no space left' });
  assert.equal(f.executions.length, 2);
  assert.equal(f.requests.length, 0);
});

test('an MCP install command never sees the token', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  agentPreferences.set({ harnesses: { agy: { enabled: true, connectMcp: true, mcpInstallCommand: 'agy $CAULDRON_EDITOR_TOKEN' } }, commands: [] });
  const problems: string[] = [];
  const agents = f.open({ agentPreferences, onWarning: (message) => problems.push(message) });
  agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
  await agents.start('agy', undefined, () => {});
  assert.match(problems[0]!, /\$CAULDRON_EDITOR_TOKEN is not set/);
  assert.equal(f.connects.length, 0);
  assert.equal(f.requests.length, 1);
});

test('an agent at another path is not registered again', async () => {
  const f = panel();
  const agents = f.open({ agentPreferences: new Preferences() });
  agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
  for (const text of ['/usr/bin/claude', '/home/worker/.local/bin/claude']) {
    f.replies.push({ code: 0, text });
    await agents.start('claude', undefined, () => {});
  }
  const [first, second] = f.connects;
  assert.equal(first!.Cmd[3], second!.Cmd[3]);
  assert.notEqual(first!.Cmd[5], second!.Cmd[5]);
});

test('a missing variable in an installer only matters if there is something to install', async () => {
  const agentPreferences = new Preferences();
  agentPreferences.set({ harnesses: {}, commands: [{ ...saved, installArguments: '$NOBODY' }] });
  const other = panel();
  await other.open({ agentPreferences }).start('saved:fruit', undefined, () => {});
  assert.equal(other.requests.length, 1);
  other.replies.push(missing);
  await assert.rejects(other.open({ agentPreferences }).start('saved:fruit', undefined, () => {}), /\$NOBODY is not set/);
});

test('PATH skips broken links and loops but blocks unreadable or non-executable files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-path-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync('missing', join(dir, 'dangling'));
  symlinkSync('loop', join(dir, 'loop'));
  writeFileSync(join(dir, 'plain'), '', { mode: 0o644 });
  writeFileSync(join(dir, 'unreadable'), '', { mode: 0o111 });
  writeFileSync(join(dir, 'valid'), '', { mode: 0o755 });
  const f = panel();
  await f.open().start('codex', undefined, () => {});
  // Run only the lookup script, with local inert files as its positional parameters.
  const probe = f.executions[0]!.Cmd.slice(1, 4);
  const check = (...names: string[]) => spawnSync('/bin/sh', [...probe, ...names.map((name) => join(dir, name))], { encoding: 'utf8' });
  const broken = ['dangling/tool', 'loop/tool', 'plain/tool', 'dangling', 'loop'];
  assert.equal(check(...broken).status, 44);
  assert.equal(check(...broken, 'valid').stdout, join(dir, 'valid'));
  assert.equal(check(...broken, 'plain').status, 126);
  if (process.getuid?.() !== 0) assert.equal(check('unreadable').status, 126);
});

test('npm respects explicit prefixes and leaves local installs alone', async () => {
  for (const [installArguments, key] of [
    ['install -g fruit --prefix /other', ''], ['install --global --prefix=/other fruit', ''],
    ['install fruit', ''], ['run install -- -g', ''], ['install fruit -- -g', ''],
    ['install -g fruit', 'npm_config_prefix'], ['install --global fruit', 'NPM_CONFIG_PREFIX'],
  ] as const) {
    const f = panel();
    const agentPreferences = new Preferences();
    agentPreferences.set({ harnesses: { codex: { enabled: true, installArguments } }, commands: [] });
    const around = await enter();
    if (key) Object.assign(around.env, { [key]: '/other' });
    const agents = f.open({ agentPreferences, enter: async () => around });
    f.replies.push(missing, { code: 0 }, { code: 0, text: '/usr/bin/codex' });
    await agents.start('codex', undefined, () => {});
    assert.deepEqual(f.executions[1]!.Env!.filter((v) => /^npm_config_prefix=/i.test(v)), key ? [key + '=/other'] : []);
  }
});

const saved = {
  id: 'fruit', name: 'Fruit', enabled: true, command: 'fruit --old "green pear"', arguments: '"" "$HOME" ";"',
  installCommand: 'manager add', installArguments: '"two words" "$()"',
};

test('only the selected environment changes choices and removed entries cannot launch', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  const agents = f.open({ agentPreferences });
  const other = f.open();
  const start = (id: string) => agents.start(id, undefined, () => {});
  const update = once(agents, 'change');
  agentPreferences.set({ harnesses: { claude: { enabled: false }, codex: { enabled: true, removed: true } }, commands: [saved] });
  await update;
  const kind = agents.kinds.find((k) => k.name === 'Fruit')!;
  assert.ok(kind);
  assert(!other.kinds.some((k) => k.name === 'Fruit'));
  assert(agents.kinds.some((k) => k.id === 'terminal'));
  assert(agents.kinds.some((k) => k.askForCommand));
  for (const id of ['claude', 'codex', 'unknown']) await assert.rejects(start(id), /unavailable/);
  assert.equal(f.executions.length, 0);
  await start(kind.id);
  assert.equal(f.executions.length, 1);
  const session = agents.sessions[0]!.session;
  agentPreferences.set({ harnesses: {}, commands: [] });
  assert(agents.kinds.some((k) => k.id === 'codex'));
  await assert.rejects(start(kind.id), /unavailable/);
  assert.equal(agents.sessions[0]!.session, session);
  assert.equal(f.requests.length, 1);
  assert.equal(f.executions.length, 1);
});

test('missing command runs installer argv once as the same user, rechecks and starts the resolved file', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  agentPreferences.set({ harnesses: {}, commands: [saved] });
  const agents = f.open({ agentPreferences });
  f.replies.push(missing, { code: 0 }, { code: 0, text: '/home/worker/.local/bin/fruit' });
  await agents.start('saved:fruit', undefined, () => {});
  assert.equal(f.executions.length, 3);
  const [first, install, second] = f.executions;
  assert.deepEqual(first!.Cmd, second!.Cmd);
  assert.equal(first!.Cmd[0], '/opt/cauldron/bin/sh');
  assert(!first!.Cmd[2]!.includes('fruit'));
  assert.deepEqual(install!.Cmd, ['manager', 'add', 'two words', '$()']);
  const { exec } = f.requests[0]!;
  assert.deepEqual(exec.Cmd, ['/home/worker/.local/bin/fruit', '--old', 'green pear', '', '/home/worker', ';']);
  for (const request of f.executions) {
    assert.equal(request.container, 'dev');
    assert.equal(request.User, '123');
    assert.equal(request.WorkingDir, place.folder);
    assert.equal(request.Env!.find((e) => e.startsWith('PATH=')), exec.Env!.find((e) => e.startsWith('PATH=')));
    assert(!request.Env!.some((e) => e.includes('EDITOR_TOKEN')));
  }
});

test('commands, arguments and installers can use the variables of the container', async () => {
  const start = async (command: Partial<typeof saved>, id = 'saved:fruit', typed?: string) => {
    const f = panel();
    const agentPreferences = new Preferences();
    agentPreferences.set({ harnesses: {}, commands: [{ ...saved, ...command }] });
    const agents = f.open({ agentPreferences });
    agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
    if (id !== 'custom') f.replies.push(missing, { code: 0 }, { code: 0, text: '/home/worker/bin/fruit' });
    await agents.start(id, undefined, () => {}, typed);
    return f;
  };
  const f = await start({ command: '${HOME}/bin/fruit', arguments: `--is=$VISITOR '$VISITOR' \\$VISITOR`, installArguments: '"$HOME/x y"' });
  assert.deepEqual(f.executions[1]!.Cmd, ['manager', 'add', '/home/worker/x y']);
  assert.deepEqual(f.requests[0]!.exec.Cmd, ['/home/worker/bin/fruit', '--is=present', '$VISITOR', '$VISITOR']);
  const custom = await start({}, 'custom', 'fruit "$VISITOR"');
  assert.deepEqual(custom.requests[0]!.exec.Cmd.slice(-1), ['present']);
  for (const name of ['NOBODY', 'CAULDRON_EDITOR_TOKEN']) {
    await assert.rejects(start({ arguments: '$' + name }), new RegExp(`\\$${name} is not set`));
  }
});

test('only confirmed absence permits installation and exit zero alone cannot prove success', async () => {
  for (const { replies, count, disabled } of [
    { replies: [missing], count: 1, disabled: true },
    { replies: [{ code: 126 }], count: 1 },
    { replies: [{ code: 44, text: '' }], count: 1 },
    { replies: [{ code: 0, text: '' }], count: 1 },
    { replies: [missing, { code: 7 }], count: 2 },
    { replies: [missing, { code: null }], count: 2 },
    { replies: [missing, { code: 0 }, missing], count: 3 },
  ]) {
    const f = panel();
    const agentPreferences = new Preferences();
    agentPreferences.set({ harnesses: {}, commands: [{ ...saved, installCommand: disabled ? '' : saved.installCommand }] });
    f.replies.push(...replies);
    await assert.rejects(f.open({ agentPreferences }).start('saved:fruit', undefined, () => {}));
    assert.equal(f.executions.length, count);
    assert.equal(f.requests.length, 0);
  }
});

test('MCP is scoped to canonical presets, opt-in for Codex and absent from argv and custom launches', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  const agents = f.open({ agentPreferences });
  agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
  const start = (id: string) => agents.start(id, undefined, () => {});
  await start('claude');
  await start('codex');
  agentPreferences.set({ harnesses: {
    claude: { enabled: true, command: '/tmp/claude', connectMcp: true },
    codex: { enabled: true, connectMcp: true, arguments: '--flag "two words"' },
  }, commands: [{ ...saved, command: 'claude' }] });
  await start('claude');
  await start('codex');
  await start('saved:fruit');
  await agents.start('custom', undefined, () => {}, 'codex');
  assert.deepEqual(f.logins, ['claude']);
  assert.deepEqual(f.requests.map(({ exec }) => exec.Env!.includes('CAULDRON_EDITOR_TOKEN=inert-test-marker')), [true, false, false, true, false, false]);
  assert(f.requests.every(({ exec }) => !exec.Cmd.join(' ').includes('inert-test-marker')));
  assert.equal(f.connects.length, 2);
  assert.deepEqual(f.requests[1]!.exec.Cmd, ['/usr/bin/codex', '--no-daemon']);
  assert.deepEqual(f.requests[2]!.exec.Cmd, ['/tmp/claude', '--ide', '--allowedTools=mcp__cauldron']);
  assert.deepEqual(f.requests[3]!.exec.Cmd, ['/usr/bin/codex', '--flag', 'two words']);
});

test('a pending settings read leaves the shell and one-off command available without starting anything', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  const read = Promise.withResolvers<{ error?: string }>();
  const agents = f.open({ agentPreferences, loadPreferences: () => read.promise });
  assert.deepEqual(agents.kinds.map(({ id }) => id), ['terminal', 'custom']);
  await assert.rejects(agents.start('claude', undefined, () => {}), /unavailable/);
  agentPreferences.current = { harnesses: { claude: { enabled: false } }, commands: [saved] };
  read.resolve({});
  await read.promise;
  assert(agents.kinds.some(({ id }) => id === 'saved:fruit'));
  assert(!agents.kinds.some(({ id }) => id === 'claude'));
  assert.equal(f.executions.length, 0);
  assert.equal(f.requests.length, 0);
});

test('a removed command cannot install or start after the container becomes ready', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  agentPreferences.set({ harnesses: {}, commands: [saved] });
  const ready = Promise.withResolvers<Awaited<ReturnType<typeof enter>>>();
  const agents = f.open({ agentPreferences, enter: () => ready.promise });
  const pending = agents.start('saved:fruit', undefined, () => {});
  agentPreferences.set({ harnesses: {}, commands: [] });
  ready.resolve(await enter());
  await assert.rejects(pending, /settings changed/);
  assert.equal(f.executions.length, 0);
  assert.equal(f.requests.length, 0);
});

test('a preset override can install a different executable without receiving its integration', async () => {
  const f = panel();
  const agentPreferences = new Preferences();
  agentPreferences.set({ harnesses: { claude: { enabled: true, connectMcp: true, command: 'other', arguments: '"a b"', installCommand: 'get', installArguments: "'other package'" } }, commands: [] });
  const agents = f.open({ agentPreferences });
  agents.offerEditor({ port: 123, token: 'inert-test-marker', socket: 'local' });
  f.replies.push(missing, { code: 0 }, { code: 0, text: '/usr/bin/other' });
  await agents.start('claude', undefined, () => {});
  assert.deepEqual(f.executions[1]!.Cmd, ['get', 'other package']);
  assert.deepEqual(f.requests[0]!.exec.Cmd, ['/usr/bin/other', 'a b']);
  assert.deepEqual(f.logins, []);
  assert(!JSON.stringify([f.executions, f.requests]).includes('inert-test-marker'));
});
