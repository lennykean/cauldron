// What the editor knows about a Compose file that is not complete yet.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { descriptionOf, keysNextTo, namesIn, pathAt, placeOfService, schemasAt } from '../src/compose-schema.ts';

/** The file up to this line, and the line. Whatever comes after it is below. */
const at = (before: string, after = '') => ({ lines: [...before.split('\n'), ...(after ? after.split('\n') : [])], line: before.split('\n').length - 1 });

const place = (before: string, after?: string) => {
  const { lines, line } = at(before, after);
  return pathAt(lines, line).join(' ');
};
const others = (before: string, after?: string) => {
  const { lines, line } = at(before, after);
  return [...keysNextTo(lines, line)].sort().join(' ');
};
const keysAt = (...path: string[]) => schemasAt(path).flatMap(({ properties }) => Object.keys(properties ?? {}));

test('finds the place of a line', () => {
  assert.equal(place('serv'), '');
  assert.equal(place('services:\n  web:\n    '), 'services web');
  assert.equal(place('services:\n  web:\n    image: nginx\n    po', '  db:'), 'services web');
  assert.equal(place('services:\n  web:\n    # a comment\n\n    healthcheck:\n      inter'), 'services web healthcheck');
  assert.equal(place('services:\n  web:\n    ports: []\nvolumes:\n  '), 'volumes');
  assert.equal(place('"services":\n  \'web\':\n    '), 'services web');
});

test('finds the place in a list, however far left it begins', () => {
  assert.equal(place('services:\n  web:\n    volumes:\n      - '), 'services web volumes -');
  assert.equal(place('services:\n  web:\n    volumes:\n    -'), 'services web volumes -');
  assert.equal(place('services:\n  web:\n    volumes:\n    - type: bind\n      sou'), 'services web volumes -');
  assert.equal(place('services:\n  web:\n    volumes:\n    - type: bind\n    im'), 'services web');
  assert.equal(place('include:\n- pa'), 'include -');
});

test('knows the keys that are there already', () => {
  assert.equal(others('services:\n  web:\n    image: nginx\n    ', '    ports:\n      - "80:80"\n  db:\n    build: .'), 'image ports');
  assert.equal(others('services:\n  web:\n    volumes:\n      - type: bind\n        source: .\n        ', '        target: /app\n      - read_only: true'), 'source target type');
  assert.equal(others('services:\n  web:\n    volumes:\n      - type: bind\n      - ', '        target: /app'), 'target');
});

test('finds the names in a part of the file', () => {
  const { lines } = at('services:\n  web:\n    image: nginx\n  # data\n  db:\n    image: postgres\n\nvolumes:\n  data:\n');
  assert.deepEqual(namesIn(lines, 'services'), ['web', 'db']);
  assert.deepEqual(namesIn(lines, 'volumes'), ['data']);
  assert.deepEqual(namesIn(lines, 'networks'), []);
});

test('knows what can stand where', () => {
  assert.ok(keysAt().includes('services'));
  assert.ok(keysAt('services', 'web').includes('depends_on'));
  assert.ok(keysAt('services', 'web', 'healthcheck').includes('interval'));
  assert.ok(keysAt('services', 'web', 'volumes', '-').includes('read_only'));
  assert.ok(keysAt('services', 'web', 'depends_on', 'db').includes('condition'));
  assert.deepEqual(keysAt('services', 'web', 'image'), []);
  assert.deepEqual(keysAt('nonsense', 'web'), []);
  assert.ok(schemasAt(['services', 'web', 'depends_on', 'db', 'condition']).some((schema) => schema.enum?.includes('service_healthy')));
  assert.match(descriptionOf(schemasAt(['services', 'web', 'image']))!, /image/);
});

test('finds a service in each file that writes about it', () => {
  const lines = ['name: shop', 'services:', '  # The front end', '  "web":', '    environment:', '      db: here', '  db:', '    image: postgres', 'volumes:', '  data:'];
  assert.deepEqual(placeOfService(lines, 'web'), { line: 3, column: 2 });
  // Not the variable with the same name.
  assert.deepEqual(placeOfService(lines, 'db'), { line: 6, column: 2 });
  assert.equal(placeOfService(lines, 'data'), undefined);
  assert.equal(placeOfService(['volumes:'], 'db'), undefined);
});
