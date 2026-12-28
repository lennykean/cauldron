import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layOut, type LayoutNode } from './layout.ts';

const node = (id: string, networks: string[], calls: string[] = [], published = false, radius = 36, hosts: string[] = []): LayoutNode => ({
  id,
  networks,
  calls,
  radius,
  ports: published ? [`port/${id}`] : [],
  hosts: hosts.map((name) => ({ id: `host/${id}/${name}`, name })),
});
const places = (nodes: LayoutNode[], aspect: number) => layOut(nodes, aspect).places;

const notes = [node('proxy', ['front'], ['app'], true), node('app', ['front', 'back'], ['db']), node('db', ['back'])];

function overlaps(nodes: LayoutNode[], places: ReadonlyMap<string, { x: number; y: number }>): string[] {
  return nodes.flatMap((a, i) => nodes.slice(i + 1).filter((b) => Math.hypot(places.get(a.id)!.x - places.get(b.id)!.x, places.get(a.id)!.y - places.get(b.id)!.y) < a.radius + b.radius + 20).map((b) => `${a.id} and ${b.id}`));
}

test('requests go from the left to the right, from the published port to what nobody outside can reach', () => {
  const at = places(notes, 1.6);
  const order = ['port/proxy', 'proxy', 'app', 'db'].map((id) => at.get(id)!);
  for (const [i, { x, y }] of order.entries()) {
    if (i) assert.ok(x > order[i - 1]!.x + 60);
    assert.ok(Math.abs(y - order[0]!.y) < 1);
  }
});

test('hosts outside are on the right of everything, and two containers share the place of one', () => {
  const nodes = [node('web', ['n'], ['db'], true, 40, ['pypi.org', 'api.stripe.com']), node('job', ['n'], ['db'], false, 40, ['pypi.org']), node('db', ['n'])];
  const { places: at, bounds } = layOut(nodes, 1.6);
  assert.deepEqual(at.get('host/web/pypi.org'), at.get('host/job/pypi.org'));
  assert.ok(at.get('host/web/pypi.org')!.x > at.get('db')!.x + 100);
  assert.ok(Math.abs(at.get('host/web/pypi.org')!.y - at.get('host/web/api.stripe.com')!.y) > 24);
  for (const { x, y } of at.values()) assert.ok(x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom);
});

test('workers are next to the queue that they wait for', () => {
  const nodes = [node('web', ['n'], ['redis'], true), ...[1, 2, 3].map((i) => node(`worker-${i}`, ['n'], ['redis'])), node('redis', ['n'])];
  const at = places(nodes, 1.6);
  for (const i of [1, 2, 3]) assert.ok(at.get(`worker-${i}`)!.x < at.get('redis')!.x);
  assert.deepEqual(overlaps(nodes, at), []);
});

test('nothing overlaps, however many there are', () => {
  const nodes = Array.from({ length: 60 }, (_, i) => node(`c${i}`, [`net${i % 7}`], i % 3 ? [`c${(i * 5) % 60}`] : [], i % 11 === 0, 26 + ((i * 13) % 40)));
  const at = places(nodes, 1.6);
  assert.equal([...at.keys()].filter((id) => !id.startsWith('port/')).length, 60);
  assert.deepEqual(overlaps(nodes, at), []);
});

test('containers that call each other in a circle have a place too', () => {
  const at = places([node('a', ['n'], ['b']), node('b', ['n'], ['c']), node('c', ['n'], ['a'])], 1);
  assert.equal(new Set([...at.values()].map(({ x, y }) => `${Math.round(x)} ${Math.round(y)}`)).size, 3);
});

test('separate projects fill the window, and none stays far away', () => {
  const projects = Array.from({ length: 6 }, (_, i) => notes.map(({ id, networks, calls, ports, ...rest }) => ({ ...rest, id: `${id}${i}`, networks: networks.map((name) => name + i), calls: calls.map((name) => name + i), ports: ports.map((name) => name + i) }))).flat();
  const { left, right, top, bottom } = layOut(projects, 1.6).bounds;
  const shape = (right - left) / (bottom - top);
  assert.ok(shape > 0.8 && shape < 3.2, String(shape));
});

test('no containers are no problem', () => assert.equal(places([], 1.5).size, 0));
