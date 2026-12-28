import type { ContainerStats } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromTop } from './processes.ts';
import { roundUp } from './scale.ts';
import { Statistics } from './statistics.ts';

const line = (second: number, cpu: number, received: number): ContainerStats => ({
  read: `2026-12-23T14:02:0${second}.500000000Z`,
  cpu_stats: { cpu_usage: { total_usage: cpu * 1e9 }, online_cpus: 4 },
  memory_stats: { usage: 30_000_000, limit: 64_000_000, stats: { inactive_file: 6_000_000 } },
  networks: { eth0: { rx_bytes: received, tx_bytes: received * 2 }, eth1: { rx_bytes: 0, tx_bytes: 0 } },
  blkio_stats: { io_service_bytes_recursive: [{ op: 'read', value: 0 }, { op: 'Write', value: received * 10 }] },
  pids_stats: { current: 1 },
});

test('totals become speeds, from one line to the next', () => {
  const statistics = new Statistics();
  statistics.add(line(1, 5, 1000));
  assert.equal(statistics.latest.get(), undefined);
  statistics.add(line(3, 6, 5000));
  assert.deepEqual(statistics.latest.get(), { time: Date.parse('2026-12-23T14:02:03.500Z'), cpu: 0.5, memory: 24_000_000, received: 2000, sent: 4000, read: 0, written: 20_000 });
  assert.equal(statistics.limit, 64_000_000);
});

test('a restart does not look like a jump', () => {
  const statistics = new Statistics();
  statistics.add(line(1, 5, 1000));
  statistics.add(line(2, 6, 5000));
  statistics.add({ read: '0001-01-01T00:00:00Z', cpu_stats: { cpu_usage: { total_usage: 0 } }, memory_stats: {}, blkio_stats: {}, pids_stats: {} });
  assert.equal(statistics.latest.get(), undefined);
  statistics.add(line(5, 0.1, 10));
  statistics.add(line(6, 0.2, 10));
  assert.equal(Math.round(statistics.latest.get()!.cpu * 100), 10);
  assert.equal(statistics.latest.get()!.received, 0);
});

test('the list of docker top becomes a tree', () => {
  const rows = fromTop({
    Titles: ['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD'],
    Processes: [
      ['root', '900', '850', '0', '14:02', '?', '00:00:00', 'nginx: master process'],
      ['101', '950', '900', '0', '14:02', '?', '00:00:00', 'nginx: worker process'],
      ['root', '990', '850', '0', '14:05', '?', '00:00:00', 'sh'],
      ['101', '949', '900', '0', '14:02', '?', '00:00:00', 'nginx: worker process'],
    ],
  });
  assert.deepEqual(rows.map(({ pid, rails, user }) => [pid, rails, user]), [[900, [], 'root'], [949, [true], '101'], [950, [false], '101'], [990, [], 'root']]);
});

test('the top of a chart is a round number', () => {
  assert.deepEqual([0, 0.03, 0.1, 0.12, 0.5, 0.55, 1.01, 3.2].map((value) => roundUp(value, 'decimal', 0.05)), [0.05, 0.05, 0.1, 0.2, 0.5, 1, 1, 5]);
  assert.equal(roundUp(20 * 2 ** 20, 'binary', 1), 32 * 2 ** 20);
});
