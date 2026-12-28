// Which programs somebody could want to debug, by the list of processes.

import { deepEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { findPrograms, isFrom, type Process } from '../src/running/programs.ts';

const process = (pid: number, parent: number, command: string, { file, ports = [], cwd = '/work' }: { file?: string; ports?: number[]; cwd?: string } = {}): Process => ({
  pid, parent, command, file, cwd, listening: ports.map((port) => ({ protocol: 'tcp', address: '0.0.0.0', port })),
});
const node = '/usr/local/bin/node';

test('finds a server below npm, a shell and a watcher', () => {
  const programs = findPrograms([
    process(1, 0, 'sleep infinity', { file: '/bin/busybox' }),
    process(20, 0, 'npm run dev', { file: node }),
    process(31, 20, 'sh -c vite web & node --watch --inspect api/src/server.ts', { file: '/bin/busybox' }),
    process(32, 31, 'node /work/node_modules/.bin/vite web', { file: node, ports: [5173] }),
    process(33, 31, 'node --watch --inspect api/src/server.ts', { file: node }),
    process(44, 33, '/usr/local/bin/node --inspect api/src/server.ts', { file: node, ports: [9229, 3000] }),
  ]);
  deepEqual(programs, [
    { language: 'node', pid: 32, watchers: [], name: 'vite web', script: '/work/node_modules/.bin/vite', cwd: '/work', ports: [5173] },
    { language: 'node', pid: 44, watchers: [33], name: 'server.ts', script: '/work/api/src/server.ts', cwd: '/work', ports: [3000] },
  ]);
});

test('finds servers that change their title, and those that start others', () => {
  const programs = findPrograms([
    process(7, 0, 'next-server (v16.1.0)', { file: node, ports: [3000] }),
    process(8, 0, 'node cluster.js', { ports: [8080] }),
    process(9, 8, '/usr/local/bin/node /work/cluster.js'),
  ]);
  deepEqual(programs.map(({ pid, name, watchers }) => [pid, name, watchers]), [[7, 'next-server (v16.1.0)', []], [8, 'cluster.js', []], [9, 'cluster.js', [8]]]);
});

test('knows Python, and leaves out what serves the editor', () => {
  const programs = findPrograms([
    process(5, 0, '/work/.venv/bin/python /work/.venv/bin/uvicorn app.main:app --reload', { file: '/usr/local/bin/python3.13' }),
    process(6, 5, '/work/.venv/bin/python -c from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=5)', { file: '/usr/local/bin/python3.13', ports: [8000] }),
    process(7, 0, 'node /opt/pyright/langserver.index.js --stdio', { file: node }),
    process(8, 0, 'uv run pytest', { file: '/usr/bin/uv' }),
    process(9, 8, 'python3 -m pytest tests', { file: '/usr/local/bin/python3.13' }),
    process(10, 0, 'python3 -c import urllib.request; print(1)', { file: '/usr/local/bin/python3.13' }),
  ]);
  deepEqual(programs.map(({ language, pid, name, watchers, ports }) => [language, pid, name, watchers, ports]), [
    ['python', 6, 'uvicorn app.main:app --reload', [5], [8000]],
    ['python', 9, 'pytest tests', [], []],
  ]);
});

test('sees through debugpy, and knows where it waits', () => {
  // As the machine tells it.
  const python = { file: '/usr/local/bin/python3.13' };
  const pydevd = "/usr/local/bin/python -c import sys; sys.path.insert(0, r'/x/debugpy/_vendored/pydevd'); import pydevd; pydevd.settrace(host='127.0.0.1', port=32772); ";
  const programs = findPrograms([
    process(1, 0, 'python -m debugpy --listen 0.0.0.0:5678 --wait-for-client -m uvicorn main:app --reload', { ...python, ports: [8000] }),
    process(5, 1, '/usr/local/bin/python /usr/local/lib/python3.13/site-packages/debugpy/adapter --for-server 32769 --host 0.0.0.0 --port 5678 --server-access-token 35eb', { ...python, ports: [32772, 5678] }),
    process(14, 1, `${pydevd}from multiprocessing.resource_tracker import main;main(4)`, python),
    process(15, 1, `${pydevd}from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=5, pipe_handle=7) --multiprocessing-fork`, python),
  ]);
  deepEqual(programs.map(({ pid, name, watchers, debugpy }) => [pid, name, watchers, debugpy]), [[15, 'uvicorn main:app --reload', [1], 5678]]);
});

test('takes the processes that do the work, and not the one with the port', () => {
  const programs = findPrograms([
    process(1, 0, '/usr/local/bin/python3.13 /usr/local/bin/uvicorn main:app --port 8000 --reload', { ports: [8000] }),
    process(3, 1, '/usr/local/bin/python3.13 -c from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=5, pipe_handle=7) --multiprocessing-fork'),
    process(11, 0, '/usr/local/bin/python3.13 /usr/local/bin/gunicorn app:app', { ports: [8001] }),
    process(17, 11, '/usr/local/bin/python3.13 /usr/local/bin/gunicorn app:app'),
    process(18, 11, '/usr/local/bin/python3.13 /usr/local/bin/gunicorn app:app'),
    process(21, 0, 'python app.py', { ports: [5000] }),
    process(22, 21, 'python app.py'),
    process(31, 0, 'python jobs.py', { ports: [7000] }),
    process(32, 31, 'python -c from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=5)'),
  ]);
  deepEqual(programs.map(({ pid, watchers }) => [pid, watchers]), [[3, [1]], [17, [11]], [18, [11]], [22, [21]], [31, []], [32, [31]]]);
});

test('knows which files belong to a program', async () => {
  const [vite, server] = findPrograms([
    process(32, 1, 'node /work/node_modules/.bin/vite web', { file: node, ports: [5173] }),
    process(33, 1, 'node --env-file .env api/src/server.ts', { file: node, ports: [3000] }),
  ]);
  const files = new Set(['/work/package.json', '/work/api/package.json', '/work/web/package.json']);
  const isTheirs = (file: string) => Promise.all([vite!, server!].map((program) => isFrom(file, program, async (path) => files.has(path))));
  deepEqual(await isTheirs('/work/api/src/tasks.ts'), [false, true]);
  deepEqual(await isTheirs('/work/web/src/App.tsx'), [false, false]);
  deepEqual(await isTheirs('/work/api/node_modules/pg/index.js'), [false, false]);
  files.delete('/work/api/package.json');
  deepEqual(await isTheirs('/work/web/src/App.tsx'), [false, true]);
});

test('leaves a program alone that an installed debugpy has started', async () => {
  const debugpy = '/root/.cauldron/extensions/ms-python.debugpy/bundled/libs/debugpy';
  const programs = findPrograms([
    process(20, 0, `/usr/local/bin/python ${debugpy}/adapter`, { file: '/usr/local/bin/python3.13' }),
    process(30, 20, `/usr/local/bin/python ${debugpy}/adapter/../../debugpy/launcher 32774 -- /work/main.py`, { file: '/usr/local/bin/python3.13' }),
    process(31, 30, `/usr/local/bin/python -X frozen_modules=off ${debugpy}/adapter/../../debugpy/launcher/../../debugpy --connect 127.0.0.1:32773 --configure-qt none /work/main.py`, { file: '/usr/local/bin/python3.13' }),
  ]);
  deepEqual(await Promise.all(programs.map((program) => isFrom('/work/main.py', program, async () => false))), programs.map(() => false));
});
