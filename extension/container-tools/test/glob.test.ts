// The patterns that VS Code's search and its settings use.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { glob } from '../src/glob.ts';

const cases: [pattern: string, fits: string[], doesNot: string[]][] = [
  ['**/node_modules', ['node_modules', 'node_modules/a/index.js', 'web/node_modules'], ['my_node_modules', 'node_modules2']],
  ['**/*.{ts,js}', ['a.ts', 'src/a.b.js'], ['a.tsx', 'src/ts', 'ajs']],
  ['src/*.ts', ['src/a.ts'], ['a.ts', 'src/lib/a.ts']],
  ['src/**', ['src/a.ts', 'src/lib/a.ts'], ['lib/src']],
  ['**/{compose,docker-compose}.{yaml,yml}', ['compose.yaml', 'app/docker-compose.yml'], ['my-compose.yaml']],
  ['a?.[ch]', ['ab.c', 'a1.h'], ['a.c', 'ab.o', 'a/.c']],
  ['[!.]*', ['a', 'a.b'], ['.env']],
  ['a,b (1)+$.txt', ['a,b (1)+$.txt'], ['a', 'a,b 1.txt']],
  ['a}', ['a}'], ['a']],
  ['{a', [], ['a', '{a']],
];

for (const [pattern, fits, doesNot] of cases) {
  test(pattern, () => {
    for (const path of fits) assert.match(path, glob(pattern));
    for (const path of doesNot) assert.doesNotMatch(path, glob(pattern));
  });
}
