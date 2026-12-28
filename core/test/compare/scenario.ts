/**
 * The requests that go to both sides, in the same order. Only the names are different in each run.
 * Every answer that a client looks at is kept under a name.
 */

import type { Connection } from '../../../extension/api-client/src/index.ts';

const IMAGE = 'alpine:3.20.5';
/** Small, and used by nothing else. The scenario pulls it and removes it again. */
export const PULLED_IMAGE = 'busybox:1.36.1-uclibc';

export interface Recording {
  /** Lists and details, at different moments. */
  answers: Record<string, unknown>;
  /** The first event of each kind for each object. */
  events: Record<string, unknown>;
  /** What happened to the containers, in order. Without health checks, because their number varies. */
  order: Record<string, string[]>;
  /** The status of each answer, for example `409`. */
  statuses: Record<string, number>;
}

const second = 1_000_000_000;
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function record(connection: Connection, prefix: string): Promise<Recording> {
  const recording: Recording = { answers: {}, events: {}, order: {}, statuses: {} };
  const name = (short: string) => `${prefix}${short}`;
  const filter = (filters: object) => encodeURIComponent(JSON.stringify(filters));

  async function send(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object, more: object = {}) {
    return connection.request({ method, path: `/v1.45${path}`, body: body && JSON.stringify(body), headers: body && { 'content-type': 'application/json' }, ...more });
  }
  async function call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) {
    const { status, body: stream } = await send(method, path, body);
    const text = await new Response(stream as ReadableStream<Uint8Array<ArrayBuffer>>).text();
    return { status, value: text.startsWith('{') || text.startsWith('[') ? tryJson(text) : text };
  }
  /** For requests that have to work. */
  async function ok(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) {
    const { status, value } = await call(method, path, body);
    if (status >= 400) throw new Error(`${method} ${path}: ${status} ${JSON.stringify(value)}`);
    return value;
  }
  const keep = async (label: string, path: string) => void (recording.answers[label] = await ok('GET', path));
  const refused = async (label: string, ...request: Parameters<typeof call>) => void (recording.statuses[label] = (await call(...request)).status);
  /** Looks at a container in a list and at its details. */
  async function look(container: string, moment: string) {
    await keep(`${container}, ${moment}: list`, `/containers/json?all=1&filters=${filter({ name: [`^/${name(container)}$`] })}`);
    await keep(`${container}, ${moment}: details`, `/containers/${name(container)}/json`);
  }
  const create = (container: string, options: object) => ok('POST', `/containers/create?name=${name(container)}`, { Image: IMAGE, ...options });
  const act = (container: string, action: string) => ok('POST', `/containers/${name(container)}/${action}`);
  async function until(what: string, check: () => Promise<boolean>) {
    for (const end = Date.now() + 20_000; !(await check()); await sleep(50)) if (Date.now() > end) throw new Error(`Timed out: ${what}`);
  }
  const state = async (container: string) => (await ok('GET', `/containers/${name(container)}/json`)).State;

  const abort = new AbortController();
  const events = await send('GET', '/events', undefined, { signal: abort.signal });
  const all: any[] = [];
  const listening = (async () => {
    let rest = '';
    for await (const data of events.body) {
      const lines = (rest + Buffer.from(data)).split('\n');
      rest = lines.pop()!;
      all.push(...lines.map((line) => JSON.parse(line)));
    }
  })().catch(() => {});

  try {
    // --- Networks and volumes
    await ok('POST', '/networks/create', { Name: name('net'), Labels: { color: 'blue' } });
    await ok('POST', '/volumes/create', { Name: name('data'), Labels: { color: 'red' } });
    await keep('network: list', `/networks?filters=${filter({ name: [name('net')] })}`);
    await keep('network: details', `/networks/${name('net')}`);
    await keep('volume: list', `/volumes?filters=${filter({ name: [name('data')] })}`);
    await keep('volume: details', `/volumes/${name('data')}`);

    // --- A container with as many options as possible
    await create('full', {
      Cmd: ['sh', '-c', 'trap "exit 5" TERM; echo hi; while true; do sleep 0.1; done'],
      Env: ['COLOR=red'], Labels: { app: 'shop' }, User: 'root', WorkingDir: '/tmp', Hostname: 'shop', Domainname: 'example.org',
      ExposedPorts: { '80/tcp': {}, '81/udp': {} }, StopSignal: 'SIGTERM', StopTimeout: 5,
      Healthcheck: { Test: ['CMD-SHELL', 'echo checked'], Interval: second / 2, Timeout: 5 * second, Retries: 2 },
      HostConfig: {
        NetworkMode: name('net'), Binds: [`${name('data')}:/data:ro`], Tmpfs: { '/run': 'size=1m' },
        Mounts: [{ Type: 'tmpfs', Target: '/scratch', TmpfsOptions: { SizeBytes: 1 << 20 } }, { Type: 'volume', Target: '/own' }],
        PortBindings: { '80/tcp': [{ HostPort: '' }] }, ExtraHosts: ['db:10.0.0.5'],
        Memory: 64 << 20, NanoCpus: second / 2, RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
      },
      NetworkingConfig: { EndpointsConfig: { [name('net')]: { Aliases: ['www'] } } },
    });
    await look('full', 'created');
    await act('full', 'start');
    await until('healthy', async () => (await state('full')).Health.Status === 'healthy');
    await look('full', 'running');
    await keep('network with a container: details', `/networks/${name('net')}`);

    const { Id: exec } = await ok('POST', `/containers/${name('full')}/exec`, { Cmd: ['sh', '-c', 'exit 4'], AttachStdout: true, AttachStderr: true });
    await keep('exec, created: details', `/exec/${exec}/json`);
    await ok('POST', `/exec/${exec}/start`, { Detach: true });
    await until('the end of exec', async () => (await ok('GET', `/exec/${exec}/json`)).ExitCode !== null);
    await keep('exec, finished: details', `/exec/${exec}/json`);

    await refused('remove a running container', 'DELETE', `/containers/${name('full')}`);
    await refused('remove a network in use', 'DELETE', `/networks/${name('net')}`);
    await refused('remove a volume in use', 'DELETE', `/volumes/${name('data')}`);
    await refused('start a running container', 'POST', `/containers/${name('full')}/start`);
    await ok('POST', `/containers/${name('full')}/stop`);
    await look('full', 'stopped');
    await refused('stop a stopped container', 'POST', `/containers/${name('full')}/stop`);
    await refused('kill a stopped container', 'POST', `/containers/${name('full')}/kill`);
    await refused('exec in a stopped container', 'POST', `/containers/${name('full')}/exec`, { Cmd: ['true'] });
    await act('full', 'restart');
    await act('full', 'kill');
    await ok('DELETE', `/containers/${name('full')}?v=1`);

    // --- A container without any options
    await create('plain', { Cmd: ['sleep', '1'] });
    await look('plain', 'created');
    await act('plain', 'start');
    await look('plain', 'running');
    await act('plain', 'wait');
    // Docker's /wait can return a moment before /containers/json reflects "exited".
    await until('plain exited in list', async () => (await ok('GET', `/containers/json?all=1&filters=${filter({ name: [`^/${name('plain')}$`] })}`))[0]?.State === 'exited');
    await look('plain', 'exited');

    // --- One that fails again and again, and one that does not even start
    await create('flaky', { Cmd: ['sh', '-c', 'sleep 0.5; exit 3'], HostConfig: { RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 1 } } });
    await act('flaky', 'start');
    await until('the last try', async () => (await state('flaky')).Status === 'exited');
    await look('flaky', 'given up');
    await create('broken', { Cmd: ['nosuch'] });
    await refused('start a program that does not exist', 'POST', `/containers/${name('broken')}/start`);
    await look('broken', 'not started');

    // --- One with a terminal, which removes itself
    await create('screen', { Cmd: ['sh'], Tty: true, OpenStdin: true, HostConfig: { AutoRemove: true } });
    const session = await send('POST', `/containers/${name('screen')}/attach?stream=1&stdin=1&stdout=1`, undefined, { upgrade: true });
    await act('screen', 'start');
    await ok('POST', `/containers/${name('screen')}/resize?h=25&w=90`);
    await look('screen', 'running');
    const gone = act('screen', 'wait?condition=removed');
    const input = session.input!.getWriter();
    await input.write(new TextEncoder().encode('exit 6\n'));
    recording.answers['wait'] = await gone;
    await new Response(session.body as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer();

    // --- Images
    await refused('details of an image that is not there', 'GET', `/images/${PULLED_IMAGE}/json`);
    await ok('POST', `/images/create?fromImage=${PULLED_IMAGE.replace(':', '&tag=')}`);
    await keep('image: list', `/images/json?filters=${filter({ reference: [PULLED_IMAGE] })}`);
    await keep('image: details', `/images/${PULLED_IMAGE}/json`);
    await keep('image with other settings: details', `/images/${IMAGE}/json`);
    recording.answers['image: removed'] = await ok('DELETE', `/images/${PULLED_IMAGE}`);

    // --- Mistakes
    const make = (options: object, more = '') => ['POST', `/containers/create?name=${name('bad')}${more}`, { Image: IMAGE, ...options }] as const;
    await refused('details of a container that does not exist', 'GET', `/containers/${name('nothing')}/json`);
    await refused('details of a network that does not exist', 'GET', `/networks/${name('nothing')}`);
    await refused('details of a volume that does not exist', 'GET', `/volumes/${name('nothing')}`);
    await refused('a name that is taken', 'POST', `/containers/create?name=${name('plain')}`, { Image: IMAGE });
    await refused('a name that is not allowed', 'POST', '/containers/create?name=a%20b', { Image: IMAGE });
    await refused('an image that does not exist', ...make({ Image: 'cauldron-core-nothing:1' }));
    await refused('an image for another architecture', ...make({}, '&platform=linux/arm64'));
    await refused('a network that does not exist', ...make({ HostConfig: { NetworkMode: name('nothing') } }));
    await refused('an option of the wrong type', ...make({ Tty: 'yes' }));
    await refused('too little memory', ...make({ HostConfig: { Memory: 1000 } }));
    await refused('too many CPUs', ...make({ HostConfig: { NanoCpus: 999 * second } }));
    await refused('a health check that is too fast', ...make({ Healthcheck: { Test: ['CMD', 'true'], Interval: 5 } }));
    await refused('an unknown restart policy', ...make({ HostConfig: { RestartPolicy: { Name: 'sometimes' } } }));
    await refused('two mounts at one place', ...make({ HostConfig: { Binds: [`${name('data')}:/x`], Mounts: [{ Type: 'tmpfs', Target: '/x' }] } }));
    await refused('an unknown stop signal', ...make({ StopSignal: 'FOO' }));
    await refused('a network name that is taken', 'POST', '/networks/create', { Name: name('net') });
    await refused('an unknown filter', 'GET', `/containers/json?filters=${filter({ foo: ['x'] })}`);
    await refused('an unknown state in a filter', 'GET', `/containers/json?filters=${filter({ status: ['x'] })}`);
    await refused('logs of no stream', 'GET', `/containers/${name('plain')}/logs`);
    await refused('an unknown condition', 'POST', `/containers/${name('plain')}/wait?condition=foo`);

    for (const container of ['plain', 'flaky', 'broken']) await ok('DELETE', `/containers/${name(container)}`);
    await ok('DELETE', `/networks/${name('net')}`);
    await ok('DELETE', `/volumes/${name('data')}`);
    // Docker sends some events a moment later.
    await sleep(500);
  } finally {
    abort.abort();
    await listening;
    await cleanUp(call, prefix);
  }
  sortEvents(all, prefix, recording);
  return recording;
}

function tryJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Removes what is left if something went wrong. It only touches names with this run's prefix. */
async function cleanUp(call: (method: 'GET' | 'DELETE', path: string) => Promise<{ value: any }>, prefix: string): Promise<void> {
  const { value: containers } = await call('GET', '/containers/json?all=1');
  for (const { Id, Names } of containers) if (Names?.some((name: string) => name.startsWith(`/${prefix}`))) await call('DELETE', `/containers/${Id}?force=1&v=1`);
  const { value: networks } = await call('GET', '/networks');
  for (const { Id, Name } of networks) if (Name.startsWith(prefix)) await call('DELETE', `/networks/${Id}`);
  const { value: volumes } = await call('GET', '/volumes');
  for (const { Name } of volumes.Volumes ?? []) if (Name.startsWith(prefix)) await call('DELETE', `/volumes/${Name}`);
}

/** Sorts the events by the object that they are about. */
function sortEvents(all: any[], prefix: string, recording: Recording): void {
  for (const event of all) {
    const { Type, Action, Actor: { ID, Attributes } } = event;
    const about: string = Type === 'volume' ? ID : Type === 'image' ? (Attributes.name.includes('busybox') || ID.includes('busybox') || Action !== 'pull' ? PULLED_IMAGE : '') : Attributes.name;
    // Other things can happen in Docker at the same time.
    const isAnonymous = Type === 'volume' && /^[0-9a-f]{64}$/.test(ID);
    if (Type !== 'image' && !isAnonymous && !about?.startsWith(prefix)) continue;
    const short = isAnonymous ? 'anonymous' : about.replace(prefix, '');
    const key = `${Type} ${short}: ${Action}`;
    recording.events[key] ??= event;
    const isHealth = Action.startsWith('health_status') || Attributes.execID !== undefined;
    if (Type === 'container' && !isHealth) (recording.order[short] ??= []).push(Action);
  }
}
