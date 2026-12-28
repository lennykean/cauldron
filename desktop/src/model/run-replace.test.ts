import { ApiError, type ContainerDetails, type DockerClient, type DockerEvent } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Action } from '../protocol.ts';
import { submitRun } from './run-launch.ts';
import { formOptions, fromContainer } from './run-options.ts';
import { MADE_UP } from './run-plan.ts';
import { sourceOfDuplicate } from './run-replace.ts';

const original = '1234567890ab'.repeat(5) + '1234';
const staged = 'abcdefabcdef'.repeat(5) + 'abcd';
const backup = 'saved-old-' + original.slice(0, 12);
type Step = 'create' | 'park' | 'promote' | 'start' | 'demote' | 'restore';

function replacement() {
  const names = new Map([[original, 'saved']]);
  const state = new Map<string, Partial<ContainerDetails['State']>>([[original, { Status: 'exited' }]]);
  const hostConfig: ContainerDetails['HostConfig'] = {};
  const requests: Parameters<DockerClient['containers']['create']>[0][] = [];
  const steps: Step[] = [];
  const removed: string[] = [];
  const actions: Action[] = [];
  const failures = {
    before: (_step: Step) => {},
    after: (_step: Step) => {},
  };
  function change(step: Step, act: () => void) {
    steps.push(step);
    failures.before(step);
    act();
    failures.after(step);
  }
  const docker = {
    images: { async inspect() {} },
    containers: {
      async inspect(id: string) {
        if (!names.has(id)) throw new ApiError(404, 'Container missing');
        const State = { Running: false, ...state.get(id) };
        return { Id: id, Name: '/' + names.get(id), State, HostConfig: id === original ? hostConfig : {}, Config: requests[0] };
      },
      async create(request: typeof requests[number]) {
        requests.push(request);
        change('create', () => {
          if ([...names.values()].includes(request.name!)) throw new ApiError(409, 'Name taken');
          names.set(staged, request.name!);
          state.set(staged, { Status: 'created' });
        });
        return { Id: staged, Warnings: [] };
      },
      async rename(id: string, name: string) {
        const step = id === original ? (name === 'saved' ? 'restore' : 'park') : (name === 'saved' ? 'promote' : 'demote');
        change(step, () => {
          if (!names.has(id)) throw new ApiError(404, 'Container missing');
          if ([...names.values()].includes(name)) throw new ApiError(409, 'Name taken');
          names.set(id, name);
        });
      },
      async start(id: string) {
        change('start', () => {
          assert.equal(id, staged);
          assert.equal(names.get(staged), 'saved');
          assert.equal(names.get(original), backup);
          state.set(id, { Status: 'running', Running: true });
        });
      },
      async remove(id: string) {
        removed.push(id);
        names.delete(id);
      },
    },
  } as unknown as DockerClient;
  const run = (verb = 'run -dit', service = true, startPull = async (): Promise<boolean> => assert.fail('image is present')) => submitRun({
    docker, host: { do: (action) => actions.push(action) }, local: true, replace: original,
    startPull,
    onRun: service ? async () => assert.fail('queued execution would not confirm startup') : undefined,
  }, formOptions(`docker ${verb} --name saved -e COLOR=blue -v data:/data alpine sh`), ['COLOR']);
  return { run, docker, names, state, hostConfig, requests, steps, failures, removed, actions };
}

test('restoring a draft never replaces another container that took the same name', () => {
  const source = sourceOfDuplicate([{ Id: original, Names: ['/saved'] }], 'saved');
  assert.deepEqual(source, { id: original, name: 'saved' });
  const current = [{ Id: staged, Names: ['/saved'] }, { Id: original, Names: ['/other'] }];
  assert.deepEqual(sourceOfDuplicate(current, 'saved', { duplicateOf: source }), source);
  assert.deepEqual(sourceOfDuplicate(current, original, { duplicateOf: source }), source);
  assert.equal(sourceOfDuplicate(current, 'saved', {}), undefined);
  assert.deepEqual(sourceOfDuplicate(current, original, {}), { id: original, name: 'other' });
});

test('Replace preserves the stopped original and waits for the new ID before opening it', async () => {
  for (const service of [false, true]) {
    for (const verb of ['run -dit', 'create']) {
      const f = replacement();
      await f.run(verb, service);
      assert.deepEqual(f.removed, []);
      assert.equal(f.names.get(original), backup);
      assert.equal(f.names.get(staged), 'saved');
      assert.equal(f.state.get(original)?.Status, 'exited');
      assert.deepEqual(f.steps, verb === 'create' ? ['create', 'park', 'promote'] : ['create', 'park', 'promote', 'start']);
      const request = f.requests[0]!;
      assert.match(request.name!, /^saved-new-/);
      assert.deepEqual(request.Labels, { [MADE_UP]: 'COLOR' });
      assert.deepEqual(request.Env, ['COLOR=blue']);
      assert.deepEqual(request.HostConfig?.Mounts, [{ Type: 'volume', Source: 'data', Target: '/data' }]);
      assert.deepEqual(f.actions.find((a) => a.action === 'open'), { action: 'open', view: 'container', params: { container: staged } });
      assert.ok(f.actions.some((a) => a.action === 'notify' && a.text.includes(backup)));
      assert.ok(!f.actions.some((a) => a.action === 'type'));
    }
  }
});

test('Replace refuses a changed, active, auto-removed or restarting original before creation', async () => {
  for (const reason of ['missing', 'renamed', 'running', 'starting', 'paused', 'dead', 'auto', 'auto-running', 'restart']) {
    const f = replacement();
    if (reason === 'missing') f.names.delete(original);
    if (reason === 'renamed') f.names.set(original, 'other');
    if (reason === 'running' || reason === 'auto-running') f.state.set(original, { Status: 'running', Running: true });
    if (reason === 'starting') f.state.set(original, { Status: 'created', Doing: 'starting' });
    if (reason === 'paused') f.state.set(original, { Status: 'paused' });
    if (reason === 'dead') f.state.set(original, { Status: 'dead' });
    if (reason.startsWith('auto')) f.hostConfig.AutoRemove = true;
    if (reason === 'restart') f.hostConfig.RestartPolicy = { Name: 'always' };
    await assert.rejects(f.run(), reason.startsWith('auto') ? /auto-remove/ : /original|stopped|missing|restart/i);
    assert.deepEqual([f.steps, f.removed, f.actions], [[], [], []]);
  }
});

test('a foreground replacement cannot silently detach or claim a terminal start', async () => {
  const f = replacement();
  await assert.rejects(f.run('run -it'), /detached|Duplicate/i);
  assert.deepEqual([f.steps, f.removed, f.actions], [[], [], []]);
});

function foreground(remove = true) {
  const f = replacement();
  const stopped = new AbortController();
  const sent = Promise.withResolvers<void>();
  const subscribed = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  const watch = { signal: undefined as AbortSignal | undefined, filters: undefined as Record<string, string[]> | undefined, cancelled: 0, delay: false };
  let events!: ReadableStreamDefaultController<DockerEvent>;
  const stream = new ReadableStream<DockerEvent>({
    start(controller) { events = controller; },
    cancel() { watch.cancelled++; },
  });
  f.docker.events = async ({ filters, signal } = {}) => {
    watch.filters = filters;
    assert.equal(f.actions.length, 0);
    watch.signal = signal;
    subscribed.resolve();
    if (watch.delay) await open.promise;
    return stream;
  };
  const event = (Action: string, ID = staged, Type: DockerEvent['Type'] = 'container') =>
    events.enqueue({ Type, Action, Actor: { ID, Attributes: {} }, time: 1, timeNano: 1 });
  const host = {
    canStartInTerminal: true,
    do(action: Action) {
      f.actions.push(action);
      if (action.action === 'type') sent.resolve();
    },
  };
  const run = (flags = '-it', service = true) => submitRun({
    docker: f.docker, host, signal: stopped.signal, local: true, replace: original,
    startPull: async () => assert.fail('image is present'),
    onRun: service ? async () => assert.fail('unexpected queued run') : undefined,
  }, formOptions(`docker run ${flags} ${remove ? '--rm' : ''} --name saved -e COLOR=blue alpine echo hello`), []);
  return { ...f, host, watch, event, events, run, stopped, sent, subscribed, open };
}

test('Replace preserves an inspected stdin lifetime and chooses input by attachment', async () => {
  for (const AttachStdin of [false, true]) {
    const f = foreground(false);
    const Config = { Image: 'alpine', OpenStdin: true, StdinOnce: false, AttachStdin, AttachStdout: true, AttachStderr: true };
    const details = { Id: original, Name: '/saved', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
    const pending = submitRun({
      docker: f.docker, host: f.host, local: true, replace: original,
      startPull: async () => assert.fail('image is present'),
      onRun: async () => assert.fail('unexpected queued run'),
    }, fromContainer(details, undefined), []);
    await Promise.race([f.sent.promise, pending]);
    f.event('attach');
    f.event('start');
    await pending;
    const request = f.requests[0]!;
    assert.deepEqual([request.OpenStdin, request.StdinOnce, request.AttachStdin], [true, false, AttachStdin]);
    assert.deepEqual(f.actions[0], { action: 'type', command: 'cauldron start ' + (AttachStdin ? '-ai ' : '-a ') + staged, runs: true });
  }
});

test('foreground Replace dispatches exactly one fresh terminal with only the ID and waits for attach then start', async () => {
  for (const flags of ['', '-i', '-t', '-it']) {
    const f = foreground();
    const pending = f.run(flags);
    await Promise.race([f.sent.promise, pending]);
    assert.ok(f.watch.signal && !f.watch.signal.aborted);
    const request = f.requests[0]!;
    assert.deepEqual([!!request.OpenStdin, !!request.Tty], [flags.includes('i'), flags.includes('t')]);
    assert.deepEqual(request.Env, ['COLOR=blue']);
    assert.equal(request.HostConfig?.AutoRemove, true);
    assert.equal(f.names.get(original), backup);
    assert.equal(f.names.get(staged), 'saved');
    const command = 'cauldron start ' + (flags.includes('i') ? '-ai ' : '-a ') + staged;
    assert.deepEqual(f.actions, [{ action: 'type', command, runs: true }]);
    f.event('attach', original);
    f.event('start', original);
    f.event('destroy', staged.slice(0, 12));
    f.event('attach', staged, 'image');
    f.event('start', staged, 'image');
    f.event('attach');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.actions.length, 1);
    f.event('start');
    f.event('destroy');
    f.names.delete(staged);
    await pending;
    assert.equal(request.StdinOnce, flags.includes('i'));
    assert.deepEqual(f.watch.filters, { type: ['container', 'cauldron'], event: ['attach', 'start', 'detach', 'destroy', 'doing'] });
    assert.deepEqual(f.steps, ['create', 'park', 'promote']);
    assert.deepEqual(f.actions.map(({ action }) => action), ['type', 'notify', 'close']);
    assert.deepEqual(f.removed, []);
    assert.equal(f.watch.cancelled, 1);
    assert.ok(f.watch.signal.aborted);
  }
});

test('a failed foreground start reports the reason promptly, even if both events race the state update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stale of [0, 2]) {
    const f = foreground(false);
    const pending = f.run('');
    await Promise.race([f.sent.promise, pending]);
    const inspections: string[] = [];
    const inspect = f.docker.containers.inspect;
    f.docker.containers.inspect = async (id, options) => {
      inspections.push(id);
      const found = await inspect(id, options);
      if (inspections.length <= stale) found.State.Error = '';
      return found;
    };
    const reason = 'exec: "/no-such-program": stat /no-such-program: no such file or directory';
    f.state.set(staged, { Status: 'created', Error: reason + '\nextra details'.repeat(100), ExitCode: 127 });
    const result = pending.then(() => assert.fail('No start event'), (error: Error) => error);
    f.event('attach');
    f.event('doing', staged, 'cauldron');
    f.event('doing', staged, 'cauldron');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const failedPromptly = f.watch.cancelled === 1;
    t.mock.timers.tick(60_000);
    const error = await result;
    assert.ok(failedPromptly);
    assert.match(error.message, /no-such-program.*no such file or directory/);
    assert.equal(error.message.match(/no-such-program/g)?.length, 1);
    assert.doesNotMatch(error.message, /Timed out|extra details|Cannot confirm/);
    assert.ok(error.message.includes(backup) && error.message.includes(staged.slice(0, 12)));
    assert.ok(inspections.length >= 1 && inspections.length <= 3);
    assert.ok(inspections.every((id) => id === staged));
    assert.deepEqual(f.actions.map(({ action }) => action), ['type']);
    assert.deepEqual(f.steps, ['create', 'park', 'promote']);
    assert.ok(f.watch.signal?.aborted);
    assert.equal(f.names.get(original), backup);
    assert.deepEqual(f.removed, []);
  }
});

test('only a matching attach and doing event can diagnose a failure, and inspection never confirms a start', async () => {
  const f = foreground(false);
  const pending = f.run();
  await Promise.race([f.sent.promise, pending]);
  const inspect = f.docker.containers.inspect;
  const reads: string[] = [];
  f.docker.containers.inspect = async (id) => {
    reads.push(id);
    const found = await inspect(id);
    if (reads.length === 1) return { ...found, Id: original, State: { ...found.State, Error: 'Other failure' } };
    return { ...found, State: { ...found.State, Status: 'running', Running: true } };
  };
  f.event('attach');
  f.event('doing', staged, 'container');
  f.event('doing', original, 'cauldron');
  f.event('doing', staged.slice(0, 12), 'cauldron');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, []);
  f.event('doing', staged, 'cauldron');
  f.event('doing', staged, 'cauldron');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.actions.map(({ action }) => action), ['type']);
  f.event('start');
  await pending;
  assert.deepEqual(reads, [staged, staged]);
  assert.deepEqual(f.actions.map(({ action }) => action), ['type', 'notify', 'close']);
});

test('a final exact-ID error check preserves the reason if no doing event reaches the form', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = foreground(false);
  const pending = f.run('');
  await Promise.race([f.sent.promise, pending]);
  f.event('attach');
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(59_999);
  assert.ok(!f.watch.signal?.aborted);
  f.state.set(staged, { Status: 'created', Error: 'Port unavailable' });
  t.mock.timers.tick(1);
  await assert.rejects(pending, /Port unavailable/);
  assert.equal(f.names.get(original), backup);
  assert.deepEqual(f.actions.map(({ action }) => action), ['type']);
  assert.ok(f.watch.signal?.aborted);
});

test('slow error checks cannot block start, cancellation or the final deadline, even if inspect ignores abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const outcome of ['start', 'abort', 'timeout', 'close during last read']) {
    const f = foreground(false);
    const pending = f.run();
    await Promise.race([f.sent.promise, pending]);
    const checks: AbortSignal[] = [];
    f.docker.containers.inspect = async (id, { signal } = {}) => {
      assert.equal(id, staged);
      assert.ok(signal);
      checks.push(signal);
      return new Promise(() => {});
    };
    f.event('attach');
    for (let i = 0; i < 5; i++) f.event('doing', staged, 'cauldron');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(checks.length, 2);
    if (outcome === 'start') {
      f.event('start');
      await pending;
    } else {
      if (outcome === 'abort') f.stopped.abort();
      else {
        t.mock.timers.tick(60_000);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(checks.length, 3);
        if (outcome === 'timeout') t.mock.timers.tick(1_000);
        else f.stopped.abort();
      }
      await assert.rejects(pending, /Cannot confirm/);
    }
    assert.ok(checks.every((signal) => signal.aborted));
    assert.equal(f.watch.cancelled, 1);
    assert.equal(f.actions.filter(({ action }) => action === 'type').length, 1);
    assert.equal(f.names.get(original), backup);
    assert.deepEqual(f.removed, []);
  }
});

test('a different container, a late attach, an early detach or lost events cannot confirm terminal startup', async () => {
  for (const cause of ['other', 'late', 'detached', 'destroyed', 'lost', 'aborted']) {
    const f = foreground();
    const pending = f.run();
    await Promise.race([f.sent.promise, pending]);
    if (cause === 'late') f.event('start');
    f.event('attach', cause === 'other' ? original : staged);
    if (cause === 'detached') f.event('detach');
    if (cause === 'destroyed') f.event('destroy');
    if (cause === 'aborted') f.stopped.abort();
    else if (cause === 'lost') f.events.error(new ApiError(500, 'Events lost'));
    else {
      f.event('start');
      f.events.close();
    }
    await assert.rejects(pending, (error: Error) => {
      assert.match(error.message, /Cannot confirm/);
      assert.ok(error.message.includes(backup));
      assert.ok(error.message.includes(staged.slice(0, 12)));
      return true;
    });
    assert.ok(f.watch.signal?.aborted);
    assert.deepEqual(f.actions.map(({ action }) => action), ['type']);
    assert.deepEqual(f.steps, ['create', 'park', 'promote']);
    assert.deepEqual(f.removed, []);
    assert.equal(f.names.get(original), backup);
  }
});

test('terminal confirmation has a deadline, including a delayed subscription, and never runs a late command', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const delay of [false, true]) {
    const f = foreground();
    f.watch.delay = delay;
    const pending = f.run();
    await Promise.race([delay ? f.subscribed.promise : f.sent.promise, pending]);
    t.mock.timers.tick(60_000);
    await assert.rejects(pending, /timed out/i);
    f.open.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await assert.rejects(f.run(), /Original container changed/);
    assert.deepEqual(f.steps, ['create', 'park', 'promote']);
    assert.ok(f.watch.signal?.aborted);
    assert.equal(f.watch.cancelled, 1);
    assert.equal(f.names.get(original), backup);
    assert.deepEqual(f.actions.map(({ action }) => action), delay ? [] : ['type']);
    assert.deepEqual(f.removed, []);
  }
});

test('standalone, proxy and already aborted foreground replacements do nothing', async () => {
  for (const cause of ['standalone', 'proxy', 'aborted']) {
    const f = foreground();
    if (cause === 'standalone') f.host.canStartInTerminal = false;
    if (cause === 'aborted') f.stopped.abort();
    await assert.rejects(f.run('-it', cause !== 'proxy'), cause === 'aborted' ? { name: 'AbortError' } : /detached/);
    assert.deepEqual([f.steps, f.actions, f.removed], [[], [], []]);
    assert.equal(f.watch.signal, undefined);
  }
});

test('closing the form during a foreground image lookup never begins a pull or replacement', async () => {
  const f = foreground();
  f.docker.images.inspect = async () => {
    f.stopped.abort();
    throw new ApiError(404, 'No image');
  };
  await assert.rejects(f.run(), { name: 'AbortError' });
  assert.deepEqual([f.steps, f.actions, f.removed], [[], [], []]);
});

test('a delayed event subscription rechecks the editor, both containers, TTY and input before sending a command', async () => {
  for (const cause of ['lost', 'abort', 'off', 'renamed', 'running', 'source', 'tty', 'input', 'stdin once', 'stdout', 'old error']) {
    const f = foreground();
    f.watch.delay = true;
    const pending = f.run();
    await Promise.race([f.subscribed.promise, pending]);
    if (cause === 'abort') f.stopped.abort();
    if (cause === 'off') f.host.canStartInTerminal = false;
    if (cause === 'renamed') f.names.set(staged, 'other');
    if (cause === 'running') f.state.set(staged, { Status: 'running', Running: true });
    if (cause === 'old error') f.state.set(staged, { Status: 'created', Error: 'Earlier attempt failed' });
    if (cause === 'source') f.state.set(original, { Status: 'running', Running: true });
    if (cause === 'tty') f.requests[0]!.Tty = false;
    if (cause === 'input') f.requests[0]!.OpenStdin = false;
    if (cause === 'stdin once') f.requests[0]!.StdinOnce = false;
    if (cause === 'stdout') f.requests[0]!.AttachStdout = false;
    if (cause === 'lost') f.open.reject(new ApiError(500, 'No event connection'));
    else f.open.resolve();
    setImmediate(() => {
      if (f.actions.some((action) => action.action === 'type')) {
        f.event('attach');
        f.event('start');
      }
    });
    await assert.rejects(pending, /Cannot confirm/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(f.watch.signal?.aborted);
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.removed, []);
    assert.equal(f.names.get(original), backup);
    assert.deepEqual(f.steps, ['create', 'park', 'promote']);
  }
});

test('an attachment already in progress before dispatch cannot start a second terminal', async () => {
  const f = foreground();
  f.watch.delay = true;
  const pending = f.run();
  await Promise.race([f.subscribed.promise, pending]);
  f.event('attach');
  f.event('start');
  f.open.resolve();
  await assert.rejects(pending, /Cannot confirm/);
  assert.deepEqual([f.actions, f.removed], [[], []]);
  assert.equal(f.names.get(original), backup);
  assert.ok(f.watch.signal?.aborted);
});

test('only a complete engine ID can reach the replacement terminal', async () => {
  for (const Id of [staged.slice(0, 12), 'saved', staged + ' echo hello']) {
    const f = foreground();
    const create = f.docker.containers.create;
    f.docker.containers.create = async (request) => ({ ...await create(request), Id });
    await assert.rejects(f.run(), /Invalid replacement ID/);
    assert.deepEqual(f.steps, ['create']);
    assert.equal(f.names.get(original), 'saved');
    assert.deepEqual([f.actions, f.removed], [[], []]);
  }
});

test('a refused create, rename or start leaves the original under its initial name', async () => {
  for (const failed of ['create', 'park', 'promote', 'start']) {
    const f = replacement();
    f.failures.before = (step) => { if (step === failed) throw new ApiError(409, 'Refused ' + failed); };
    await assert.rejects(f.run('run -d', false), new RegExp('Refused ' + failed));
    assert.equal(f.names.get(original), 'saved');
    assert.equal(f.names.get(staged), failed === 'create' ? undefined : f.requests[0]!.name);
    assert.deepEqual([f.removed, f.actions], [[], []]);
  }
});

test('lost replies retain both containers and identify the uncertain operation without retrying it', async () => {
  for (const failed of ['create', 'park', 'promote', 'start']) {
    const f = replacement();
    f.failures.after = (step) => { if (step === failed) throw new Error('Connection lost'); };
    await assert.rejects(f.run('run -d', false), (error: Error) => {
      assert.match(error.message, /confirm/i);
      assert.ok(error.message.includes(original.slice(0, 12)));
      assert.ok(error.message.includes(failed === 'create' ? f.requests[0]!.name! : staged.slice(0, 12)));
      return true;
    });
    assert.equal(f.steps.at(-1), failed);
    assert.equal(f.names.get(original), failed === 'create' ? 'saved' : backup);
    assert.ok(f.names.has(staged));
    assert.deepEqual([f.removed, f.actions], [[], []]);
  }
});

test('a busy or renamed source after staging prevents the swap', async () => {
  for (const change of ['busy', 'rename', 'staged running']) {
    const f = replacement();
    f.failures.after = (step) => {
      if (step !== 'create') return;
      if (change === 'busy') f.state.set(original, { Status: 'exited', Doing: 'starting' });
      if (change === 'rename') f.names.set(original, 'other');
      if (change === 'staged running') f.state.set(staged, { Status: 'running', Running: true });
    };
    await assert.rejects(f.run(), new RegExp(staged.slice(0, 12)));
    assert.deepEqual(f.steps, ['create']);
    assert.ok(f.names.has(original));
    assert.deepEqual(f.removed, []);
  }
});

test('the original starting during a pull prevents even staging a replacement', async () => {
  const f = replacement();
  await assert.rejects(f.run('run -d --pull=always', true, async () => {
    f.state.set(original, { Status: 'running', Running: true });
    return true;
  }), /stopped/);
  assert.deepEqual([f.steps, f.removed, f.actions], [[], [], []]);
});

test('a competing name claim cannot be forcefully reclaimed during recovery', async () => {
  const f = replacement();
  f.failures.after = (step) => { if (step === 'park') f.names.set('other', 'saved'); };
  await assert.rejects(f.run(), (error: Error) => {
    assert.ok(error.message.includes(backup));
    assert.match(error.message, /Name taken/);
    return true;
  });
  assert.equal(f.names.get('other'), 'saved');
  assert.equal(f.names.get(original), backup);
  assert.equal(f.names.get(staged), f.requests[0]!.name);
  assert.deepEqual([f.removed, f.actions], [[], []]);
});

test('two replacements racing to rename the same original cannot steal the backup', async () => {
  const f = replacement();
  f.failures.before = (step) => {
    if (step !== 'park') return;
    f.names.set(original, backup);
    f.names.set('winner', 'saved');
  };
  await assert.rejects(f.run(), /Name taken/);
  assert.equal(f.names.get('winner'), 'saved');
  assert.equal(f.names.get(original), backup);
  assert.deepEqual(f.steps, ['create', 'park']);
  assert.deepEqual([f.removed, f.actions], [[], []]);
});

test('a gateway timeout can arrive before a late start and cannot trigger recovery', async () => {
  const f = replacement();
  f.failures.before = (step) => { if (step === 'start') throw new ApiError(504, 'Timeout'); };
  await assert.rejects(f.run(), /Cannot confirm start/);
  assert.equal(f.names.get(original), backup);
  assert.equal(f.names.get(staged), 'saved');
  assert.deepEqual(f.steps, ['create', 'park', 'promote', 'start']);
  assert.deepEqual([f.removed, f.actions], [[], []]);
});

test('an unexpected start prevents a rollback from renaming a running replacement', async () => {
  const f = replacement();
  f.failures.before = (step) => {
    if (step !== 'start') return;
    f.state.set(staged, { Running: true, Status: 'running' });
    throw new ApiError(409, 'Already starting');
  };
  await assert.rejects(f.run(), new RegExp(backup));
  assert.equal(f.names.get(original), backup);
  assert.equal(f.names.get(staged), 'saved');
  assert.deepEqual([f.removed, f.actions], [[], []]);
});

test('a refused --rm start can restore the original even after automatic removal', async () => {
  const f = replacement();
  f.failures.before = (step) => {
    if (step !== 'start') return;
    f.names.delete(staged);
    throw new ApiError(500, 'No entrypoint');
  };
  await assert.rejects(f.run('run -d --rm'), /No entrypoint/);
  assert.deepEqual(f.steps, ['create', 'park', 'promote', 'start', 'restore']);
  assert.equal(f.names.get(original), 'saved');
  assert.deepEqual([f.removed, f.actions], [[], []]);
});

test('a rejected or uncertain recovery reports both IDs and never retries', async () => {
  for (const phase of ['demote', 'restore']) {
    for (const lost of [false, true]) {
      const f = replacement();
      f.failures.before = (step) => {
        if (step === 'start') throw new ApiError(500, 'No entrypoint');
        if (step === phase && !lost) throw new ApiError(409, 'Rename blocked');
      };
      f.failures.after = (step) => { if (step === phase && lost) throw new Error('Connection lost'); };
      await assert.rejects(f.run(), (error: Error) => {
        assert.match(error.message, /No entrypoint/);
        assert.match(error.message, lost ? /Connection lost/ : /Rename blocked/);
        assert.ok(error.message.includes(original.slice(0, 12)));
        assert.ok(error.message.includes(staged.slice(0, 12)));
        return true;
      });
      assert.equal(f.steps.at(-1), phase);
      assert.equal(f.steps.filter((step) => step === phase).length, 1);
      assert.equal(f.names.get(original), phase === 'restore' && lost ? 'saved' : backup);
      assert.deepEqual([f.removed, f.actions], [[], []]);
    }
  }
});
