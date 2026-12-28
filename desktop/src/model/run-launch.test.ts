import { ApiError, DockerClient, jsonResponse, type CauldronClient, type ContainerDetails, type RunOrder } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Action } from '../protocol.ts';
import { runPull, withTag } from './pull.ts';
import { withRunDefaults } from './run-defaults.ts';
import { launch, submitRun, type StartPlan } from './run-launch.ts';
import { commandText, formOptions, fromCommand, fromContainer, runDraft } from './run-options.ts';
import { planOf, planOfCommand, type Around } from './run-plan.ts';

const around: Around = { containers: [], details: new Map(), runs: [], volumes: [], asked: {} };
const id = 'abcd1234abcd';
const quick = () => withRunDefaults(planOf('alpine', { name: 'alpine', config: {} }, around), {
  variables: [], bindings: [{ source: '/root/colors', target: '~/colors', readOnly: true }],
});

function fixture(local = true, failPull = false) {
  const actions: Action[] = [];
  const orders: RunOrder[] = [];
  const requests: Parameters<DockerClient['containers']['create']>[0][] = [];
  const pulls: [string, string | undefined][] = [];
  const started: string[] = [];
  const removed: unknown[] = [];
  const names = new Map([['old', 'saved']]);
  const docker = {
    images: {
      async inspect() {
        if (!local) throw new ApiError(404, 'No such image');
      },
      async *pull(image: string, { platform }: { platform?: string }) {
        pulls.push([image, platform]);
        if (failPull) throw new ApiError(500, 'Pull failed');
        local = true;
      },
    },
    containers: {
      async create(request: typeof requests[number]) {
        if (!local) throw new ApiError(404, 'No such image');
        requests.push(request);
        names.set(id, request.name ?? 'alpine');
        return { Id: id, Warnings: [] };
      },
      async start(container: string) { started.push(container); },
      async inspect(container: string) {
        assert.ok(container === id || container === 'old');
        return { Id: container, Name: '/' + names.get(container), HostConfig: {}, State: { Status: 'created', Running: false } };
      },
      async rename(container: string, name: string) { names.set(container, name); },
      async remove(...args: unknown[]) { removed.push(args); },
    },
  } as unknown as DockerClient;
  const cauldron = { runs: { async start(order: RunOrder) { orders.push(order); } } } as unknown as CauldronClient;
  const host = { do: (action: Action) => actions.push(action) };
  const clients = { docker, cauldron, host, lookAround: async () => around };
  const run = (command: string) => launch(clients, planOfCommand(command, around), command);
  return { clients, run, actions, orders, requests, pulls, started, removed, names };
}

function form({ clients }: ReturnType<typeof fixture>, runs = true) {
  const { docker, host } = clients;
  return {
    docker, host, local: true,
    async startPull(image: string, platform?: string) {
      await runPull(docker, withTag(image), { platform, signal: new AbortController().signal }, () => {});
      return true;
    },
    onRun: runs ? async (_image: string, plan: StartPlan) => { await launch(clients, plan); } : undefined,
  };
}

test('a failed refresh leaves the original container even with a cached image', async () => {
  for (const runs of [true, false]) {
    const f = fixture(true, true);
    const options = formOptions('docker run -d --name saved --pull=always --platform linux/arm64 -e COLOR=blue alpine sh');
    await assert.rejects(submitRun({ ...form(f, runs), replace: 'old' }, options, []), /Pull failed/);
    assert.deepEqual(f.pulls, [['alpine:latest', 'linux/arm64']]);
    assert.deepEqual([f.removed, f.requests, f.started, f.orders, f.actions], [[], [], [], [], []]);
  }
});

test('Replace checks image availability again even if a stale view says it is local', async () => {
  for (const runs of [true, false]) {
    for (const flag of ['', '--pull=missing', '--pull=never']) {
      const f = fixture(false, true);
      const options = formOptions(`docker run -d ${flag} --name saved alpine`);
      const never = flag === '--pull=never';
      await assert.rejects(submitRun({ ...form(f, runs), replace: 'old' }, options, []), never ? /No such image/ : /Pull failed/);
      assert.equal(f.pulls.length, never ? 0 : 1);
      assert.deepEqual([f.removed, f.requests, f.started, f.orders, f.actions], [[], [], [], [], []]);
    }
  }
});

/** The tag exists, but only for arm64. A pull can either update it or leave the wrong image there. */
function cachedArm64(update = false) {
  const f = fixture();
  const checks: unknown[] = [];
  const architecture = () => update && f.pulls.length ? 'amd64' : 'arm64';
  const docker = new DockerClient({
    async request({ method, path }) {
      assert.equal(method, 'GET');
      const url = new URL(path, 'http://engine');
      assert.match(url.pathname, /\/images\/alpine\/json$/);
      const wanted = JSON.parse(url.searchParams.get('platform') ?? 'null');
      checks.push(wanted);
      if (wanted && wanted.architecture !== architecture()) return jsonResponse(404, { message: 'No image for platform' });
      return jsonResponse(200, { Os: 'linux', Architecture: architecture() });
    },
  });
  f.clients.docker.images.inspect = docker.images.inspect.bind(docker.images);
  const create = f.clients.docker.containers.create;
  f.clients.docker.containers.create = async (request) => {
    if (request.platform !== 'linux/' + architecture()) throw new ApiError(404, 'Cannot create for platform');
    return create(request);
  };
  return { ...f, checks };
}

test('Replace with --pull=never keeps the original when only another platform is cached', async () => {
  for (const runs of [true, false]) {
    const f = cachedArm64();
    const options = formOptions('docker run -d --name saved --pull=never --platform linux/amd64 alpine');
    await assert.rejects(submitRun({ ...form(f, runs), replace: 'old' }, options, []), { status: 404 });
    assert.deepEqual([f.removed, f.pulls, f.requests, f.started, f.orders, f.actions], [[], [], [], [], [], []]);
    assert.deepEqual(f.checks, [{ os: 'linux', architecture: 'amd64' }]);
  }
});

test('Replace pulls a missing platform once and verifies the platform after every pull', async () => {
  for (const runs of [true, false]) {
    for (const flag of ['', '--pull=missing', '--pull=always']) {
      for (const updated of [false, true]) {
        const f = cachedArm64(updated);
        const options = formOptions(`docker run -d --name saved ${flag} --platform linux/amd64 alpine`);
        const result = submitRun({ ...form(f, runs), replace: 'old' }, options, []);
        if (updated) await result;
        else await assert.rejects(result, { status: 404 });
        assert.deepEqual(f.removed, []);
        assert.equal(f.names.get('old'), updated ? 'saved-old-old' : 'saved');
        assert.equal(f.names.get(id), updated ? 'saved' : undefined);
        assert.deepEqual(f.pulls, [['alpine:latest', 'linux/amd64']]);
        const wanted = { os: 'linux', architecture: 'amd64' };
        assert.deepEqual(f.checks, flag === '--pull=always' ? [wanted] : [wanted, wanted]);
        assert.equal(f.orders.length + f.requests.length, Number(updated));
        if (!updated) assert.deepEqual([f.started, f.actions], [[], []]);
      }
    }
  }
});

test('image inspection checks platforms even when the server ignores the query', async () => {
  const signal = new AbortController().signal;
  const checks: unknown[] = [];
  const docker = new DockerClient({
    async request(request) {
      assert.equal(request.signal, signal);
      const url = new URL(request.path, 'http://engine');
      checks.push(JSON.parse(url.searchParams.get('platform') ?? 'null'));
      return jsonResponse(200, { Os: 'linux', Architecture: 'arm64' });
    },
  });
  await docker.images.inspect('alpine', { signal });
  await docker.images.inspect('alpine', { signal, platform: 'arm64' });
  await docker.images.inspect('alpine', { signal, platform: 'linux/arm64/v8' });
  assert.deepEqual(checks, [null, { os: 'linux', architecture: 'arm64' }, { os: 'linux', architecture: 'arm64', variant: 'v8' }]);
  for (const platform of ['linux/amd64', 'linux/arm64/v9', 'windows/arm64']) {
    await assert.rejects(docker.images.inspect('alpine', { signal, platform }), { status: 404 });
  }
  await assert.rejects(docker.images.inspect('alpine', { signal, platform: 'linux/arm64/v8/other' }), { status: 400 });
});

test('a successful pull reply cannot replace the original if the image is still missing', async () => {
  for (const runs of [true, false]) {
    const f = fixture(false);
    const options = formOptions('docker create --name saved --pull=always alpine sh');
    const startPull = async () => true;
    await assert.rejects(submitRun({ ...form(f, runs), replace: 'old', startPull }, options, []), /No such image/);
    assert.deepEqual([f.removed, f.requests, f.started, f.orders, f.actions], [[], [], [], [], []]);
  }
});

test('a cancelled refresh does nothing and a completed refresh runs just once before replacement', async () => {
  for (const done of [false, true]) {
    const f = fixture();
    const submit = form(f);
    let attempts = 0;
    const startPull = async (image: string, platform?: string) => {
      attempts++;
      assert.deepEqual(f.removed, []);
      assert.equal(f.names.get('old'), 'saved');
      assert.deepEqual(f.requests, []);
      return done && await submit.startPull(image, platform);
    };
    const options = formOptions('docker run -dit --name saved --pull=always -e COLOR=blue alpine sh');
    await submitRun({ ...submit, replace: 'old', startPull }, options, []);
    assert.equal(attempts, 1);
    assert.equal(f.pulls.length, Number(done));
    assert.deepEqual(f.removed, []);
    assert.equal(f.names.get('old'), done ? 'saved-old-old' : 'saved');
    assert.equal(f.names.get(id), done ? 'saved' : undefined);
    assert.equal(f.requests.length, Number(done));
    assert.deepEqual(f.started, done ? [id] : []);
    assert.deepEqual(f.actions.map(({ action }) => action), done ? ['notify', 'open', 'close'] : []);
    assert.equal(options.pull, 'always');
  }
});

test('Run with Options and saved drafts retain the command restart policy', async () => {
  const text = 'docker run -dit --restart=no -e COLOR=blue alpine sh';
  const options = formOptions(text);
  const saved = JSON.stringify(runDraft(options));
  assert.ok(!saved.includes('docker run'));
  for (const draft of [options, formOptions('alpine', JSON.parse(saved)), formOptions(text, fromCommand(text))]) {
    const f = fixture();
    await submitRun(form(f), draft, []);
    assert.equal(f.orders.length, 1);
    assert.equal(f.orders[0]!.comesBack, undefined);
    assert.deepEqual(f.orders[0]!.settings.Env, ['COLOR=blue']);
    assert.deepEqual(f.actions, []);
  }
  const plain = fixture();
  await submitRun(form(plain), formOptions('alpine'), []);
  assert.equal(plain.orders[0]!.comesBack, true);
});

test('create leaves a stopped container with and without variables, even with a published port', async () => {
  for (const flags of ['-e COLOR=blue', '', '-it -p 8080:80 -e COLOR=blue']) {
    const f = fixture();
    const name = await f.run(`docker create --name saved ${flags} alpine echo hello`);
    assert.deepEqual([f.actions, f.started, f.orders], [[], [], []]);
    assert.equal(name, 'saved');
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]!.name, 'saved');
    assert.deepEqual(f.requests[0]!.Cmd, ['echo', 'hello']);
    assert.deepEqual(f.requests[0]!.Env, flags ? ['COLOR=blue'] : undefined);
  }
});

for (const flags of ['-di', '-dt', '-dit', '-i', '-t', '-it']) {
  test(`Duplicate keeps the launch mode of an inspected ${flags} container`, async () => {
    const detached = flags.includes('d');
    const OpenStdin = flags.includes('i');
    const Tty = flags.includes('t');
    const attach = { AttachStdin: !detached && OpenStdin, AttachStdout: !detached, AttachStderr: !detached };
    const Config = { Image: 'alpine', Env: ['COLOR=blue'], OpenStdin, Tty, StdinOnce: !detached && OpenStdin, ...attach };
    const details = { Id: 'old', Name: '/saved', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
    const options = fromContainer(details, undefined);
    const f = fixture();
    await submitRun(form(f), { ...options, name: 'copy' }, []);
    assert.equal(commandText(options), `cauldron run ${flags} --name saved -e COLOR=blue alpine`);
    assert.deepEqual(f.actions, detached ? [] : [{ action: 'type', command: 'cauldron start ' + (OpenStdin ? '-ai ' : '-a ') + id, runs: true }]);
    assert.deepEqual([f.orders.length, f.requests.length], detached ? [1, 0] : [0, 1]);
    const request = detached ? f.orders[0]!.settings : f.requests[0]!;
    assert.deepEqual([!!request.OpenStdin, !!request.Tty], [OpenStdin, Tty]);
    assert.deepEqual([request.AttachStdin, request.AttachStdout, request.AttachStderr], [attach.AttachStdin, attach.AttachStdout, attach.AttachStderr]);
    assert.equal(request.StdinOnce, Config.StdinOnce);
    if (detached) {
      const replacement = fixture();
      await submitRun({ ...form(replacement), replace: 'old' }, options, []);
      assert.deepEqual(replacement.started, [id]);
      assert.equal(replacement.requests[0]!.StdinOnce, false);
      assert.deepEqual(replacement.actions.map(({ action }) => action), ['notify', 'open', 'close']);
    }
  });
}

test('an API launch sends stdin EOF for a foreground pipe', async () => {
  const f = fixture();
  await f.run('docker run -i -e COLOR=blue alpine cat');
  const request = f.requests[0]!;
  assert.deepEqual(request.Cmd, ['cat']);
  assert.deepEqual(request.Env, ['COLOR=blue']);
  assert.deepEqual([request.OpenStdin, !!request.Tty, request.AttachStdin, request.StdinOnce], [true, false, true, true]);
  assert.deepEqual(f.actions, [{ action: 'type', command: 'cauldron start -ai ' + id, runs: true }]);
});

test('Duplicate honors the inspected stdin lifetime even without variables', async () => {
  const Config = { Image: 'alpine', Cmd: ['cat'], OpenStdin: true, StdinOnce: false, AttachStdin: true, AttachStdout: true, AttachStderr: true };
  const details = { Id: 'old', Name: '/saved', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
  const f = fixture();
  await submitRun(form(f), fromContainer(details, undefined), []);
  assert.equal(f.requests[0]?.StdinOnce, false);
  assert.deepEqual(f.actions, [{ action: 'type', command: 'cauldron start -ai ' + id, runs: true }]);
});

test('a name edit keeps API-only stream settings out of the command editor', async () => {
  const Config = { Image: 'alpine', Cmd: ['cat'], OpenStdin: true, StdinOnce: false, AttachStdin: true, AttachStdout: true, AttachStderr: true };
  const details = { Id: 'old', Name: '/saved', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
  const options = fromContainer(details, undefined);
  assert.equal(commandText(options, 80), undefined);
  const edited = { ...options, name: 'renamed' };
  assert.equal(commandText(edited, 80), undefined);
  const f = fixture();
  await submitRun(form(f), edited, []);
  assert.deepEqual([f.requests[0]!.name, f.requests[0]!.StdinOnce], ['renamed', false]);
  assert.deepEqual(f.actions, [{ action: 'type', command: 'cauldron start -ai ' + id, runs: true }]);
});

test('selective attachment uses run and refuses a start that would add stdout', async () => {
  const Config = { Image: 'alpine', OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: false, AttachStderr: true };
  const details = { Id: 'old', Name: '/saved', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
  const options = fromContainer(details, undefined);
  const direct = fixture();
  await submitRun(form(direct), options, []);
  assert.deepEqual(direct.actions, [{ action: 'type', command: 'cauldron run -i -a stderr --name saved alpine', runs: true }]);
  for (const replace of [undefined, 'old']) {
    const f = fixture();
    await assert.rejects(submitRun({ ...form(f), replace }, { ...options, environment: [{ name: 'COLOR', value: 'blue' }] }, []), /--attach/);
    assert.deepEqual([f.actions, f.requests, f.orders, f.removed], [[], [], [], []]);
    assert.equal(f.names.get('old'), 'saved');
  }
});

test('detach does not attach a terminal, but keeps tty and stdin open', async () => {
  for (const flags of ['-dit -e COLOR=blue', '-itd', '--detach=true -it', '-it --detach']) {
    const f = fixture();
    const name = await f.run(`docker run ${flags} alpine sh`);
    assert.deepEqual(f.actions, []);
    assert.equal(name, 'alpine');
    assert.equal(f.orders.length, 1);
    const { settings, comesBack } = f.orders[0]!;
    assert.deepEqual([settings.Tty, settings.OpenStdin, comesBack], [true, true, undefined]);
    assert.deepEqual(settings.Env, flags.includes('COLOR') ? ['COLOR=blue'] : undefined);
  }
});

test('foreground commands only put the ID in history when a variable or Home file is present', async () => {
  const plain = fixture();
  await plain.run('$ sudo docker run --rm alpine echo hello');
  assert.deepEqual(plain.actions, [{ action: 'type', command: 'docker run --rm alpine echo hello', runs: true }]);
  const home = fixture();
  await launch(home.clients, quick());
  assert.deepEqual(home.requests[0]!.Labels, { 'cauldron.files': '[{"name":"/root/colors","to":"~/colors","write":false}]' });
  assert.deepEqual(home.actions, [{ action: 'type', command: 'cauldron start -ai ' + id, runs: true }]);
  for (const flags of ['', '-i', '-t', '-it', '-d --detach=false', '-d=false', '--detach=0']) {
    const f = fixture();
    await f.run(`docker run ${flags} --rm -e COLOR=blue alpine echo -d hello`);
    const input = flags.includes('i');
    const tty = flags === '-t' || flags === '-it';
    assert.deepEqual(f.actions, [{ action: 'type', command: 'cauldron start ' + (input ? '-ai ' : '-a ') + id, runs: true }]);
    const request = f.requests[0]!;
    assert.deepEqual([!!request.OpenStdin, !!request.Tty, request.HostConfig?.AutoRemove], [input, tty, true]);
    assert.deepEqual(request.Env, ['COLOR=blue']);
    assert.deepEqual(request.Cmd, ['echo', '-d', 'hello']);
  }
});

test('--pull=never fails locally when the image is absent, including for detached commands', async () => {
  for (const verb of ['run', 'run -d', 'create']) {
    const f = fixture(false);
    await assert.rejects(f.run(`docker ${verb} --pull=never -e COLOR=blue absent-fixture echo hello`), /No such image/);
    assert.deepEqual([f.pulls, f.requests, f.actions, f.started, f.orders], [[], [], [], [], []]);
  }
});

test('always pulls even a local image and missing pulls only an absent one', async () => {
  for (const [policy, local] of [['always', true], ['missing', true], ['missing', false], ['never', true]] as const) {
    const f = fixture(local);
    await f.run(`docker run --pull ${policy} --platform linux/arm64 -e COLOR=blue alpine echo hello`);
    assert.deepEqual(f.pulls, policy === 'always' || !local ? [['alpine:latest', 'linux/arm64']] : []);
    assert.deepEqual(f.actions, [{ action: 'type', command: 'cauldron start -a ' + id, runs: true }]);
  }
});

test('a detached run with an explicit pull policy does not delegate another pull', async () => {
  for (const policy of ['always', 'never']) {
    const f = fixture();
    assert.equal(await f.run(`docker run -dit --pull=${policy} -e COLOR=blue alpine sh`), 'alpine');
    assert.deepEqual(f.pulls, policy === 'always' ? [['alpine:latest', undefined]] : []);
    assert.deepEqual([f.actions, f.orders, f.started], [[], [], [id]]);
    assert.deepEqual(f.requests[0]!.Env, ['COLOR=blue']);
  }
});

test('the launch verb, terminal flags and pull policy survive command edits', () => {
  for (const text of ['cauldron create --pull never alpine', 'cauldron run -dit --pull always alpine', 'cauldron run -t alpine', 'cauldron run --pull never -e COLOR=blue alpine echo hello']) {
    assert.equal(commandText(fromCommand(text)), text);
  }
  assert.throws(() => fromCommand('docker run --pull=sometimes -e COLOR=blue alpine'), /pull/);
  assert.throws(() => fromCommand('docker run --detach=invalid alpine'), /detach/);
});

test('cancel during create removes only the new unstarted container without force', async () => {
  for (const state of ['created', 'running', 'starting', 'exited', 'unknown', 'missing', 'conflict']) {
    const f = fixture();
    const stopped = new AbortController();
    const creating = Promise.withResolvers<void>();
    const created = Promise.withResolvers<{ Id: string; Warnings: string[] }>();
    const { containers } = f.clients.docker;
    containers.create = () => { creating.resolve(); return created.promise; };
    const inspect = containers.inspect;
    containers.inspect = async (container) => {
      if (state === 'unknown') throw new ApiError(500, 'Inspection failed');
      if (state === 'missing') throw new ApiError(404, 'Already removed');
      const details = await inspect(container);
      if (state === 'starting') details.State.Doing = 'starting';
      if (state === 'running' || state === 'exited') details.State.Status = state;
      return details;
    };
    if (state === 'conflict') containers.remove = async (...args) => {
      f.removed.push(args);
      throw new ApiError(409, 'Now running');
    };
    const pending = launch(f.clients, quick(), undefined, stopped.signal);
    await creating.promise;
    stopped.abort();
    created.resolve({ Id: id, Warnings: [] });
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual([f.started, f.orders], [[], []]);
    assert.deepEqual(f.removed, state === 'created' || state === 'conflict' ? [[id]] : []);
    assert.deepEqual(f.actions.map(({ action }) => action), state === 'created' || state === 'missing' ? [] : ['notify']);
  }
});

test('a canceled run never deletes a container that started before the reply', async () => {
  const f = fixture();
  const stopped = new AbortController();
  const text = 'docker run -d --pull never -e COLOR=blue alpine sh';
  f.clients.docker.containers.start = async (container) => {
    assert.equal(container, id);
    stopped.abort();
  };
  await launch(f.clients, planOfCommand(text, around), text, stopped.signal);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.actions, [{ action: 'notify', kind: 'info', text: `Container ${id} started.` }]);
});

test('a lost create reply after cancellation reports uncertainty without guessing an ID', async () => {
  const f = fixture();
  const stopped = new AbortController();
  f.clients.docker.containers.create = async () => {
    stopped.abort();
    throw new Error('Connection lost');
  };
  await assert.rejects(launch(f.clients, quick(), undefined, stopped.signal), /Connection lost/);
  assert.deepEqual([f.removed, f.started, f.orders], [[], [], []]);
  assert.deepEqual(f.actions, [{ action: 'notify', kind: 'error', text: 'Cannot confirm container creation.' }]);
});
