import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placesIn, resolvePath } from './places.ts';

/** What is a link, and where it leads to. */
const links = (text: string) => placesIn(text).map(({ from, to, place: { path, line, column } }) => [text.slice(from, to), path, line, ...(column ? [column] : [])]);

test('finds places in files as programs write them', () => {
  // Node.js
  assert.deepEqual(links('    at listen (/app/server.js:12:5)'), [['/app/server.js:12:5', '/app/server.js', 12, 5]]);
  assert.deepEqual(links('    at async file:///app/src/index.mjs:3:1'), [['file:///app/src/index.mjs:3:1', '/app/src/index.mjs', 3, 1]]);
  assert.deepEqual(links('/app/server.js:12'), [['/app/server.js:12', '/app/server.js', 12]]);
  // Compilers
  assert.deepEqual(links('src/main.go:7:2: undefined: x'), [['src/main.go:7:2', 'src/main.go', 7, 2]]);
  assert.deepEqual(links("src/app.ts(3,14): error TS2304: Cannot find name 'x'."), [['src/app.ts(3,14)', 'src/app.ts', 3, 14]]);
  assert.deepEqual(links('  --> src/main.rs:4:9'), [['src/main.rs:4:9', 'src/main.rs', 4, 9]]);
  assert.deepEqual(links('./web/App.vue:10:3 and ../lib/a-b.tsx:2'), [['./web/App.vue:10:3', './web/App.vue', 10, 3], ['../lib/a-b.tsx:2', '../lib/a-b.tsx', 2]]);
  // Python, Ruby and PHP
  assert.deepEqual(links('  File "/app/main.py", line 3, in <module>'), [['/app/main.py", line 3', '/app/main.py', 3]]);
  assert.deepEqual(links("app/models/cart.rb:41:in 'total'"), [['app/models/cart.rb:41', 'app/models/cart.rb', 41]]);
  assert.deepEqual(links('PHP Warning:  Undefined variable $x in /var/www/html/index.php on line 5'), [['/var/www/html/index.php on line 5', '/var/www/html/index.php', 5]]);
});

test('leaves alone what only looks like a file', () => {
  for (const text of [
    'connecting to db.internal:5432',
    'listening on http://localhost:3000/app.js:1',
    '10.0.0.4:43210 - "GET /index.html HTTP/1.1" 200',
    '    at node:internal/modules/run_main.js:12:3',
    '  File "<stdin>", line 1, in <module>',
    '\tat com.acme.Shop.main(Shop.java:12)',
    '2026-12-23 14:02:31.482 UTC [1] LOG',
    'version 1.2.3:4',
  ]) assert.deepEqual(links(text), [], text);
});

test('a relative path begins where the program was started', () => {
  assert.equal(resolvePath('/app', 'src/a.ts'), '/app/src/a.ts');
  assert.equal(resolvePath('/app/web', '../lib/./a.ts'), '/app/lib/a.ts');
  assert.equal(resolvePath('/app', '/etc/x.conf'), '/etc/x.conf');
  assert.equal(resolvePath('', 'a.py'), '/a.py');
});
