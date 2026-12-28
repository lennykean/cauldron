// What a project says comes into a shell. The shell here is that of this computer.

import { deepEqual, equal } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { betweenQuotes, onlyListed } from '../src/rules.ts';

test('a script with an absurd name is one word for a shell, and nothing of it runs', () => {
  for (const name of ['greet', 'build:web', 'two words', '$(echo ran)', '`echo ran`', '$(echo${IFS}ran)', "a'$(echo ran)'b", 'a"$(echo ran)"b', '"quoted"', 'a\nb', '; echo ran', '--x $(echo ran)', '${command:x}', '\\', "'", '*', '~', '#']) {
    const value = betweenQuotes(name);
    const word = value === undefined ? name : `'${value}'`;
    equal(execFileSync('/bin/sh', ['-c', `printf '%s|' ${word}`], { encoding: 'utf8' }), `${name}|`);
    // VS Code puts values into this before the shell sees it.
    equal(word.includes('${command'), false);
  }
});

test('a setting with a list only has values from it', () => {
  const listed = onlyListed({ contributes: { configuration: { properties: { 'npm.packageManager': { enum: ['auto', 'npm', 'pnpm'], default: 'auto' }, 'npm.exclude': { default: '' } } } } });
  deepEqual([listed('npm.packageManager', 'pnpm'), listed('npm.packageManager', 'touch /tmp/x;'), listed('npm.exclude', 'any'), listed('other', 1)], ['pnpm', 'auto', 'any', 1]);
});
