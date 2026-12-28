// What F5 offers in projects without a launch.json.

import { deepEqual, equal } from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { findStarts, type Files, type Start } from '../src/start/starts.ts';

const root = '/workspaces/shop';

/** A project in memory. The names are relative to its folder. */
function filesOf(contents: Record<string, string>): Files {
  const paths = new Map(Object.entries(contents).map(([name, text]) => [posix.join(root, name), text]));
  return {
    read: async (path) => paths.get(path),
    list: async (folder) => [...new Set([...paths.keys()].filter((path) => path.startsWith(`${folder}/`)).map((path) => path.slice(folder.length + 1).split('/')[0]!))],
  };
}

const starts = (contents: Record<string, string>, open?: string): Promise<Start[]> =>
  findStarts({ root, files: filesOf(contents), open: open === undefined ? undefined : { path: posix.join(root, open), text: contents[open]! } });

const labels = async (...args: Parameters<typeof starts>) => (await starts(...args)).map(({ label }) => label);

test('runs a script that is alone', async () => {
  const [start, ...others] = await starts({ 'sum.js': 'console.log(1 + 2);' }, 'sum.js');
  equal(others.length, 0);
  deepEqual(start!.config, { type: 'node', request: 'launch', name: 'node sum.js', console: 'integratedTerminal', skipFiles: ['<node_internals>/**', '**/node_modules/**'], program: `${root}/sum.js`, cwd: root });
});

test('prefers the app, and offers the file', async () => {
  const project = { 'package.json': '{ "scripts": { "build": "tsc", "start": "node src/main.js" } }', 'src/main.js': '' };
  deepEqual(await labels(project), ['npm run start']);
  deepEqual(await labels(project, 'src/main.js'), ['npm run start', 'node main.js']);
});

test('finds the apps in the folders of a project', async () => {
  const project = { 'api/package.json': '{ "scripts": { "dev": "node --watch server.js" } }', 'web/package.json': '{ "scripts": { "dev": "vite" } }', 'web/yarn.lock': '' };
  deepEqual((await starts(project)).map(({ label, from }) => [label, from]), [['npm run dev', 'api/package.json'], ['yarn run dev', 'web/package.json']]);
});

test('does not offer an app that the open file has nothing to do with', async () => {
  const project = { 'sum.js': '', 'README.md': '', 'api/package.json': '{ "scripts": { "start": "node main.ts" } }' };
  deepEqual(await labels(project, 'sum.js'), ['node sum.js']);
  deepEqual(await labels(project, 'README.md'), ['npm run start']);
});

test('begins with the tests in a file that has some', async () => {
  const project = (packages: object) => ({ 'package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: packages }), 'test/a.test.ts': '', 'node_modules/vitest/vitest.mjs': '' });
  deepEqual(await labels(project({}), 'test/a.test.ts'), ['node a.test.ts', 'npm run dev']);
  const [start] = await starts(project({ vitest: '4' }), 'test/a.test.ts');
  deepEqual([start!.config.program, start!.config.args], [`${root}/node_modules/vitest/vitest.mjs`, ['run', '--no-file-parallelism', `${root}/test/a.test.ts`]]);
});

test('knows the frameworks of Python', async () => {
  const fastapi = await starts({ 'pyproject.toml': '', 'app/main.py': 'from fastapi import FastAPI\n\napp = FastAPI(title="Shop")\n', 'app/prices.py': 'def total(): ...\n' }, 'app/prices.py');
  deepEqual(fastapi.map(({ label, from }) => [label, from]), [['uvicorn app.main:app --reload', 'app/main.py'], ['python prices.py', 'app/prices.py']]);
  equal((await starts({ 'app.py': 'server: Flask = Flask(__name__)\n' }))[0]!.label, 'flask --app app:server run --debug --no-debugger');
  equal((await starts({ 'manage.py': '' }))[0]!.config.django, true);
});

test('knows how tests in Python run', async () => {
  deepEqual(await labels({ 'tests/test_sum.py': 'def test_sum(): ...\n' }, 'tests/test_sum.py'), ['pytest test_sum.py']);
  const [start] = await starts({ 'test_sum.py': 'import unittest\n' }, 'test_sum.py');
  equal(start!.config.module, 'unittest');
});

test('offers what is right for the templates', async () => {
  const project = async (name: string): Promise<Record<string, string>> => {
    const folder = join(import.meta.dirname, '../../../templates', name);
    const names = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    return Object.fromEntries(await Promise.all(names.map(async (path) => [path.slice(folder.length + 1), await readFile(path, 'utf8')])));
  };
  deepEqual(await labels(await project('web-app'), 'api/src/tasks.ts'), ['npm run dev', 'node tasks.ts']);
  deepEqual(await labels(await project('web-app'), 'api/test/tasks.test.ts'), ['node tasks.test.ts', 'npm run dev']);
  deepEqual(await labels(await project('python-api'), 'app/tasks.py'), ['uvicorn app.main:app --reload', 'python tasks.py']);
});
