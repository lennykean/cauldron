import type { ContainerDetails, ContainerSummary, MachineProcess, Network } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectionOf, CONNECTS, listeningPorts, membersOf, networksOf, partnersOf } from './network.ts';

const network = { Name: 'notes_default' } as Network;
const id = 'ab'.repeat(32);
const container = { Id: id, Names: ['/notes-db-1'], NetworkSettings: { Networks: { notes_default: { IPAddress: '172.18.0.2' } } } } as unknown as ContainerSummary;
const details = {
  Config: { ExposedPorts: { '5432/tcp': {} } },
  NetworkSettings: { Networks: { notes_default: { Aliases: ['notes-db-1', 'db', id.slice(0, 12)] } } },
} as unknown as ContainerDetails;

test('the name of the service comes first, and the ID is no name', () => {
  const [member] = membersOf(network, [container], new Map([[id, details]]), new Map());
  assert.deepEqual(member, { container, address: '172.18.0.2', names: ['db', 'notes-db-1'], ports: [5432] });
});

test('what really listens counts more than what the image says', () => {
  const [member] = membersOf(network, [container], new Map([[id, details]]), new Map([[id, [6000, 5433, 6000]]]));
  assert.deepEqual(member!.ports, [5433, 6000]);
});

test('containers in other networks are not here, and Docker\'s own networks have no names', () => {
  assert.deepEqual(membersOf({ Name: 'other' } as Network, [container], new Map(), new Map()), []);
  const onBridge = { ...container, NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } } } as unknown as ContainerSummary;
  assert.deepEqual(membersOf({ Name: 'bridge' } as Network, [onBridge], new Map(), new Map())[0]!.names, []);
});

test('ports that only the container itself can reach do not count', () => {
  const process = (listening: MachineProcess['listening']) => ({ container: id, listening }) as MachineProcess;
  const ports = listeningPorts({ processes: [process([{ protocol: 'tcp', address: '0.0.0.0', port: 80 }, { protocol: 'tcp', address: '127.0.0.1', port: 9000 }]), process([{ protocol: 'udp', address: '::', port: 53 }, { protocol: 'tcp', address: '::', port: 443 }])] });
  assert.deepEqual([...ports], [[id, [80, 443]]]);
});

const COMPOSE = 'com.docker.compose.project';
const running = (name: string, networks: string[], Labels: Record<string, string> = {}) =>
  ({ Id: name, Names: [`/${name}`], State: 'running', Labels, NetworkSettings: { Networks: Object.fromEntries(networks.map((network) => [network, {}])) } }) as unknown as ContainerSummary;
const names = ['bridge', 'host', 'none', 'mine'].map((Name) => ({ Name })) as Network[];
const ofShop = { Name: 'shop_default', Labels: { [COMPOSE]: 'shop' } } as unknown as Network;

test('two containers get a network of their own, or one that is there', () => {
  const [web, db] = [running('web', ['bridge']), running('db', ['bridge'])];
  assert.deepEqual(connectionOf(web, db, names), { network: 'db-web', isNew: true, missing: [web, db] });
  const inMine = running('db', ['bridge', 'mine']);
  assert.deepEqual(connectionOf(web, inMine, names), { network: 'mine', isNew: false, missing: [web] });
  // The network of a project is not for others, unless somebody chooses the project.
  const inShop = running('db', ['shop_default']);
  assert.equal(connectionOf(web, inShop, [...names, ofShop]).network, 'db-web');
});

test('knows who is in the same network, and who could be', () => {
  const web = running('web', ['bridge', 'db-web']);
  const db = running('db', ['bridge', 'db-web']);
  const other = running('other', ['bridge'], { 'cauldron.made-up': 'DB_PASSWORD' });
  const service = running('shop-api-1', ['shop_default'], { [COMPOSE]: 'shop' });
  const terminal = running('cauldron-terminal', ['bridge'], { 'cauldron.terminal': '' });
  const connection = { Name: 'db-web', Labels: { [CONNECTS]: 'true' } } as unknown as Network;
  const networks = [...names, ofShop, connection];
  const all = [web, db, other, service, terminal];
  assert.deepEqual(networksOf(web, networks, all), [{ network: 'db-web', project: undefined, others: [db], isConnection: true }]);
  assert.deepEqual(networksOf(other, networks, all), []);
  const shop = [{ name: 'shop', compose: 'shop' }];
  assert.deepEqual(partnersOf(web, networks, all, shop), { others: [other], projects: [{ name: 'shop', network: 'shop_default' }] });
  assert.deepEqual(partnersOf(service, networks, all, shop).projects, []);
});
