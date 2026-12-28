import type { ContainerDetails, ContainerSummary, Run } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPassword, isSecret, madeUp } from './password.ts';
import { aboutPlan, orderOf, planOf, planOfCommand, portsInTheWay, withFreePorts, type Around } from './run-plan.ts';

const NOTHING: Around = { containers: [], details: new Map(), runs: [], volumes: [], asked: {} };

/** A container with a port and a volume, which both also belong to it while it is stopped. */
function container(name: string, port: number, volume?: string): Pick<Around, 'containers' | 'details'> {
  const summary = { Id: `id-${name}`, Names: [`/${name}`], State: 'exited', Ports: [] } as unknown as ContainerSummary;
  const details = { HostConfig: { PortBindings: { [`${port}/tcp`]: [{ HostPort: String(port) }] } }, Mounts: volume ? [{ Type: 'volume', Name: volume }] : [] } as unknown as ContainerDetails;
  return { containers: [summary], details: new Map([[summary.Id, details]]) };
}

const database = { name: 'moon/db:latest', config: { ExposedPorts: { '5432/tcp': {} }, Volumes: { '/var/lib/db': {} } }, isHere: false, download: 168_000_000 };
const loaded = { isHere: true, download: 0 };

test('the data of an earlier container comes with the password that it was made with', () => {
  const passwords = { 'db-data': { DB_PASSWORD: 'amber-kelp' }, other: { DB_PASSWORD: 'wrong' } };
  const plan = planOf('moon/db', database, { ...NOTHING, volumes: ['db-data', 'other'], asked: { 'moon/db': ['DB_PASSWORD'] }, passwords });
  assert.deepEqual([plan.reused, plan.asks, orderOf(plan).settings.Env], ['db-data', [], ['DB_PASSWORD=amber-kelp']]);
  // Without the volume, it is a new one, and nobody has chosen anything yet.
  assert.equal(orderOf(planOf('moon/db', database, { ...NOTHING, passwords })).settings.Env, undefined);
  assert.deepEqual(orderOf({ ...plan, madeUp: ['DB_PASSWORD'] }).settings.Labels, { 'cauldron.made-up': 'DB_PASSWORD' });
});

test('an image with a port runs in the background, at the same port and with a volume that has a name', () => {
  const plan = planOf('moon/db', database, NOTHING);
  assert.equal(plan.isInTerminal, false);
  assert.deepEqual(orderOf(plan), {
    name: 'db',
    settings: { Image: 'moon/db', ExposedPorts: { '5432/tcp': {} }, HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5432' }] }, Mounts: [{ Type: 'volume', Source: 'db-data', Target: '/var/lib/db' }] } },
    comesBack: true,
  });
  assert.equal(orderOf({ ...plan, isCommand: true }).comesBack, undefined);
  assert.equal(aboutPlan(plan, database, NOTHING), 'localhost:5432, data in db-data, 168 MB download');
});

test('a second one gets a name, a port and data of its own', () => {
  const around = { ...NOTHING, ...container('db', 5432, 'db-data'), volumes: ['db-data'] };
  const plan = planOf('moon/db', database, around);
  assert.equal(plan.options.name, 'db-2');
  assert.deepEqual(plan.options.ports, [{ outside: '5433', inside: '5432' }]);
  assert.equal(plan.options.volumes[0]!.source, 'db-2-data');
  assert.equal(aboutPlan(plan, loaded, around), 'localhost:5433 (5432 taken by db), data in db-2-data');
  // Somebody has given the same data to a container with another name.
  assert.equal(planOf('moon/db', database, { ...NOTHING, ...container('main', 1, 'db-data'), volumes: ['db-data'] }).options.volumes[0]!.source, 'db-data-2');
});

test('says all ports, because the image does not say which one is the important one', () => {
  const about = (...ports: number[]) => {
    const image = { ...database, config: { ExposedPorts: Object.fromEntries(ports.map((port) => [`${port}/tcp`, {}])) } };
    return aboutPlan(planOf('moon/db', image, NOTHING), loaded, NOTHING);
  };
  assert.equal(about(5984, 4369, 9100), 'localhost:4369, 5984 and 9100');
  assert.equal(about(5, 6, 7, 9), 'localhost:5, 6 and 2 more');
});

test('one that is still on its way has its name and its port already', () => {
  const runs = [{ row: { name: 'db' }, settings: orderOf(planOf('moon/db', database, NOTHING)).settings }] as unknown as Run[];
  const { options } = planOf('moon/db', database, { ...NOTHING, runs });
  assert.deepEqual([options.name, options.ports[0]!.outside], ['db-2', '5433']);
});

test('uses the data of an earlier container, and does not ask again then', () => {
  const asked = { 'moon/db': ['DB_PASSWORD', 'DB_USER'] };
  assert.deepEqual(planOf('moon/db:17', database, { ...NOTHING, asked }).asks, ['DB_PASSWORD', 'DB_USER']);
  assert.deepEqual(planOf('moon/db', { ...database, config: { ...database.config, Env: ['DB_USER=moon', 'DB_PASSWORD='] } }, { ...NOTHING, asked }).asks, ['DB_PASSWORD']);
  const plan = planOf('moon/db', database, { ...NOTHING, asked, volumes: ['db-data'] });
  assert.deepEqual(plan.asks, []);
  assert.equal(aboutPlan(plan, loaded, NOTHING), 'localhost:5432, existing data in db-data');
});

test('websites do not take the ports of the system, and several ports stay apart', () => {
  const config = { ExposedPorts: { '80/tcp': {}, '443/tcp': {}, '8080/tcp': {}, '53/udp': {}, '9000-9002/tcp': {} } };
  assert.deepEqual(planOf('web', { name: 'web', config }, NOTHING).options.ports.map(({ outside, inside }) => `${outside}:${inside}`), ['53:53/udp', '8080:80', '8443:443', '8081:8080', '9000:9000', '9001:9001', '9002:9002']);
});

test('without a port, it runs in a terminal and leaves nothing behind', () => {
  const look = { name: 'moon:latest', config: { Cmd: ['sh'] }, isHere: false, download: 3_900_000 };
  const plan = planOf('moon', look, NOTHING);
  assert.equal(plan.isInTerminal, true);
  assert.deepEqual([plan.options.name, plan.options.terminal, plan.options.remove], ['', true, true]);
  assert.equal(aboutPlan(plan, look, NOTHING), 'in a terminal, 3.9 MB download');
});

test('a command says itself where it runs', () => {
  const plan = (command: string) => planOfCommand(command, NOTHING);
  assert.equal(plan('docker run -d --name cache -p 6379:6379 redis').options.name, 'cache');
  assert.equal(plan('docker run -d redis').options.name, 'redis');
  for (const command of ['docker run -d redis', 'docker run --rm -dp 80:80 web', 'docker run -p 80:80 web']) assert.equal(plan(command).isInTerminal, false, command);
  for (const command of ['docker run hello-world', 'docker run -it alpine', 'docker run --rm alpine ls']) assert.equal(plan(command).isInTerminal, true, command);
});

test('a password is easy to read out, and never the same', () => {
  const all = Array.from({ length: 200 }, madeUp);
  for (const password of all) assert.match(password, /^[a-z]+-[a-z]+-[a-z]+-\d{4}$/);
  assert.equal(new Set(all).size, all.length);
});

test('only what says that it is a password gets one', () => {
  assert.deepEqual(['DB_PASSWORD', 'MYSQL_ROOT_PASSWORD', 'DB_AUTH_METHOD', 'ADMIN_EMAIL', 'API_KEY'].map(isPassword), [true, true, false, false, false]);
  assert.deepEqual(['API_KEY', 'KEYBOARD', 'SESSION_SECRET', 'PGDATA'].map(isSecret), [true, false, true, false]);
});

test('a taken port is known before the start, with the next free one', () => {
  const web = (State: string) => ({ Id: 'web', Names: ['/web'], State, Ports: [{ PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }, { PublicPort: 8081, PrivatePort: 81, Type: 'tcp' }] }) as unknown as ContainerSummary;
  const portsOf = (command: string) => planOfCommand(command, NOTHING).options.ports;
  const instead = (command: string) => withFreePorts(command, portsInTheWay(portsOf(command), [web('running')]));
  assert.deepEqual(portsInTheWay(portsOf('docker run -p 8080:80 httpd'), [web('running')]), [{ port: 8080, owner: 'web', free: 8082, instead: '8082' }]);
  assert.deepEqual(portsInTheWay(portsOf('docker run -p 8080:80 httpd'), [web('exited')]), []);
  assert.deepEqual(portsInTheWay(portsOf('docker run -p 8080:80/udp httpd'), [web('running')]), []);
  assert.equal(instead('docker run -d -p 8080:80 -e PORT=8080 httpd'), 'docker run -d -p 8082:80 -e PORT=8080 httpd');
  assert.equal(instead('docker run -dp 127.0.0.1:8080:80 httpd'), 'docker run -dp 127.0.0.1:8082:80 httpd');
  assert.equal(instead('docker run --publish=8080:80 -p "8081:81" httpd'), 'docker run --publish=8082:80 -p "8083:81" httpd');
});
