import type { MachineConnection, MachineProcess } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MachineRecorder } from '../../model/machine.ts';
import type { MapContainer } from './graph.ts';
import { Frame } from './renderer.ts';
import type { Palette } from './palette.ts';
import { Scene } from './scene.ts';
import { connection, end, line, process } from './test-kit.ts';

const black = [0, 0, 0, 1] as const;
const palette: Palette = {
  silk: black, request: black, reply: black, bad: black, pot: black, rim: black, bubble: black, glows: true,
  heat: () => black,
  cloth: { ink: black, request: black, reply: black, opacity: [0.1, 0.02, 0.1] },
};

const container = (id: string, networks: string[], more: Partial<MapContainer> = {}): MapContainer => ({ id, name: id, label: id, image: 'app', mark: undefined, project: undefined, status: 'running', exitCode: undefined, networks, needs: [], ports: [], ...more });

function setUp(containers = [container('app', ['front', 'back'], { ports: [{ outside: 8080, inside: 80 }] }), container('db', ['back'])]) {
  const [scene, recorder, frame] = [new Scene(), new MachineRecorder(), new Frame()];
  const show = (containers: MapContainer[]) => {
    const ids = [...new Set(containers.flatMap(({ networks }) => networks))];
    scene.show({ containers, networks: ids.map((id) => ({ id, label: id, members: containers.filter(({ networks }) => networks.includes(id)).map(({ id }) => id) })) });
  };
  const feed = (time: number, connections: MachineConnection[] = [], processes: MachineProcess[] = [process('app', 1), process('db', 1)]) => {
    recorder.add(line(time, connections, processes));
    scene.feed(recorder.latest.get()!);
  };
  /** Moves on in frames until nothing moves. Returns how long that took. */
  const run = (from: number, most = 10_000) => {
    let time = from;
    while (scene.step(time, 16) && time < from + most) scene.paint(frame, palette, (time += 16));
    scene.paint(frame, palette, time);
    return time - from;
  };
  show(containers);
  return { scene, recorder, frame, show, feed, run };
}

const placesOf = ({ pots }: Scene) => Object.fromEntries([...pots].map(([id, { x, y }]) => [id, [Math.round(x), Math.round(y)]]));

test('when nothing happens, nothing moves', () => {
  const { scene, feed, run } = setUp();
  feed(1000);
  assert.ok(run(1000) < 3000);
  const version = scene.clothVersion;
  feed(1250);
  assert.equal(scene.step(1250, 16), false);
  assert.equal(scene.clothVersion, version, 'the cloth is not woven again');
});

test('new containers push nothing away at once, and those that are gone fade out', () => {
  const { scene, show, feed, run } = setUp();
  feed(1000);
  run(1000);
  const before = placesOf(scene);
  show([container('app', ['front', 'back']), container('db', ['back']), container('cache', ['back'])]);
  scene.step(4000, 16);
  const app = scene.pots.get('app')!;
  assert.ok(Math.hypot(app.x - before.app![0]!, app.y - before.app![1]!) < 40, 'it is on its way');
  run(4016);
  assert.deepEqual([app.x, app.y], [app.target.x, app.target.y]);
  show([container('app', ['front', 'back'])]);
  scene.step(9000, 16);
  assert.ok(scene.pots.get('db')!.shown < 1);
  run(9016);
  assert.deepEqual([...scene.pots.keys()], ['app']);
});

test('a connection that ends does not move the containers', () => {
  const { scene, feed, run } = setUp([container('app', ['n']), container('db', ['n'])]);
  feed(1000);
  run(1000);
  feed(4000, [connection(1, 'app', 'db', { opened: 3900 })]);
  run(4000);
  const connected = placesOf(scene);
  assert.ok(connected.db![0]! > connected.app![0]! + 80, 'what is asked is on the right');
  feed(9000);
  run(9000);
  assert.deepEqual(placesOf(scene), connected);
});

test('programs that were over before the machine could show them still come up', () => {
  const { scene, recorder, frame, run } = setUp();
  const [web, other] = [{ container: 'app', pid: 9 }, { container: 'db', pid: 9 }];
  const fork = { type: 'fork', parent: 1 } as const;
  recorder.add(line(1000));
  scene.feed(recorder.latest.get()!);
  run(1000);
  // The one in `db` goes on, so it is a process like all others.
  recorder.add({ ...line(4000, [], [process('db', 9)]), events: [{ ...web, ...fork, time: 3900 }, { ...other, ...fork, time: 3900 }, { ...web, type: 'exit', code: 0, time: 3910 }] });
  scene.feed(recorder.latest.get()!);
  assert.deepEqual([...scene.pots.values()].map(({ bubbles }) => bubbles.bursts.length), [1, 0]);
  const before = (scene.paint(frame, palette, 4000), frame.shapes.length);
  assert.ok(scene.step(3900 + 300 + 200, 16));
  scene.paint(frame, palette, 3900 + 300 + 200);
  assert.ok(frame.shapes.length > before);
  scene.still = true;
  scene.paint(frame, palette, 3900 + 300 + 200);
  assert.equal(frame.shapes.length, before);
});

test('hosts outside have a place, until nobody has used them for a minute', () => {
  const { scene, feed, run } = setUp();
  const server = end(null, { address: '151.101.0.223', port: 443, name: 'pypi.org' });
  feed(1000, [connection(1, 'app', null, { server })]);
  run(1000);
  assert.deepEqual([...scene.spots.values()].map(({ kind, label }) => [kind, label]), [['port', '8080'], ['host', 'pypi.org']]);
  feed(2000);
  run(2000);
  feed(60_000);
  run(60_000);
  assert.equal(scene.spots.size, 2);
  feed(63_000);
  run(63_000);
  assert.equal(scene.spots.size, 1);
  // A crawler can have hundreds.
  feed(70_000, Array.from({ length: 200 }, (_, i) => connection(10 + i, 'app', null, { opened: 69_900, server: { ...server, name: `${i}.example.com` } })));
  run(70_000);
  assert.ok(scene.spots.size < 20);
});

test('the reason of a refused connection belongs to what could not be reached', () => {
  const { scene, feed, run } = setUp();
  feed(1000);
  run(1000);
  feed(4000, [connection(1, 'app', 'db', { opened: 3900, closed: 3900, error: 'ECONNREFUSED', server: end('db', { port: 5432 }) })]);
  scene.step(4000, 16);
  run(4016, 1000);
  assert.deepEqual([...scene.refused].map(([target, { connection }]) => [target, connection.server.port]), [['db', 5432]]);
  assert.deepEqual(scene.drawn, []);
  scene.step(20_000, 16);
  run(20_000);
  assert.equal(scene.refused.size, 0);
});

test('after the machine has gone back, old connections are forgotten', () => {
  const { scene, feed, run } = setUp();
  feed(100_000, [connection(1, 'app', 'db', { opened: 90_000 })]);
  run(100_000);
  assert.equal(scene.drawn.length, 1);
  feed(50_000, [connection(7, 'app', 'db', { opened: 20_000, sent: 900, sentAt: 49_000 })]);
  assert.equal(scene.threads.sparks.length, 0);
  run(50_000);
  assert.deepEqual(scene.drawn.map(({ bundle }) => bundle.open), [1]);
});

test('the name of a network is above a container that is in no other one', () => {
  const { scene, feed, run } = setUp();
  feed(1000);
  run(1000);
  const [db, top] = [scene.pots.get('db')!, scene.topOf('back')!];
  assert.equal(top.x, db.x);
  assert.ok(top.y < db.y - db.radius - 30);
  assert.equal(scene.topOf('nothing'), undefined);
});

test('people who do not want to see things move see the light, but nothing that runs', () => {
  const { scene, frame, feed } = setUp();
  scene.still = true;
  feed(1000, [connection(1, 'app', 'db')]);
  scene.step(1000, 16);
  feed(1250, [connection(1, 'app', 'db', { sent: 4000, sentAt: 1100 })]);
  for (let time = 1250; time < 1600; time += 16) scene.step(time, 16);
  scene.paint(frame, palette, 1600);
  assert.equal(frame.sparks.length, 0);
  assert.equal(frame.lightCount, 0);
  assert.equal(scene.drawn.length, 1);
});
