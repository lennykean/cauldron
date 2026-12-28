import type { ContainerDetails, ContainerSummary, EnvironmentLook } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { below, canRun, envWith, isCompose, mentionsOf, movedPorts, nameOfStack, overrideFor, overrideText, placeOfFile, textItem, textsOf, waitingOf } from './stack.ts';

const port = (outside: string | null, inside: number, more = {}) => ({ outside, inside, hostIp: null, protocol: 'tcp', ...more });
const container = (name: string, more = {}) => ({ name, image: name, build: null, starts: 'always' as const, waitsFor: [], ports: [], volumes: [], outside: [], ...more });
const lookOf = (more: Partial<EnvironmentLook>): EnvironmentLook => ({ name: null, file: 'compose.yaml', mistake: null, range: null, containers: [], absent: [], needs: [], hasWork: false, ...more });

const running = (name: string, HostPort: string, State = 'running') => {
  const summary = { Id: name, Names: [`/${name}`], State } as unknown as ContainerSummary;
  const details = { HostConfig: { PortBindings: { '80/tcp': [{ HostPort }] } } } as unknown as ContainerDetails;
  return { containers: [summary], details: new Map([[name, details]]), runs: [] };
};

test('knows a Compose file by its services', () => {
  assert.ok(isCompose('# My blog\nservices:\n  web:\n'));
  assert.ok(isCompose('{\n"services": {}}'));
  assert.ok(!isCompose('docker run nginx'));
  assert.ok(!isCompose('The services: web, api'));
});

test('a file has the name that Compose or Cauldron knows', () => {
  assert.equal(placeOfFile('stack.prod.yml', 'services:\n'), 'compose.yaml');
  assert.equal(placeOfFile('.cauldron', 'image: node\n'), '.cauldron');
  assert.equal(placeOfFile('values.yaml', 'image: node\n'), undefined);
});

test('finds a name that nothing else has', () => {
  const stack = { from: '', given: 'compose.yaml', items: [] };
  const look = lookOf({ containers: [container('web')] });
  const isTaken = (name: string) => ['web', 'web-2', 'blog'].includes(name);
  assert.equal(nameOfStack(stack, look, isTaken), 'web-3');
  assert.equal(nameOfStack(stack, { ...look, name: 'shop' }, isTaken), 'shop');
  assert.equal(nameOfStack({ ...stack, name: 'blog' }, look, isTaken), 'blog', 'what somebody has typed stays');
  assert.equal(nameOfStack(stack, undefined, isTaken), '');
});

test('only a folder with such a file can run by itself', () => {
  assert.ok(canRun([textItem('src/app.js', ''), textItem('docker-compose.yml', '')]));
  assert.ok(canRun([textItem('.cauldron', '')]));
  assert.ok(!canRun([textItem('examples/compose.yaml', '')]));
});

test('a taken port moves to one that nobody has and that the file does not want itself', () => {
  const containers = [container('web', { ports: [port('8080', 80), port('8443', 443)] }), container('admin', { ports: [port('8081', 8080)] })];
  assert.deepEqual(movedPorts(containers, running('nginx', '8080')), [{ container: 'web', was: '8080', now: '8082', owner: 'nginx' }]);
  assert.deepEqual(movedPorts(containers, running('nginx', '8080', 'exited')), [], 'what does not run has no port');
  const other = [container('dns', { ports: [port('8080', 53, { protocol: 'udp' })] }), container('any', { ports: [port(null, 80), port('8080-8090', 81)] })];
  assert.deepEqual(movedPorts(other, running('nginx', '8080')), []);
});

test('says the new numbers in the file that Compose reads next to its own', () => {
  const look = lookOf({ containers: [container('web', { ports: [port('8080', 80), port('5353', 53, { protocol: 'udp', hostIp: '127.0.0.1' }), port(null, 9000), port(null, 9001, { hostIp: '::1' })] }), container('db', { ports: [port('5432', 5432)] })] });
  assert.equal(
    overrideText(look, [{ container: 'web', was: '8080', now: '8081', owner: 'nginx' }]).split('\n').slice(1).join('\n'),
    'services:\n  "web":\n    ports: !override\n      - "8081:80"\n      - "127.0.0.1:5353:53/udp"\n      - "9000"\n      - "[::1]::9001"\n',
  );
  assert.equal(overrideFor(look, { 'compose.yaml': '' }), 'compose.override.yaml');
  assert.equal(overrideFor(lookOf({ file: 'docker-compose.yml' }), {}), 'docker-compose.override.yml');
  assert.equal(overrideFor(look, { 'compose.yaml': '', 'compose.override.yml': '' }), undefined, 'the project has one already');
  assert.equal(overrideFor(lookOf({ file: '.cauldron' }), {}), undefined);
});

test('finds what still says the old port', () => {
  const texts = { 'compose.yaml': 'services:\n  web:\n    environment:\n      PUBLIC_URL: http://localhost:8080\n      - API=http://127.0.0.1:80801\n    ports: ["8080:80"]\n', '.env': '# http://localhost:8080\nSITE="http://localhost:8080/"\n', 'README.md': 'http://localhost:8080' };
  assert.deepEqual(mentionsOf(texts, '8080'), [{ name: 'PUBLIC_URL', file: 'compose.yaml', line: 4 }, { name: 'SITE', file: '.env', line: 2 }]);
  const plain = { '.env': 'A=http://localhost\nB=http://localhost:3000\nC=http://localhost/x\nD=http://localhost.dev\nE=http://localhost:80/\n' };
  assert.deepEqual(mentionsOf(plain, '80').map(({ name }) => name), ['A', 'C', 'E']);
});

test('only waits for what it cannot start without', () => {
  const look = lookOf({
    containers: [container('web', { waitsFor: ['api'] }), container('api', { waitsFor: ['db'] }), container('db'), container('mail')],
    absent: [
      { kind: 'folder', name: 'api', example: null, isRequired: true, containers: ['api'] },
      { kind: 'folder', name: 'data', example: null, isRequired: false, containers: ['db'] },
      { kind: 'variable', name: 'TITLE', example: null, isRequired: false, containers: ['mail'] },
    ],
  });
  assert.deepEqual([...waitingOf(look, {})], [['api', 'api'], ['web', 'api']]);
  const needed = lookOf({ containers: look.containers, absent: [{ kind: 'variable', name: 'KEY', example: null, isRequired: true, containers: [] }] });
  assert.equal(waitingOf(needed, {}).size, 4, 'nobody can read the file without it');
  assert.equal(waitingOf(needed, { KEY: 'x' }).size, 0);
});

test('adds variables to what the file .env has', () => {
  assert.equal(envWith('A=1', { DB_PASSWORD: 'amber-kelp-5842', NOTE: 'two words', PRICE: "it's $5" }), `A=1\nDB_PASSWORD=amber-kelp-5842\nNOTE='two words'\nPRICE="it's \\$5"\n`);
});

test('the engine reads the settings of a folder, and only hears of the rest', async () => {
  const items = [{ path: 'src' }, textItem('src/large.bin', 'x'.repeat(100_000)), textItem('compose.yaml', 'services:'), textItem('.git/config', 'secret'), ...below('web/api', [textItem('Dockerfile', 'FROM busybox')])];
  assert.deepEqual(await textsOf(items), { 'src/large.bin': null, 'compose.yaml': 'services:', 'web/api/Dockerfile': 'FROM busybox' });
  assert.deepEqual(items.slice(4).map(({ path }) => path), ['web', 'web/api', 'web/api/Dockerfile']);
});
