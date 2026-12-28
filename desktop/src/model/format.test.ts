import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ago, amount, bytes, counted, duration, memory, memoryOf, percent, permissions, plural, shortId, spaceOf, took, when } from './format.ts';

test('sizes have three digits and the next unit before they get four', () => {
  assert.equal(bytes(0), '0 B');
  assert.equal(bytes(5), '5 B');
  assert.equal(bytes(812), '812 B');
  assert.equal(bytes(1500), '1.5 kB');
  assert.equal(bytes(999.9e3), '1 MB');
  assert.equal(bytes(58_430_000), '58.4 MB');
  assert.equal(bytes(1_420_000_000), '1.42 GB');
  assert.equal(memory(4 * 1024 ** 3), '4 GB');
  assert.equal(memory(312 * 1024 ** 2), '312 MB');
  assert.equal(memory(900_000), '1 MB');
});

test('percentages keep one digit until they are whole CPUs', () => {
  assert.equal(percent(0.003), '0.3%');
  assert.equal(percent(0.986), '98.6%');
  assert.equal(percent(1.424), '142%');
});

test('durations are rounded down', () => {
  assert.equal(duration(59_999), '59 s');
  assert.equal(duration(90 * 60_000), '1 h');
  assert.equal(duration(49 * 3_600_000), '2 days');
  assert.equal(ago(1000), 'just now');
});

test('a part has the unit of its whole, so that nothing jumps while it grows', () => {
  assert.equal(amount(900_000, 97_300_000), '1 of 97 MB');
  assert.equal(amount(81_200_000, 97_300_000), '81 of 97 MB');
  assert.equal(amount(1_200_000, 4_600_000), '1.2 of 4.6 MB');
  assert.equal(amount(310_000_000, 1_420_000_000), '0.3 of 1.4 GB');
  assert.equal(amount(0, 0), '0 of 0 B');
  assert.deepEqual(memoryOf(1.1 * 1024 ** 3, 4 * 1024 ** 3), { used: '1.1', total: '4 GB' });
  assert.deepEqual(memoryOf(0, 512 * 1024 ** 2), { used: '0.0', total: '512 MB' });
  assert.deepEqual(spaceOf(9_214_000_000, 38_100_000_000), { used: '9.2', total: '38.1 GB' });
  assert.deepEqual(spaceOf(1_500_000_000, 1_520_000_000), { used: '1.5', total: '1.52 GB' });
  assert.deepEqual(spaceOf(12_340_000_000, 60_000_000_000), { used: '12.3', total: '60 GB' });
});

test('clocks count whole seconds, and results are more exact', () => {
  assert.equal(counted(8_900), '8 s');
  assert.equal(counted(72_000), '1 min 12 s');
  assert.equal(counted(-5), '0 s');
  assert.equal(took(1_920), '1.9 s');
  assert.equal(took(14_400), '14 s');
  assert.equal(took(125_000), '2 min 5 s');
});

test('times that are long ago have the name of their day', () => {
  // A Wednesday
  const now = new Date(2026, 11, 23, 15, 0).getTime();
  const at = (...time: [number, number, number, number]) => when(new Date(...time).getTime(), now);
  assert.equal(at(2026, 11, 23, 14), '1 h ago');
  assert.equal(at(2026, 11, 23, 0), '15 h ago');
  assert.equal(at(2026, 11, 22, 23), 'yesterday');
  assert.equal(at(2026, 11, 21, 9), 'on Monday');
  assert.equal(at(2026, 11, 17, 9), 'on Thursday');
  assert.equal(at(2026, 11, 16, 9), 'on 16 Dec');
  assert.equal(at(2025, 10, 12, 9), 'on 12 Nov 2025');
  assert.equal(when(new Date(2026, 11, 22, 23, 58).getTime(), new Date(2026, 11, 23, 0, 3).getTime()), '5 min ago');
});

test('words follow their number', () => {
  assert.equal(plural(1, 'container'), '1 container');
  assert.equal(plural(1204, 'line'), '1,204 lines');
  assert.equal(shortId('sha256:0123456789abcdef'), '0123456789ab');
});

test('permissions look as in ls', () => {
  assert.equal(permissions('file', 0o644), '-rw-r--r--');
  assert.equal(permissions('directory', 0o1777), 'drwxrwxrwt');
  assert.equal(permissions('file', 0o4755), '-rwsr-xr-x');
  assert.equal(permissions('directory', 0o2700), 'drwx--S---');
  assert.equal(permissions('symlink', 0o777), 'lrwxrwxrwx');
});
