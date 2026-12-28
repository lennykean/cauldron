// The small modules in the code are what their sources say. Needs wat2wasm, which
// tools/env.sh puts in PATH.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = (name: string) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));
const hasTool = spawnSync('wat2wasm', ['--version']).status === 0;

for (const [wat, script] of [['slots.wat', 'jit.ts'], ['copy.wat', 'memory.ts']]) {
  test(`${script} contains ${wat}`, { skip: !hasTool && 'there is no wat2wasm' }, () => {
    const module = execFileSync('wat2wasm', ['--enable-threads', source(wat), '-o', '-']).toString('base64');
    assert.ok(readFileSync(source(script), 'utf8').includes(`'${module}'`), `Put this in ${script}: ${module}`);
  });
}
