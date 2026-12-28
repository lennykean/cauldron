import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connection, end, line } from './test-kit.ts';
import { DELAY, Traffic } from './traffic.ts';

test('a request walks through all containers, and its answer comes back the same way', () => {
  const traffic = new Traffic();
  assert.deepEqual(traffic.read(line(1000, [])), []);
  // All of this happened within ten milliseconds.
  const pulses = traffic.read(
    line(1250, [
      connection(1, null, 'web', { sent: 100, sentAt: 1100, received: 5000, receivedAt: 1110, opened: 1099 }),
      connection(2, 'web', 'app', { sent: 120, sentAt: 1102, received: 900, receivedAt: 1108, opened: 1101 }),
      connection(3, 'app', 'db', { sent: 60, sentAt: 1104, received: 400, receivedAt: 1106, opened: 1103 }),
    ]),
  );
  assert.deepEqual(
    pulses.map(({ link, reply }) => (reply ? `${link.server} to ${link.client}` : `${link.client} to ${link.server}`)),
    ['port/8080 to web', 'web to app', 'app to db', 'db to app', 'app to web', 'web to port/8080'],
  );
  assert.equal(pulses[0]!.start, 1100 + DELAY);
  for (const [i, pulse] of pulses.entries()) if (i) assert.equal(pulse.start, pulses[i - 1]!.end);
});

test('under constant load, the picture does not fall behind more and more', () => {
  const traffic = new Traffic();
  traffic.read(line(0, []));
  const waits = [];
  for (let i = 1; i < 60; i++) {
    const time = i * 250;
    const at = { sent: i * 1000, sentAt: time - 12, received: i * 9000, receivedAt: time - 2 };
    const inner = { sent: i * 1000, sentAt: time - 10, received: i * 9000, receivedAt: time - 4 };
    const pulses = traffic.read(line(time, [connection(1, null, 'web', at), connection(2, 'web', 'app', inner)]));
    assert.equal(pulses.length, 4);
    waits.push(pulses.at(-1)!.start - (time - 2) - DELAY);
  }
  assert.deepEqual(new Set(waits.slice(5)).size, 1, String(waits));
  assert.ok(waits.at(-1)! < 2000);
});

test('what was there before the first line, and what stays inside a container, does not travel', () => {
  const traffic = new Traffic();
  assert.deepEqual(traffic.read(line(1000, [connection(1, 'a', 'b', { sent: 100, sentAt: 900 })])), []);
  const local = [connection(1, 'a', 'b', { sent: 100, sentAt: 900 }), connection(2, 'a', 'a', { sent: 9, sentAt: 1100, opened: 1100 }), connection(3, 'a', 'b', { sent: 9, sentAt: 1100, opened: 1100, protocol: 'unix' })];
  assert.deepEqual(traffic.read(line(1250, local)), []);
  assert.deepEqual(traffic.read(line(1500, [connection(4, 'a', null, { sent: 40, sentAt: 1300, opened: 1300, server: end(null, { address: '127.0.0.11' }) })])), []);
});

test('hosts outside have their name', () => {
  const traffic = new Traffic();
  traffic.read(line(0, []));
  const [pulse] = traffic.read(line(250, [connection(1, 'app', null, { sent: 40, sentAt: 100, opened: 90, server: end(null, { address: '151.101.0.223', name: 'pypi.org' }) })]));
  assert.equal(pulse!.link.server, 'host/app/pypi.org');
});

test('speeds are the mean of the last two seconds', () => {
  const traffic = new Traffic();
  traffic.read(line(0, []));
  for (let time = 250; time <= 4000; time += 250) traffic.read(line(time, [connection(1, 'app', 'db', { sent: time, sentAt: time - 20, received: time * 10, receivedAt: time - 10 })]));
  assert.deepEqual(traffic.speedOf('app>db'), { sent: 1000, received: 10_000 });
  assert.deepEqual(traffic.speedOf('db>app'), { sent: 0, received: 0 });
  traffic.read(line(7000, [connection(1, 'app', 'db', { sent: 4000, received: 40_000 })]));
  assert.deepEqual(traffic.speedOf('app>db'), { sent: 0, received: 0 });
});

test('thousands of requests per second become a few pulses with all their bytes', () => {
  const traffic = new Traffic();
  traffic.read(line(0));
  const before = process.cpuUsage();
  for (let i = 1; i <= 40; i++) {
    const time = i * 250;
    const many = Array.from({ length: 1000 }, (_, n) => connection(i * 1000 + n, 'proxy', 'app', { opened: time - 240 + n / 5, closed: time - 239 + n / 5, sent: 100, received: 900, sentAt: time - 240 + n / 5, receivedAt: time - 239 + n / 5 }));
    const pulses = traffic.read(line(time, many));
    assert.ok(pulses.length <= 12, String(pulses.length));
    assert.equal(pulses.reduce((sum, { bytes }) => sum + bytes, 0), 1_000_000);
    assert.ok(pulses.every(({ start, end }) => start < end && start >= time - 240));
  }
  assert.deepEqual(traffic.speedOf('proxy>app'), { sent: 400_000, received: 3_600_000 });
  // Not the time on the clock, because other programs can need the CPU.
  assert.ok(process.cpuUsage(before).user < 1_000_000);
});
