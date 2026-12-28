// The safety rules in docs/docker-api.md, one suite for each. Docker is a stand-in here,
// so that these tests can try every way to break a rule without any danger.

import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { ApiError, DockerClient, type ApiRequest, type ApiResponse, type CreateContainerOptions } from '@cauldron/api-client';
import { routes, Rules } from '../src/index.ts';
import { FakeDocker } from './fake-docker.ts';

function setUp() {
  const fake = new FakeDocker();
  const rules = new Rules(fake);
  return { fake, rules, docker: new DockerClient(rules), send: (method: string, path: string, body?: unknown) => rules.request({ method: method as ApiRequest['method'], path, body: body === undefined ? undefined : JSON.stringify(body) }) };
}

const textOf = (response: ApiResponse) => new Response(response.body as BodyInit).text();
const messageOf = async (response: ApiResponse) => JSON.parse(await textOf(response)).message as string;

suite('only the endpoints of the first version, and a few that only read', () => {
  test('are offered, and all of them are', () => {
    // From the table in docs/docker-api.md.
    const documented = `
      GET /_ping, HEAD /_ping, GET /version, GET /info, GET /events,
      GET /containers/json, POST /containers/create, GET /containers/:container/json, POST /containers/:container/start,
      POST /containers/:container/stop, POST /containers/:container/restart, POST /containers/:container/kill,
      POST /containers/:container/wait, POST /containers/:container/attach, GET /containers/:container/logs,
      POST /containers/:container/resize, DELETE /containers/:container, GET /containers/:container/stats, GET /containers/:container/top,
      POST /containers/:container/exec, POST /exec/:exec/start, POST /exec/:exec/resize, GET /exec/:exec/json,
      GET /images/json, POST /images/create, GET /images/:image/json, DELETE /images/:image, GET /images/search, GET /images/:image/history,
      GET /networks, POST /networks/create, GET /networks/:network, DELETE /networks/:network,
      GET /volumes, POST /volumes/create, GET /volumes/:volume, DELETE /volumes/:volume`;
    assert.deepEqual(routes.map(({ method, path }) => `${method} ${path}`).sort(), documented.split(',').map((line) => line.trim()).sort());
  });

  // Every other endpoint in version 1.45 of Docker's API.
  const others = `
    POST /auth, GET /system/df, POST /build, POST /build/prune, POST /commit, POST /session, GET /distribution/app/json,
    GET /containers/ID/changes, GET /containers/ID/export, POST /containers/ID/update,
    POST /containers/ID/rename, POST /containers/ID/pause, POST /containers/ID/unpause, GET /containers/ID/attach/ws,
    HEAD /containers/ID/archive, GET /containers/ID/archive, PUT /containers/ID/archive, POST /containers/prune,
    POST /images/app/push, POST /images/app/tag, POST /images/prune,
    GET /images/app/get, GET /images/get, POST /images/load,
    POST /networks/ID/connect, POST /networks/ID/disconnect, POST /networks/prune,
    PUT /volumes/our-volume, POST /volumes/prune,
    GET /swarm, POST /swarm/init, POST /swarm/join, POST /swarm/leave, POST /swarm/update, GET /swarm/unlockkey, POST /swarm/unlock,
    GET /nodes, GET /nodes/ID, DELETE /nodes/ID, POST /nodes/ID/update,
    GET /services, POST /services/create, GET /services/ID, DELETE /services/ID, POST /services/ID/update, GET /services/ID/logs,
    GET /tasks, GET /tasks/ID, GET /tasks/ID/logs,
    GET /secrets, POST /secrets/create, GET /secrets/ID, DELETE /secrets/ID, POST /secrets/ID/update,
    GET /configs, POST /configs/create, GET /configs/ID, DELETE /configs/ID, POST /configs/ID/update,
    GET /plugins, GET /plugins/privileges, POST /plugins/pull, GET /plugins/x/json, DELETE /plugins/x, POST /plugins/x/enable,
    POST /plugins/x/disable, POST /plugins/x/upgrade, POST /plugins/create, POST /plugins/x/push, POST /plugins/x/set`;

  test('and no others', async () => {
    const { fake, send } = setUp();
    for (const line of others.split(',')) {
      const [method = '', path = ''] = line.trim().replace('ID', FakeDocker.ours.container).split(' ');
      for (const version of ['', '/v1.45']) {
        const { status } = await send(method, version + path, {});
        // Some of these look like the name of an object, and then there is no such object.
        assert.equal(status, 404, `${method} ${path}`);
      }
    }
    assert.deepEqual(fake.changes, []);
    assert.deepEqual([...new Set(fake.requests.map(({ path }) => path))].filter((path) => !['/volumes', '/networks', '/containers/json'].includes(path)), []);
  });

  test('also not with a trick in the path', async () => {
    const { fake, send } = setUp();
    const { container } = FakeDocker.ours;
    const paths = [
      '/v1.45/../containers/prune', '//containers/prune', '/containers/../containers/prune', '/containers/%2e%2e/containers/prune',
      `/containers/${container}/../../containers/prune`, `/containers/${container}%2F..%2Fprune`, `/containers/${container}/start/`, `/CONTAINERS/${container}/start`,
      `/containers/${container}%2Fpause%3F/start`, `/v1.45/v1.45/containers/${container}/start`, 'http://docker/containers/json', '', '/', '/containers/%zz/start', `/containers/${container}/start%3F`,
    ];
    for (const path of paths) assert.ok((await send('POST', path)).status >= 400, path);
    for (const path of ['/images/../containers/json', '/images/app/../../containers/x/json', '/images/%2e%2e/containers/json', '/images/a%3Fb/json', '/images/-/json']) assert.ok((await send('GET', path)).status >= 400, path);
    assert.deepEqual(fake.changes, []);
    assert.ok(fake.requests.every(({ path }) => ['/containers/json'].includes(path)), JSON.stringify(fake.requests.map(({ path }) => path)));
  });

  test('and only version 1.45, which the proxy also reports', async () => {
    const { fake, send, docker } = setUp();
    for (const version of ['v1.44', 'v1.46', 'v1.57', 'v2.0']) assert.match(await messageOf(await send('GET', `/${version}/containers/json`)), /only offers version 1\.45/);
    assert.equal(fake.requests.length, 0);
    assert.equal((await send('GET', '/_ping')).headers['api-version'], '1.45');
    assert.equal((await docker.version()).ApiVersion, '1.45');
  });

  test('unknown parameters are refused by name', async () => {
    const { fake, send } = setUp();
    const { container } = FakeDocker.ours;
    assert.match(await messageOf(await send('DELETE', `/containers/${container}?link=1`)), /parameter link is not supported/);
    assert.match(await messageOf(await send('POST', '/images/create?fromSrc=http://example.com/a.tar&repo=x')), /parameter fromSrc is not supported/);
    assert.match(await messageOf(await send('POST', '/images/create?fromImage=nginx')), /needs a tag/);
    assert.equal(fake.changes.length, 0);
    // With two values, Docker must not see another one than the proxy checked.
    await send('DELETE', `/containers/${container}?v=0&v=1`);
    assert.deepEqual(fake.changes[0]!.query.getAll('v'), ['1']);
  });
});

suite('without the label, containers, networks and volumes', () => {
  const { ours, other } = FakeDocker;
  const names = { container: 'other-container', network: 'other-network', volume: 'other-volume', exec: other.exec, image: 'app:1' };

  for (const { method, path, kind } of routes.filter(({ kind }) => kind && kind !== 'image')) {
    test(`do not exist for ${method} ${path}`, async () => {
      const type = kind as keyof typeof other;
      for (const name of [other[type], names[type], ...(type === 'volume' ? [] : [other[type].slice(0, 12), other[type].slice(0, 1)])]) {
        const { fake, send } = setUp();
        const response = await send(method, path.replace(`:${type}`, name), {});
        assert.equal(response.status, 404, name);
        assert.deepEqual(fake.changes, [], 'nothing changed');
        assert.ok(!fake.requests.some(({ path }) => path.includes(name) && !path.startsWith('/exec/')), 'Docker was not even asked about it');
      }
      // The same request works with the label, so the test above did not fail for another reason.
      const { fake, send } = setUp();
      const response = await send(method, path.replace(`:${type}`, ours[type]), type === 'exec' ? { Detach: true } : {});
      assert.ok(response.status < 400 || (method === 'DELETE' && type === 'network'), `${response.status} ${await textOf(response)}`);
      assert.ok(fake.requests.some(({ path }) => path.includes(ours[type])));
    });
  }

  test('are not in any list, and are not counted', async () => {
    const { docker } = setUp();
    assert.deepEqual((await docker.containers.list({ all: true })).map(({ Id }) => Id), [ours.container]);
    assert.deepEqual((await docker.networks.list()).map(({ Id }) => Id), [ours.network]);
    assert.deepEqual((await docker.volumes.list()).map(({ Name }) => Name), [ours.volume]);
    assert.equal((await docker.info()).Containers, 1);
    assert.deepEqual(Object.keys((await docker.networks.inspect('our-network')).Containers!), [ours.container]);
  });

  test('a client cannot take the label out of a filter', async () => {
    const { fake, docker, send } = setUp();
    await docker.containers.list({ filters: { label: ['app=web'] } });
    await send('GET', `/containers/json?filters=${encodeURIComponent('{"label":{"app=web":true}}')}`);
    for (const { query } of fake.requests) assert.deepEqual(JSON.parse(query.get('filters')!).label, ['app=web', 'cauldron.dev=true']);
    assert.match(await messageOf(await send('GET', `/containers/json?filters=${encodeURIComponent('{"since":["other-container"]}')}`)), /filter since is not supported/);
  });

  test('a new container cannot use them', async () => {
    const attempts: [CreateContainerOptions | object, RegExp][] = [
      [{ HostConfig: { NetworkMode: 'other-network' } }, /network other-network not found/],
      [{ HostConfig: { NetworkMode: other.network } }, /network 2+ not found/],
      [{ NetworkingConfig: { EndpointsConfig: { 'other-network': {} } } }, /network other-network not found/],
      [{ HostConfig: { NetworkMode: 'container:other-container' } }, /network of another container/],
      [{ HostConfig: { PidMode: 'container:other-container' } }, /HostConfig\.PidMode is not supported/],
      [{ HostConfig: { IpcMode: 'container:other-container' } }, /HostConfig\.IpcMode is not supported/],
      [{ HostConfig: { VolumesFrom: ['other-container'] } }, /HostConfig\.VolumesFrom is not supported/],
      [{ HostConfig: { Links: ['other-container:db'] } }, /HostConfig\.Links is not supported/],
      [{ HostConfig: { Binds: ['other-volume:/data'] } }, /other-volume already exists, but without the label/],
      [{ HostConfig: { Mounts: [{ Type: 'volume', Source: 'other-volume', Target: '/data' }] } }, /other-volume already exists, but without the label/],
    ];
    for (const [options, message] of attempts) {
      const { fake, send } = setUp();
      const response = await send('POST', '/containers/create', { Image: 'app:1', ...options });
      assert.match(await messageOf(response), message);
      assert.deepEqual(fake.changes, []);
    }
    const { fake, docker } = setUp();
    await assert.rejects(docker.volumes.create({ Name: 'other-volume' }), /other-volume already exists, but without the label/);
    assert.deepEqual(fake.changes, []);
  });

  test('their events do not arrive', async () => {
    const { fake, docker } = setUp();
    const event = (Type: string, Action: string, ID: string, Attributes = {}) => ({ Type, Action, Actor: { ID, Attributes }, time: 1, timeNano: 1797987570519319886n.toString() });
    const mine = { 'cauldron.dev': 'true' };
    fake.events = [
      event('container', 'start', other.container, { name: 'other-container' }),
      event('container', 'start', ours.container, { name: 'our-container', ...mine }),
      event('network', 'connect', ours.network, { container: other.container }),
      event('network', 'connect', other.network, { container: ours.container }),
      event('network', 'connect', ours.network, { container: ours.container }),
      event('volume', 'mount', ours.volume, { container: other.container }),
      event('volume', 'destroy', other.volume),
      event('volume', 'destroy', ours.volume),
      event('image', 'pull', 'app:1'),
      event('daemon', 'reload', 'x'),
      event('plugin', 'enable', 'x'),
    ];
    const seen = [];
    for await (const { Type, Action, Actor } of await docker.events()) seen.push(`${Type} ${Action} ${Actor.ID.slice(0, 3)}`);
    assert.deepEqual(seen, ['container start aaa', 'network connect bbb', 'volume destroy our', 'image pull app']);

    const destroyed = [];
    for await (const { Type } of await docker.events({ filters: { event: ['destroy'], type: ['volume'] } })) destroyed.push(Type);
    assert.deepEqual(destroyed, ['volume']);
    assert.deepEqual(JSON.parse(fake.requests.findLast(({ path }) => path === '/events')!.query.get('filters')!), { type: ['volume'] });
  });

  test('are not named in the messages of Docker', async () => {
    const { fake, docker, rules } = setUp();
    fake.request = async function (request) {
      const response = await FakeDocker.prototype.request.call(this, request);
      return request.path.includes('/containers/create') ? { ...response, status: 409, body: new Blob([`{"message":"in use by container ${other.container}"}`]).stream() } : response;
    };
    await assert.rejects(new DockerClient(rules).containers.create({ name: 'other-container', Image: 'app:1' }), (error: Error) => /other-container is already in use by a container without the label/.test(error.message) && !error.message.includes(other.container));
    await assert.rejects(docker.networks.remove('our-network'), (error: Error) => /in use by a container without the label/.test(error.message) && !error.message.includes('other-container'));
  });

  test('a container is not removed together with a volume that has no label', async () => {
    const { fake, docker, send } = setUp();
    const anonymous = 'd'.repeat(64);
    fake.containers[0]!.Mounts = [{ Type: 'volume', Name: anonymous }] as never[];
    await assert.rejects(docker.containers.remove('our-container', { volumes: true }), (error) => error instanceof ApiError && error.status === 409 && error.message.includes(anonymous));
    // Docker takes every value for yes, except a few.
    assert.equal((await send('DELETE', '/containers/our-container?v=yes')).status, 409);
    assert.deepEqual(fake.changes, []);
    fake.volumes.push({ Name: anonymous, Labels: { 'cauldron.dev': 'true' } });
    await docker.containers.remove('our-container', { volumes: true });
    assert.equal(fake.changes.length, 1);
  });
});

suite('everything the proxy creates has the label', () => {
  const label = { 'cauldron.dev': 'true' };

  test('containers and networks', async () => {
    const { fake, docker } = setUp();
    await docker.containers.create({ Image: 'app:1', Labels: { app: 'web' } });
    assert.deepEqual(fake.changes.at(-1)!.body.Labels, { app: 'web', ...label });
    await docker.containers.create({ Image: 'app:1', Labels: { 'cauldron.dev': 'false' } });
    assert.deepEqual(fake.changes.at(-1)!.body.Labels, label, 'a client cannot remove it');
    await docker.networks.create({ Name: 'new', Labels: { app: 'web' } });
    assert.deepEqual(fake.changes.at(-1)!.body.Labels, { app: 'web', ...label });
  });

  test('volumes, also the ones that Docker would create on its own', async () => {
    const { fake, docker } = setUp();
    await docker.volumes.create({ Name: 'new', Labels: { app: 'web' } });
    assert.deepEqual(fake.changes.at(-1)!.body, { Name: 'new', Labels: { app: 'web', ...label } });

    fake.requests.length = 0;
    await docker.containers.create({
      Image: 'app:1',
      Volumes: { '/anonymous': {}, '/covered': {} },
      HostConfig: { Binds: ['named:/a', 'our-volume:/b:ro'], Mounts: [{ Type: 'volume', Source: 'mounted', Target: '/covered/', VolumeOptions: { Subpath: 'src' } }, { Type: 'tmpfs', Target: '/t' }] },
    });
    const [first, second, container] = fake.changes;
    assert.deepEqual([first!.body, second!.body], [{ Name: 'named', Labels: label }, { Name: 'mounted', Labels: label }]);
    assert.deepEqual(container!.body.HostConfig.Mounts, [
      { Type: 'volume', Source: 'mounted', Target: '/covered/', VolumeOptions: { Subpath: 'src', Labels: label } },
      { Type: 'tmpfs', Target: '/t' },
      { Type: 'volume', Target: '/image-data', VolumeOptions: { Labels: label } },
      { Type: 'volume', Target: '/anonymous', VolumeOptions: { Labels: label } },
    ]);
  });
});

suite('options that wci does not support are refused by name', () => {
  // The right column of the table in docs/docker-api.md.
  const refused: Record<string, [options: object, message: RegExp][]> = {
    'privileged mode and added capabilities': [
      [{ HostConfig: { Privileged: true } }, /^HostConfig\.Privileged is not supported/],
      [{ HostConfig: { CapAdd: ['NET_ADMIN'] } }, /^HostConfig\.CapAdd is not supported/],
    ],
    devices: [
      [{ HostConfig: { Devices: [{ PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' }] } }, /^HostConfig\.Devices is not supported/],
      [{ HostConfig: { DeviceRequests: [{ Count: -1, Capabilities: [['gpu']] }] } }, /^HostConfig\.DeviceRequests is not supported/],
      [{ HostConfig: { DeviceCgroupRules: ['a *:* rwm'] } }, /^HostConfig\.DeviceCgroupRules is not supported/],
    ],
    'host networking, and the host\'s process list': [
      [{ HostConfig: { NetworkMode: 'host' } }, /^HostConfig\.NetworkMode is host, but host networking is not supported/],
      [{ NetworkingConfig: { EndpointsConfig: { host: {} } } }, /EndpointsConfig is host, but host networking is not supported/],
      [{ HostConfig: { NetworkMode: '4'.repeat(64) } }, /network 4+ not found/],
      [{ HostConfig: { PidMode: 'host' } }, /^HostConfig\.PidMode is not supported/],
      [{ HostConfig: { IpcMode: 'host' } }, /^HostConfig\.IpcMode is not supported/],
      [{ HostConfig: { UTSMode: 'host' } }, /^HostConfig\.UTSMode is not supported/],
      [{ HostConfig: { UsernsMode: 'host' } }, /^HostConfig\.UsernsMode is not supported/],
    ],
    'paths on the PC': [
      ...['/etc:/x', 'C:\\Users:/x', 'C:/Users:/x', 'c:/Users', './src:/x', '../src:/x', '~/src:/x', '//./pipe/docker_engine:/x', '/var/run/docker.sock:/var/run/docker.sock', 'a/b:/x', ':/x', ''].map((bind) => [{ HostConfig: { Binds: [bind] } }, /^HostConfig\.Binds\[0\] .*Paths on the PC are not supported/] as [object, RegExp]),
      ...['data:/x:/y', 'data:/x:ro:/y', 'data:x', 'data'].map((bind) => [{ HostConfig: { Binds: [bind] } }, /^HostConfig\.Binds\[0\] must look like/] as [object, RegExp]),
      [{ HostConfig: { Mounts: [{ Type: 'bind', Source: '/etc', Target: '/x' }] } }, /^HostConfig\.Mounts\[0\] is a path on the PC/],
      [{ HostConfig: { Mounts: [{ Type: 'npipe', Source: '\\\\.\\pipe\\docker_engine', Target: '/x' }] } }, /^HostConfig\.Mounts\[0\] is a path on the PC/],
      [{ HostConfig: { Mounts: [{ Type: 'volume', Source: '/etc', Target: '/x' }] } }, /^HostConfig\.Mounts\[0\]\.Source .*Paths on the PC are not supported/],
      [{ HostConfig: { Mounts: [{ Type: 'image', Source: 'app:1', Target: '/x' }] } }, /^HostConfig\.Mounts\[0\]\.Type must be volume or tmpfs/],
      [{ HostConfig: { Mounts: [{ Type: 'volume', Target: '/x', VolumeOptions: { DriverConfig: { Name: 'local', Options: { type: 'none', o: 'bind', device: '/etc' } } } }] } }, /^HostConfig\.Mounts\[0\]\.VolumeOptions\.DriverConfig is not supported/],
      [{ HostConfig: { Mounts: [{ Type: 'volume', Target: '/x', BindOptions: { Propagation: 'rshared' } }] } }, /^HostConfig\.Mounts\[0\]\.BindOptions is not supported/],
    ],
    'cgroup settings': [
      [{ HostConfig: { CgroupParent: '/system' } }, /^HostConfig\.CgroupParent is not supported/],
      [{ HostConfig: { CgroupnsMode: 'host' } }, /^HostConfig\.CgroupnsMode is not supported/],
      [{ HostConfig: { Cgroup: 'container:x' } }, /^HostConfig\.Cgroup is not supported/],
      [{ HostConfig: { BlkioWeight: 500 } }, /^HostConfig\.BlkioWeight is not supported/],
      [{ HostConfig: { CpuRealtimeRuntime: 1000 } }, /^HostConfig\.CpuRealtimeRuntime is not supported/],
    ],
    'options that the document does not mention': [
      [{ HostConfig: { SecurityOpt: ['seccomp=unconfined'] } }, /^HostConfig\.SecurityOpt is not supported/],
      [{ HostConfig: { Sysctls: { 'net.ipv4.ip_forward': '1' } } }, /^HostConfig\.Sysctls is not supported/],
      [{ HostConfig: { Runtime: 'nvidia' } }, /^HostConfig\.Runtime is not supported/],
      [{ HostConfig: { MaskedPaths: [] } }, /^HostConfig\.MaskedPaths is not supported/],
      [{ HostConfig: { ReadonlyPaths: [] } }, /^HostConfig\.ReadonlyPaths is not supported/],
      [{ HostConfig: { FromTheFuture: true } }, /^HostConfig\.FromTheFuture is not supported/],
      [{ HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '80' }] } } }, /HostIp must be 127\.0\.0\.1/],
    ],
    // Docker ignores upper and lower case in names.
    'the same options in lower case': [
      [{ HostConfig: { privileged: true } }, /^HostConfig\.privileged is not supported/],
      [{ hostconfig: { Privileged: true } }, /^hostconfig is not supported/],
      [{ HostConfig: { binds: ['/etc:/x'] } }, /^HostConfig\.binds is not supported/],
      [{ HostConfig: { Mounts: [{ Type: 'volume', type: 'bind', Source: 'data', Target: '/x' }] } }, /^HostConfig\.Mounts\[0\]\.type is not supported/],
    ],
  };

  for (const [name, cases] of Object.entries(refused)) {
    test(name, async () => {
      for (const [options, message] of cases) {
        const { fake, send } = setUp();
        const response = await send('POST', '/containers/create', { Image: 'app:1', ...options });
        assert.match(await messageOf(response), message, JSON.stringify(options));
        assert.ok(response.status === 400 || response.status === 404);
        assert.deepEqual(fake.changes, [], 'nothing was created');
      }
    });
  }

  test('for exec, networks and volumes', async () => {
    const attempts: [path: string, options: object, message: RegExp][] = [
      ['/containers/our-container/exec', { Cmd: ['sh'], Privileged: true }, /^Privileged is not supported/],
      ['/networks/create', { Name: 'x', Driver: 'host' }, /^Driver "host" is not supported/],
      ['/networks/create', { Name: 'x', Driver: 'macvlan' }, /^Driver "macvlan" is not supported/],
      ['/networks/create', { Name: 'x', Options: { 'com.docker.network.bridge.name': 'eth0' } }, /^Options is not supported/],
      ['/networks/create', { Name: 'x', ConfigFrom: { Network: 'other-network' } }, /^ConfigFrom is not supported/],
      ['/volumes/create', { Name: 'data', DriverOpts: { type: 'none', o: 'bind', device: '/etc' } }, /^DriverOpts is not supported/],
      ['/volumes/create', { Name: 'data', Driver: 'nfs' }, /^Driver "nfs" is not supported/],
    ];
    for (const [path, options, message] of attempts) {
      const { fake, send } = setUp();
      assert.match(await messageOf(await send('POST', path, options)), message);
      assert.deepEqual(fake.changes, []);
    }
  });

  test('but empty options are not a reason to refuse, because the docker command sends them all', async () => {
    const { fake, send } = setUp();
    const response = await send('POST', '/containers/create', {
      Image: 'app:1', Hostname: '', OnBuild: null, MacAddress: '',
      HostConfig: { Binds: null, ContainerIDFile: '', LogConfig: { Type: '', Config: {} }, NetworkMode: 'default', PortBindings: {}, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, CapAdd: null, Privileged: false, Devices: [], MemorySwappiness: -1, OomKillDisable: false, MaskedPaths: null, ReadonlyPaths: null, ShmSize: 0, ConsoleSize: [30, 100] },
      NetworkingConfig: { EndpointsConfig: { default: { IPAMConfig: null, Links: null, Aliases: null, GwPriority: 0 } } },
    });
    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(fake.changes[0]!.body.HostConfig).sort(), ['Binds', 'ConsoleSize', 'Mounts', 'NetworkMode', 'PortBindings', 'RestartPolicy', 'ShmSize']);
  });

  test('ports are only opened on the PC itself, with a warning', async () => {
    const { fake, docker } = setUp();
    const { Warnings } = await docker.containers.create({ Image: 'app:1', HostConfig: { PublishAllPorts: true, PortBindings: { '53/udp': [{ HostPort: '5300' }] } } });
    assert.match(Warnings[0]!, /only be reached from this PC/);
    const { PortBindings, PublishAllPorts } = fake.changes[0]!.body.HostConfig;
    assert.equal(PublishAllPorts, false);
    assert.deepEqual(PortBindings, { '80/tcp': [{ HostIp: '127.0.0.1' }], '53/udp': [{ HostPort: '5300', HostIp: '127.0.0.1' }] });
  });
});

suite('images', () => {
  test('are only removed when the proxy pulled them', async () => {
    const { fake, docker } = setUp();
    await assert.rejects(docker.images.remove('app:1'), (error) => error instanceof ApiError && error.status === 403);
    // Pulling an image that is already there does not make it ours.
    for await (const _ of await docker.images.pull('app:1'));
    await assert.rejects(docker.images.remove('app:1'), /only removes images that it pulled itself/);
    assert.ok(!fake.changes.some(({ method }) => method === 'DELETE'));

    for await (const _ of await docker.images.pull('new:1'));
    await docker.images.remove('new:1');
    assert.equal(fake.changes.at(-1)!.path, '/images/new:1');
  });
});

test('nothing else that a client sends reaches Docker', async () => {
  const { fake, rules } = setUp();
  await rules.request({ method: 'POST', path: '/containers/our-container/start', body: '{"HostConfig":{"Privileged":true}}', headers: { authorization: 'Bearer secret', 'x-registry-auth': 'login', host: 'x' } });
  assert.deepEqual([fake.changes[0]!.body, fake.changes[0]!.headers], [undefined, {}]);
  assert.equal(fake.changes[0]!.path, `/containers/${FakeDocker.ours.container}/start`, 'Docker gets the full id, not the name');
});
