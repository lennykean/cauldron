import type { ContainerDetails, ImageDetails, MountPoint } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeText } from './compose-text.ts';
import { commandText, emptyRun, fromCommand, fromContainer, inTerminal, isCommand, leftOut, problemsIn, quote, sourceOf, toRequest, type RunOptions } from './run-options.ts';

const FULL: RunOptions = {
  image: 'postgres:17',
  name: 'db',
  command: "-c 'two words'",
  ports: [{ outside: '5432', inside: '5432' }, { outside: '0.0.0.0:53', inside: '53/udp' }, { outside: '', inside: '80' }],
  volumes: [{ source: 'data', target: '/var/lib/postgresql/data', readOnly: false }, { source: 'conf', target: '/etc/conf', readOnly: true }, { source: '', target: '/tmp/x', readOnly: false }],
  environment: [{ name: 'POSTGRES_PASSWORD', value: "it's a=secret" }, { name: 'EMPTY', value: '' }],
  network: 'back',
  restart: 'on-failure:3',
  remove: false,
  terminal: false,
  entrypoint: '/entry.sh',
  user: '1000:1000',
  workingDir: '/work',
  hostname: 'pg',
  memory: '512m',
  cpus: '1.5',
  init: true,
  labels: [{ name: 'team', value: 'owls' }],
  platform: 'linux/arm64',
};

function roundTrip(options: RunOptions, width?: number) {
  const command = commandText(options, width);
  assert.ok(command);
  return fromCommand(command);
}

test('the command says the same as the fields, and becomes the same fields again', () => {
  assert.deepEqual(roundTrip(FULL), FULL);
  assert.deepEqual(roundTrip(FULL, Infinity), FULL);
  const small = { ...emptyRun('nginx:alpine'), ports: [{ outside: '8080', inside: '80' }] };
  assert.equal(commandText(small), 'cauldron run -d -p 8080:80 nginx:alpine');
  assert.deepEqual(roundTrip(small), small);
  assert.equal(commandText(emptyRun()), 'cauldron run -d IMAGE');
});

test('commands from other places work too', () => {
  const pasted = fromCommand(`$ docker run -itd --rm -p8080:80 --publish=443:443/tcp -e KEY="two words" \\
    --mount type=volume,source=data,target=/data,readonly -v logs:/logs:ro,z --net=back alpine sh -c 'echo "$HOME"'`);
  assert.deepEqual([pasted.terminal, pasted.remove, pasted.network, pasted.image], [true, true, 'back', 'alpine']);
  assert.deepEqual(pasted.ports, [{ outside: '8080', inside: '80' }, { outside: '443', inside: '443/tcp' }]);
  assert.deepEqual(pasted.volumes, [{ source: 'data', target: '/data', readOnly: true }, { source: 'logs', target: '/logs', readOnly: true }]);
  assert.deepEqual(pasted.environment, [{ name: 'KEY', value: 'two words' }]);
  assert.equal(pasted.command, `sh -c 'echo "$HOME"'`);
});

test('a container can have one file of a volume', () => {
  const options = { ...emptyRun('app'), volumes: [{ source: 'conf/app/main.ini', target: '/etc/app.ini', readOnly: true }] };
  assert.equal(commandText(options, Infinity), 'cauldron run -d --mount type=volume,src=conf,dst=/etc/app.ini,volume-subpath=app/main.ini,readonly app');
  assert.deepEqual(roundTrip(options), options);
  assert.deepEqual(toRequest(options).HostConfig, { Mounts: [{ Type: 'volume', Source: 'conf', Target: '/etc/app.ini', ReadOnly: true, VolumeOptions: { Subpath: 'app/main.ini' } }] });
  // A comma would end the field, and a quote begins one.
  const strange = { ...emptyRun('app'), volumes: [{ source: 'conf/a,b "c" d', target: '/x', readOnly: false }] };
  assert.equal(commandText(strange), `cauldron run -d --mount 'type=volume,src=conf,dst=/x,"volume-subpath=a,b ""c"" d"' app`);
  assert.deepEqual(roundTrip(strange), strange);
  for (const source of ['conf/', 'conf//a', 'conf/../a', 'con f/a', './conf/a', '/home/me/conf']) assert.ok(problemsIn({ ...options, volumes: [{ source, target: '/x', readOnly: false }] })['volumes.0'], source);
  // Docker does not take this either.
  assert.throws(() => fromCommand('docker run -v conf/app:/etc app'), /conf\/app is not the name of a volume/);
});

test('a container can have the socket of the engine in the foreground or detached', () => {
  for (const mode of ['', ' -d']) {
    const options = fromCommand(`docker run${mode} -v /var/run/docker.sock:/var/run/docker.sock:ro portainer/portainer-ce`);
    assert.deepEqual(problemsIn(options), {});
    assert.deepEqual(toRequest(options).HostConfig, { Binds: ['/var/run/docker.sock:/var/run/docker.sock:ro'] });
    assert.equal(commandText(options, Infinity), `cauldron run${mode} -v /var/run/docker.sock:/var/run/docker.sock:ro portainer/portainer-ce`);
  }
});

test('what it does not understand has an explanation', () => {
  assert.throws(() => fromCommand('ls -la'), /not a command that runs an image/);
  assert.throws(() => fromCommand('docker run --gpus all app'), /--gpus is not supported here/);
  assert.throws(() => fromCommand('docker run -d --name'), /--name has no value/);
  assert.throws(() => fromCommand('docker run -d'), /no image/);
  assert.throws(() => fromCommand('docker run -e "A=1 app'), /does not end/);
  assert.throws(() => fromCommand('docker run --mount type=tmpfs,dst=/run app'), /type=tmpfs is not supported here/);
  assert.throws(() => fromCommand('docker run --mount src=a,dst=/a,volume-nocopy app'), /volume-nocopy is not supported here/);
});

test('a command in the field for the image is a command', () => {
  for (const text of ['docker run nginx', ' $ sudo docker run -d nginx', 'cauldron run', 'podman ']) assert.ok(isCommand(text), text);
  for (const text of ['docker', 'docker:cli', 'dockersamples/visualizer', 'nginx alpine', '']) assert.ok(!isCommand(text), text);
  assert.equal(fromCommand('$ sudo docker run -d nginx').image, 'nginx');
  assert.equal(problemsIn(emptyRun('docker run -d nginx')).image, undefined);
  assert.match(problemsIn(emptyRun('docker run --gpus all nginx')).image!, /--gpus is not supported here/);
  assert.equal(problemsIn(emptyRun('nginx alpine')).image, 'This is not the name of an image');
  assert.equal(problemsIn(emptyRun('registry.example.com:5000/team/app_1:1.0@sha256:0123')).image, undefined);
  assert.equal(commandText(emptyRun('docker run -d')), 'cauldron run -d IMAGE');
});

test('problems are named before the engine sees them', () => {
  assert.deepEqual(problemsIn(FULL), {});
  const wrong: RunOptions = { ...FULL, image: ' ', name: '-x', ports: [{ outside: 'web', inside: '80' }, { outside: '', inside: '' }], volumes: [{ source: './src', target: '/app', readOnly: false }, { source: 'data', target: 'app', readOnly: false }], restart: 'always', remove: true, memory: 'lots', cpus: '-1', command: "'" };
  assert.deepEqual(Object.keys(problemsIn(wrong)).sort(), ['command', 'cpus', 'image', 'memory', 'name', 'ports.0', 'restart', 'volumes.0', 'volumes.1']);
});

test('the request has the names of the engine, and nothing that is empty', () => {
  assert.deepEqual(toRequest({ ...emptyRun('nginx'), ports: [{ outside: '8080', inside: '80' }] }), { Image: 'nginx', ExposedPorts: { '80/tcp': {} }, HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] } } });
  const { HostConfig, ...rest } = toRequest(FULL);
  assert.deepEqual(rest, {
    name: 'db', platform: 'linux/arm64', Image: 'postgres:17', Cmd: ['-c', 'two words'], Entrypoint: ['/entry.sh'], Env: ["POSTGRES_PASSWORD=it's a=secret", 'EMPTY='], Labels: { team: 'owls' },
    User: '1000:1000', WorkingDir: '/work', Hostname: 'pg', ExposedPorts: { '5432/tcp': {}, '53/udp': {}, '80/tcp': {} },
  });
  assert.deepEqual([HostConfig!.Memory, HostConfig!.NanoCpus, HostConfig!.RestartPolicy, HostConfig!.NetworkMode, HostConfig!.Init], [512 * 2 ** 20, 1.5e9, { Name: 'on-failure', MaximumRetryCount: 3 }, 'back', true]);
  assert.deepEqual(HostConfig!.Mounts, [{ Type: 'volume', Source: 'data', Target: '/var/lib/postgresql/data' }, { Type: 'volume', Source: 'conf', Target: '/etc/conf', ReadOnly: true }, { Type: 'volume', Target: '/tmp/x' }]);
});

for (const [flags, detachedFlags, settings] of [
  ['d', 'd', {}],
  ['i', 'di', { OpenStdin: true }],
  ['t', 'dt', { Tty: true }],
  ['it', 'dit', { OpenStdin: true, Tty: true }],
] as const) {
  const command = `cauldron run -${flags} --name shell alpine sh`;
  test(`Duplicate and Replace keep the terminal settings of -${flags}`, () => {
    const Config = { Image: 'alpine', Cmd: ['sh'], ...settings };
    const details = { Id: 'c', Name: '/shell', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
    const options = fromContainer(details, undefined);
    const attached = { AttachStdin: flags.includes('i'), AttachStdout: true, AttachStderr: true, StdinOnce: flags.includes('i') };
    assert.deepEqual(toRequest(options), { name: 'shell', ...Config, ...(flags !== 'd' && attached) });
    assert.equal(commandText(options), command);
    assert.equal(inTerminal(options), flags !== 'd');

    const detached = fromCommand(`docker run -${detachedFlags} --name shell alpine sh`);
    assert.equal(inTerminal(detached), false);
    assert.equal(commandText(detached), `cauldron run -${detachedFlags} --name shell alpine sh`);
    const cleared = { AttachStdin: false, AttachStdout: false, AttachStderr: false, StdinOnce: false };
    assert.deepEqual(toRequest(detached), { name: 'shell', ...Config, ...(flags !== 'd' && cleared) });
  });

  test(`Compose keeps the terminal settings of -${flags}`, () => {
    const yaml = composeText(fromCommand(command));
    assert.equal(yaml.includes('    stdin_open: true'), flags.includes('i'));
    assert.equal(yaml.includes('    tty: true'), flags.includes('t'));
  });
}

test('incomplete attachment metadata keeps the terminal default', () => {
  const Config = { Image: 'alpine', Tty: true, AttachStdin: false, AttachStdout: false };
  const details = { Id: 'c', Name: '/shell', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
  assert.equal(commandText(fromContainer(details, undefined)), 'cauldron run -t --name shell alpine');
  const attached = { ...Config, Tty: false, AttachStdout: true, AttachStderr: true };
  assert.equal(commandText(fromContainer({ ...details, Config: attached }, undefined)), 'cauldron run --name shell alpine');
});

test('selective attachment keeps stdin and stderr without adding stdout', () => {
  const Config = { Image: 'alpine', OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: false, AttachStderr: true };
  const details = { Id: 'c', Name: '/shell', Config, HostConfig: {}, Mounts: [], NetworkSettings: {} } as unknown as ContainerDetails;
  const options = fromContainer(details, undefined);
  assert.deepEqual(toRequest(options), { name: 'shell', ...Config });
  assert.equal(commandText(options), 'cauldron run -i -a stderr --name shell alpine');
  assert.deepEqual(toRequest(roundTrip(options)), toRequest(options));
  assert.deepEqual(leftOut(details, undefined), []);
});

test('output-only attachment survives a published port', () => {
  const Config = { Image: 'nginx', AttachStdin: false, AttachStdout: true, AttachStderr: true, StdinOnce: false };
  const HostConfig = { PortBindings: { '80/tcp': [{ HostPort: '8080' }] } };
  const details = { Id: 'c', Name: '/web', Config, HostConfig, Mounts: [] } as unknown as ContainerDetails;
  const options = fromContainer(details, undefined);
  assert.equal(inTerminal(options), true);
  assert.equal(inTerminal(roundTrip(options)), true);
  const request = toRequest(options);
  assert.deepEqual([request.AttachStdin, request.AttachStdout, request.AttachStderr], [false, true, true]);
});

test('an API-only stdin lifetime is listed when copying a command', () => {
  const Config = { Image: 'alpine', OpenStdin: true, StdinOnce: false, AttachStdin: true, AttachStdout: true, AttachStderr: true };
  const details = { Id: 'c', Name: '/shell', Config, HostConfig: {}, Mounts: [], NetworkSettings: {} } as unknown as ContainerDetails;
  assert.deepEqual(leftOut(details, undefined), ['StdinOnce']);
});

test('command copies require representable stdin and attachment settings', () => {
  const Config = { Image: 'alpine', OpenStdin: true, AttachStdin: true, AttachStdout: true, AttachStderr: true, StdinOnce: false };
  const details = { Id: 'c', Name: '/shell', Config, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
  for (const program of ['cauldron', 'docker'] as const) {
    const copy = (config: typeof Config) => commandText(fromContainer({ ...details, Config: config }, undefined), Infinity, program);
    assert.equal(copy(Config), undefined);
    assert.equal(copy({ ...Config, StdinOnce: true, AttachStdin: false }), undefined);
    assert.equal(copy({ ...Config, StdinOnce: true }), `${program} run -i --name shell alpine`);
    assert.equal(copy({ ...Config, StdinOnce: true, AttachStdout: false }), `${program} run -i -a stderr --name shell alpine`);
  }
});

test('typed selective attachment validates streams and respects -i', () => {
  const config = toRequest(fromCommand('docker run --attach=stderr -i -a stdout alpine'));
  assert.deepEqual([config.AttachStdin, config.AttachStdout, config.AttachStderr, config.StdinOnce], [true, true, true, true]);
  assert.throws(() => fromCommand('docker run -d -a stdout alpine'), /--detach/);
  assert.throws(() => fromCommand('docker run -a invalid alpine'), /--attach/);
});

test('the folder that every container begins in is no option', () => {
  const details = { Id: 'c', Name: '/web', Config: { Image: 'nginx', WorkingDir: '/' }, HostConfig: {}, Mounts: [] } as unknown as ContainerDetails;
  assert.equal(commandText(fromContainer(details, { Config: { WorkingDir: '' } } as ImageDetails)), 'cauldron run -d --name web nginx');
  assert.equal(commandText(fromContainer(details, { Config: { WorkingDir: '/app' } } as ImageDetails)), 'cauldron run -d --name web --workdir / nginx');
});

test('a container becomes the options that made it, without what its image says', () => {
  const image = { Config: { Env: ['PATH=/bin', 'VERSION=1'], Cmd: ['redis-server'], Entrypoint: ['docker-entrypoint.sh'], WorkingDir: '/data', Labels: { maintainer: 'x' }, Volumes: { '/data': {} } } } as unknown as ImageDetails;
  const details = {
    Id: 'c0ffee00c0ff'.padEnd(64, '0'),
    Name: '/cache',
    Config: { Hostname: 'c0ffee00c0ff', Healthcheck: { Test: ['CMD', 'redis-cli', 'ping'] }, Image: 'redis:7', Env: ['PATH=/bin', 'VERSION=1', 'MODE=fast'], Cmd: ['redis-server', '--save', ''], Entrypoint: ['docker-entrypoint.sh'], WorkingDir: '/data', Labels: { maintainer: 'x', 'com.docker.compose.project': 'notes', team: 'owls' } },
    HostConfig: { Mounts: [{ Type: 'volume', Source: 'conf', Target: '/etc/redis.conf', VolumeOptions: { Subpath: 'redis.conf' } }], CapAdd: ['SYS_ADMIN'], CapDrop: null, Privileged: false, ExtraHosts: [], NetworkMode: 'default', Memory: 256 * 2 ** 20, NanoCpus: 5e8, RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, PortBindings: { '6379/tcp': [{ HostIp: '127.0.0.1', HostPort: '6380' }] } },
    Mounts: [
      { Type: 'volume', Name: 'a'.repeat(64), Destination: '/data', RW: true },
      { Type: 'volume', Name: 'conf', Destination: '/etc/redis.conf', RW: false },
      { Type: 'bind', Source: '/home/me/x', Destination: '/x', RW: true },
    ],
    NetworkSettings: { Networks: { bridge: { Aliases: ['c0ffee00c0ff', 'cache', 'kv'] } } },
  } as unknown as ContainerDetails;
  const command =
    "cauldron run -d --name cache -p 6380:6379 --mount type=volume,src=conf,dst=/etc/redis.conf,volume-subpath=redis.conf,readonly -v /home/me/x:/x -e MODE=fast --restart unless-stopped --memory 256m --cpus 0.5 --label team=owls redis:7 redis-server --save ''";
  assert.equal(commandText(fromContainer(details, image), Infinity), command);
  assert.equal(sourceOf(details.Mounts[1]!, details), 'conf/redis.conf');
  // Compose mounts a secret by the path that it has in the volume of the project.
  const secret = { Type: 'volume', Name: 'shop', Source: '/var/lib/docker/volumes/shop/_data/db/password.txt', Destination: '/run/secrets/db-password', RW: false } as MountPoint;
  assert.equal(sourceOf(secret, details), 'shop/db/password.txt');
  assert.equal(sourceOf({ ...secret, Source: '/var/lib/docker/volumes/shop/_data' }, details), 'shop');
  // The command says what it does not say.
  assert.deepEqual(leftOut(details, image), ['--health-cmd', '--network-alias', '--cap-add']);
});

test('quotes are only there where a shell needs them', () => assert.deepEqual(['a-b_c=1', 'two words', "it's", '', '$HOME'].map(quote), ['a-b_c=1', "'two words'", "'it'\\''s'", "''", "'$HOME'"]));
