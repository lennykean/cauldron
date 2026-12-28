// Where the files of the project are in its other containers.

import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { localOf, rootOf, rootsBetween, type Container } from '../src/running/containers.ts';
import { findCopy } from '../src/running/copies.ts';
import { whoListens } from '../src/running/ports.ts';

const VOLUME = '/var/lib/docker/volumes/shop/_data';
const mount = (Source: string, Destination: string) => ({ Source, Destination });
const own = [mount(VOLUME, '/workspaces/shop'), mount('', '/tmp'), mount('cauldron/tools', '/opt/cauldron')];

test('finds the folder that a service has mounted', () => {
  deepEqual(rootsBetween(own, [mount(VOLUME, '/app')]), [{ local: '/workspaces/shop', remote: '/app' }]);
  deepEqual(rootsBetween(own, [mount(`${VOLUME}/api`, '/app')]), [{ local: '/workspaces/shop/api', remote: '/app' }]);
});

test('finds it when the service has more than the window', () => {
  deepEqual(rootsBetween([mount(`${VOLUME}/api`, '/work')], [mount(VOLUME, '/app')]), [{ local: '/work', remote: '/app/api' }]);
});

test('leaves out what has nothing to do with the project', () => {
  deepEqual(rootsBetween(own, [mount('/var/lib/docker/volumes/db/_data', '/var/lib/postgresql'), mount(`${VOLUME}-old`, '/old'), mount('', '/tmp'), mount('cauldron/tools', '/opt/cauldron')]), []);
});

test('takes the innermost mount', () => {
  const roots = rootsBetween(own, [mount(VOLUME, '/app'), mount(`${VOLUME}/shared`, '/app/lib')]);
  equal(localOf('/app/api/server.js', roots), '/workspaces/shop/api/server.js');
  equal(localOf('/app/lib/price.js', roots), '/workspaces/shop/shared/price.js');
  equal(localOf('/usr/lib/other.js', roots), undefined);
  deepEqual(rootOf('/workspaces/shop/shared/price.js', roots), { local: '/workspaces/shop/shared', remote: '/app/lib' });
  equal(rootOf('/home/other.js', roots), undefined);
});

const files = (all: Record<string, string>) => async (paths: string[]) => paths.map((path) => all[path]);

test('finds the copy that an image has, by its content', async () => {
  const here = files({ '/workspaces/shop/api/app/main.py': '1', '/workspaces/shop/api/main.py': '2' });
  const find = (path: string, there: Record<string, string>) => findCopy(path, '/workspaces/shop', ['/srv/app', '/srv'], here, files(there));
  deepEqual(await find('/workspaces/shop/api/app/main.py', { '/srv/app/main.py': '1', '/srv/main.py': '3' }), { root: { local: '/workspaces/shop/api', remote: '/srv' }, isSame: true });
  deepEqual(await find('/workspaces/shop/api/main.py', { '/srv/main.py': '3' }), { root: { local: '/workspaces/shop/api', remote: '/srv' }, isSame: false });
  equal(await find('/workspaces/shop/api/main.py', {}), undefined);
  equal(await find('/usr/lib/main.py', { '/srv/main.py': '2' }), undefined);
});

test('finds who listens behind an address in launch.json', () => {
  const container = (id: string, service?: string, published: Container['published'] = []): Container => ({ id, name: `shop-${id}-1`, service, isRunning: true, roots: [], published });
  const containers = [container('dev'), container('api', 'api', [{ port: 5679, to: 5678 }]), container('worker', 'worker')];
  const process = (container: string, port: number) => ({ container, listening: [{ protocol: 'tcp' as const, address: '0.0.0.0', port }] });
  const processes = [process('dev', 3000), process('api', 5678), process('worker', 5680)];
  const find = (host: string, port: number) => {
    const { container, port: inside } = whoListens(host, port, containers, processes) ?? {};
    return container && [container.id, inside];
  };
  deepEqual(find('localhost', 3000), ['dev', 3000]);
  deepEqual(find('localhost', 5679), ['api', 5678]);
  deepEqual(find('127.0.0.1', 5680), ['worker', 5680]);
  deepEqual(find('api', 5678), ['api', 5678]);
  deepEqual(find('shop-api-1', 5679), ['api', 5678]);
  equal(find('localhost', 9999), undefined);
  equal(find('worker', 5678), undefined);
});
