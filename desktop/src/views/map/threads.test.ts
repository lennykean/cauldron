import type { MachineConnection } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connection, end, line } from './test-kit.ts';
import { headOf, holdOf, lightOf, MOST, reachOf, Threads } from './threads.ts';
import { DELAY, Traffic } from './traffic.ts';

function setUp() {
  const [threads, traffic] = [new Threads(), new Traffic()];
  const read = (time: number, connections: MachineConnection[]) => {
    const next = line(time, connections);
    threads.read(next, traffic.read(next));
  };
  /** Goes on in steps of a frame, and says when everything stands still. */
  const run = (from: number, to: number) => {
    for (let time = from; time <= to; time += 16) if (!threads.step(time)) return time;
    return undefined;
  };
  return { threads, read, run, own: () => threads.bundles.get('app>db') };
}

test('connections that are there already do not have to be spun, and new ones do', () => {
  const { read, own } = setUp();
  read(1000, [connection(1, 'app', 'db')]);
  assert.equal(reachOf(own()!.threads[0]!, 1000), 1);
  read(1250, [connection(1, 'app', 'db'), connection(2, 'app', 'db', { opened: 1200 })]);
  const [, second] = own()!.threads;
  assert.equal(reachOf(second!, 1200 + DELAY), 0);
  assert.ok(reachOf(second!, 1200 + DELAY + 100) > 0.3);
  assert.equal(reachOf(second!, 1200 + DELAY + 400), 1);
  assert.equal(own()!.open, 2);
});

test('data runs through a thread, lights it, and then everything stands still', () => {
  const { threads, read, run, own } = setUp();
  read(1000, [connection(1, 'app', 'db')]);
  assert.equal(run(1000, 1100), 1000);
  read(1250, [connection(1, 'app', 'db', { sent: 300, sentAt: 1100, received: 40_000, receivedAt: 1150 })]);
  assert.deepEqual(threads.sparks.map(({ pulse }) => pulse.reply), [false, true]);
  const [request, reply] = threads.sparks.map(({ pulse }) => pulse);
  assert.ok(threads.step(request!.start + 10));
  const [thread] = own()!.threads;
  assert.ok(lightOf(thread!, request!.start + 10) > 0.3);
  assert.equal(thread!.reply, 0);
  assert.ok(headOf(request!, request!.start + 100) < 1);
  threads.step(reply!.start + 10);
  assert.ok(thread!.reply > 0.5);
  const still = run(reply!.start + 20, 12_000);
  assert.ok(still! > reply!.end && still! < reply!.end + 5000, `after ${still} ms`);
  assert.deepEqual([threads.sparks.length, lightOf(thread!, still!)], [0, 0]);
});

test('a thread comes loose after everything has run through it, and then it is gone', () => {
  const { threads, read, run, own } = setUp();
  read(1000, []);
  read(1250, [connection(1, 'app', 'db', { opened: 1100, closed: 1120, sent: 300, sentAt: 1105, received: 40_000, receivedAt: 1110 })]);
  const { end: arrived } = threads.sparks.at(-1)!.pulse;
  const [thread] = own()!.threads;
  assert.equal(holdOf(thread!, arrived), 1);
  assert.ok(holdOf(thread!, arrived + 300) < 1);
  assert.equal(own()!.open, 0);
  assert.equal(own(), threads.bundles.get('app>db'));
  run(1250, 12_000);
  assert.equal(own(), undefined);
});

test('a program with a new connection for each request keeps the same thread', () => {
  const { threads, read, own } = setUp();
  read(0, []);
  for (let i = 1; i < 40; i++) {
    const time = i * 250;
    read(time, [connection(i, 'app', 'db', { opened: time - 90, closed: time - 60, sent: 100, sentAt: time - 80, received: 100, receivedAt: time - 70 })]);
    threads.step(time);
    assert.equal(own()!.threads.filter(Boolean).length, 1);
  }
});

test('many connections share the threads that there are', () => {
  const { read, own } = setUp();
  const many = Array.from({ length: 40 }, (_, i) => connection(i, 'app', 'db'));
  read(1000, many);
  assert.equal(own()!.threads.length, MOST);
  assert.equal(own()!.open, 40);
  const shares = own()!.threads.map((thread) => thread!.connections);
  assert.ok(Math.max(...shares) - Math.min(...shares) <= 1, String(shares));
  read(1250, many.slice(0, 1));
  assert.equal(own()!.open, 1);
  assert.equal(own()!.threads.filter((thread) => thread!.released === Infinity).length, 1);
});

test('many requests one after the other need one thread, and those at the same time several', () => {
  const { threads, read } = setUp();
  read(1000, []);
  const inTurn = Array.from({ length: 200 }, (_, i) => connection(i, 'app', 'db', { opened: 1000 + i, closed: 1001 + i, sent: 10, sentAt: 1000 + i }));
  read(1250, inTurn);
  assert.equal(threads.bundles.get('app>db')!.threads.length, 1);
  const pairs = Array.from({ length: 200 }, (_, i) => connection(1000 + i, 'web', 'app', { opened: 1250 + i, closed: 1252 + i, sent: 10, sentAt: 1251 + i }));
  read(1500, pairs);
  assert.equal(threads.bundles.get('web>app')!.threads.length, 2);
  assert.equal(threads.bundles.get('web>app')!.open, 0);
});

test('refused connections count, and are forgotten after a while', () => {
  const { threads, read, run } = setUp();
  read(1000, []);
  for (const id of [1, 2, 3]) {
    const attempt = connection(id, 'app', 'db', { opened: 1000 + id * 100, closed: 1000 + id * 100, error: 'ECONNREFUSED', server: end('db', { port: 5432 }) });
    read(1000 + id * 250, [attempt]);
    read(1100 + id * 250, [attempt]);
  }
  assert.equal(threads.bundles.size, 0);
  const [refusal] = threads.refusals.values();
  assert.deepEqual([threads.refusals.size, refusal!.count, refusal!.target, refusal!.link?.id], [1, 3, 'db', 'app>db']);
  assert.ok(run(1800, 20_000)! < 5000, 'it stands still in between');
  threads.step(1300 + DELAY + 11_000);
  assert.equal(threads.refusals.size, 1);
  threads.step(1300 + DELAY + 12_100);
  assert.equal(threads.refusals.size, 0);
});

test('a refusal is over as soon as another attempt succeeds', () => {
  const { threads, read, run } = setUp();
  const server = end('db', { port: 5432 });
  read(1000, []);
  read(1250, [connection(1, 'app', 'db', { opened: 1100, closed: 1100, error: 'ECONNREFUSED', server })]);
  // Another port of the same container says nothing about this one.
  const other = connection(2, 'app', 'db', { opened: 1900, server: end('db', { port: 9187 }) });
  read(2000, [other]);
  threads.step(4000);
  assert.equal(threads.refusals.size, 1);
  read(4250, [other, connection(3, 'app', 'db', { opened: 4100, server })]);
  threads.step(4300);
  assert.equal(threads.refusals.size, 1, 'it stays until the new thread is there');
  assert.ok(run(4300, 20_000)! < 5500);
  assert.equal(threads.refusals.size, 0);
});

test('a program that looks for a port in its own container has no thread, but a reason', () => {
  const { threads, read } = setUp();
  read(1000, []);
  read(1250, [connection(1, 'app', 'app', { opened: 1100, closed: 1100, error: 'ECONNREFUSED', server: end('app', { address: '127.0.0.1', port: 5432 }) })]);
  assert.deepEqual([...threads.refusals.values()].map(({ target, link }) => [target, link]), [['app', undefined]]);
});
