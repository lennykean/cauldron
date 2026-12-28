import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placesOf, type Change } from './inner-data.ts';

const changed = (...paths: string[]): Change[] => paths.map((Path) => ({ Path, Kind: 1 }));

test('finds the data of a program that does not say where it is', () => {
  assert.deepEqual(placesOf(changed('/var', '/var/lib', '/var/lib/charts', '/var/lib/charts/charts.db', '/var/lib/charts/plugins', '/var/lib/charts/plugins/a.json', '/run/charts.pid')), ['/var/lib/charts']);
  assert.deepEqual(placesOf(changed('/data', '/data/a', '/root/.config/x', '/root/.cache/y', '/data/b')), ['/data', '/root']);
});

test('what every start writes again is no data', () => {
  assert.deepEqual(placesOf(changed('/var/cache/web/client_temp', '/run/web.pid', '/etc/web/default.conf', '/tmp/x', '/var/log/web/error.log')), []);
  assert.deepEqual(placesOf([{ Path: '/data/a', Kind: 2 }]), []);
});
