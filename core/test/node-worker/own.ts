/**
 * Node's own tests, from the source that our Node is made of: each becomes one file, with Node's helpers for tests in it.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');

/** Before the options of a test. */
export const OPTIONS = '// Flags: ';

const FIXTURES = 'test/fixtures';

/** The files that these tests read, which they look for in /fixtures. */
export function fixturesOf(scripts: string[], folder: string): string[] {
  const text = scripts.map((path) => readFileSync(path, 'utf8')).join('\n');
  const names = new Set([...text.matchAll(/fixtures\d*\.(?:path|fileURL)\("\/?([\w.\/-]+)"\)/g)].map(([, name]) => name!));
  return [...names].filter((name) => statSync(join(folder, FIXTURES, name), { throwIfNoEntry: false })?.isFile());
}

/** Returns the files of the tests with these names, such as `blocklist` for test/parallel/test-blocklist.js, in `folder`. */
export async function ownTests(names: string[], folder: string): Promise<string[]> {
  // The archive is here since somebody has built our Node from it, and checked its digest then.
  const source = execFileSync('sh', ['source.sh'], { cwd: join(root, 'node'), encoding: 'utf8' }).trim();
  const version = /\/(\d+\.\d+\.\d+)-/.exec(source)![1]!;
  const archive = join(process.env.CAULDRON_MAIN!, `.cache/downloads/node-v${version}.tar.xz`);
  const all = names.map((name) => `test/parallel/test-${name}.js`);
  mkdirSync(folder, { recursive: true });
  execFileSync('tar', ['-xJf', archive, '-C', folder, '--strip-components', '1', ...['test/common', FIXTURES, ...all].map((path) => `node-v${version}/${path}`)]);
  // Otherwise they would be modules, as everything below our own package.json.
  writeFileSync(join(folder, 'package.json'), '{}');
  const { build } = createRequire(join(root, 'node/package.json'))('esbuild') as { build(options: object): Promise<unknown> };
  await build({
    entryPoints: all.map((path) => join(folder, path)), outdir: join(folder, 'whole'), outExtension: { '.js': '.cjs' },
    bundle: true, platform: 'node', format: 'cjs', logLevel: 'error', external: ['internal/*', 'node:*'],
  });
  return names.map((name, index) => {
    const whole = join(folder, `whole/test-${name}.cjs`);
    // A line says which options of Node a test needs, and it is only a comment for the bundler.
    const options = readFileSync(join(folder, all[index]!), 'utf8').split('\n').find((line) => line.startsWith(OPTIONS));
    if (options) writeFileSync(whole, `${options}\n${readFileSync(whole, 'utf8')}`);
    return whole;
  });
}
