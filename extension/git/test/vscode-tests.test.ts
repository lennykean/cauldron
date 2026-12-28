// VS Code's own tests for its Git extension, as far as they need no window. They run with what takes the place of
// Node's modules in the page, so they test src/node as well: the extension starts the Git of this computer through
// src/node/child_process.ts, and reads files through src/node/fs.ts. The tests themselves use Node.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rolldown } from 'rolldown';
import { vscodeDir } from '../../../editor/scripts/paths.mjs';
import { replacements, source, transform } from '../build.ts';
import { thisComputer } from './this-computer.ts';

/**
 * The others need a window, or the programs for logins that Cauldron has its own for. One needs neither, but takes
 * half a minute and has nothing to do with Node: workspaceFolderRepositories.
 */
const files = ['blame', 'cloneManager', 'decorationProvider', 'getGitFilePath', 'git', 'hover', 'notificationSecurity', 'repositoryCache', 'repositoryFileChange', 'timelineProvider', 'worktreeInclude', 'worktreeSymlink'];

const require = createRequire(join(vscodeDir, 'package.json'));
const tests = join(source, 'src/test');

const isThere = existsSync(join(vscodeDir, 'node_modules/mocha'));

test("VS Code's own tests", { skip: !isThere && 'VS Code is not there. In editor/: npm run setup' }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-git-tests-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const bundle = join(folder, 'tests.cjs');
  await build(bundle);

  const Mocha = require('mocha');
  const mocha = new Mocha({ ui: 'tdd', timeout: 20_000, reporter: 'dot' });
  mocha.suite.emit('pre-require', globalThis, bundle, mocha);
  const { start } = createRequire(import.meta.url)(bundle);
  const environment = await thisComputer();
  t.after(() => rm(environment.home, { recursive: true, force: true }));
  start(environment);

  const failures: string[] = [];
  let count = 0;
  await new Promise<void>((resolve) => {
    const runner = mocha.run(() => resolve());
    runner.on('pass', () => count++);
    runner.on('fail', (test: { fullTitle(): string }, error: Error) => failures.push(`${test.fullTitle()}: ${error.message}`));
  });
  t.diagnostic(`${count} tests passed`);
  assert.deepEqual(failures, []);
  assert.ok(count > 80);
});

async function build(file: string): Promise<void> {
  const entry = 'entry.ts';
  await using bundle = await rolldown({
    input: entry,
    platform: 'browser',
    tsconfig: join(source, 'tsconfig.json'),
    resolve: {
      alias: { vscode: join(import.meta.dirname, 'vscode.ts'), 'vscode-src': join(vscodeDir, 'src'), 'vscode-git-manifest': join(source, 'package.json') },
      extensionAlias: { '.js': ['.ts', '.js'] },
    },
    transform,
    plugins: [
      {
        name: 'tests',
        resolveId(name, importer) {
          if (name === entry) return entry;
          if (name === 'sinon') return { id: require.resolve(name), external: true };
          return isBuiltin(name) && importer?.startsWith(tests) ? { id: name, external: true } : replacements[name];
        },
        load(id) {
          if (id !== entry) return;
          return [
            ...files.map((name) => `import '${join(tests, `${name}.test.ts`)}';`),
            `import { setEnvironment } from '${join(import.meta.dirname, '../src/environment.ts')}';`,
            `import { process } from '${replacements.process}';`,
            'export function start(environment) { setEnvironment(environment); Object.assign(process.env, environment.env); }',
          ].join('\n');
        },
      },
    ],
  });
  await bundle.write({ file, format: 'cjs' });
}
