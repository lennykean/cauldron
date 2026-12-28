// Runs the same scripts with Node and in our worker, and compares what the one that has started them sees. The files
// of the "container" are those of this PC.

import assert from 'node:assert/strict';
import { fork as nodeFork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { Worker as Thread } from 'node:worker_threads';
import type { Seat } from '@cauldron/sync-files';
import { vscodeDir } from '../../../editor/scripts/paths.mjs';
import { buildWorkers } from '../build.ts';
import { forkInWorker } from '../src/fork.ts';
import { PageWorker } from './page-worker.ts';

(globalThis as { Worker: unknown }).Worker = PageWorker;

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'node-worker-')));
const news = new SharedArrayBuffer(4);
const files = new Thread(new URL('../../sync-files/test/disk.ts', import.meta.url), { workerData: { root: '/', news }, execArgv: ['--disable-warning=ExperimentalWarning'] });

before(async () => {
  await Promise.all([buildWorkers(join(folder, 'built'), { minify: false }), once(files, 'message')]);
});
after(async () => {
  await files.terminate();
  rmSync(folder, { recursive: true });
});

function seat(): Seat {
  const { port1, port2 } = new MessageChannel();
  const place = { questions: port1, answers: new SharedArrayBuffer(1 << 20), news };
  files.postMessage({ ...place, questions: port2 } satisfies Seat, [port2 as any]);
  return place;
}

/** Something in the container has changed. */
async function tell(paths: string[] | null): Promise<void> {
  const before = Atomics.load(new Int32Array(news), 0);
  files.postMessage({ paths });
  while (Atomics.load(new Int32Array(news), 0) === before) await new Promise((resolve) => setTimeout(resolve, 5));
}

function write(tree: Record<string, string>, root = folder): void {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

interface Seen {
  messages: unknown[];
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
}
interface Running {
  send(message: unknown): void;
  input(text: string): void;
  kill(): void;
}
/** Called with each message, and first without one. */
type Script = (message: any, program: Running) => void;

async function withNode(script: string, args: string[], env: Record<string, string>, onMessage: Script): Promise<Seen> {
  const child = nodeFork(script, args, { env, cwd: folder, silent: true, execArgv: ['--stack-trace-limit=10'] });
  const seen: Seen = { messages: [], stdout: '', stderr: '', code: null, signal: null };
  child.stdout!.on('data', (data) => (seen.stdout += data));
  child.stderr!.on('data', (data) => (seen.stderr += data));
  const running: Running = { send: (message) => void child.send(message as object), input: (text) => void child.stdin!.write(text), kill: () => void child.kill() };
  child.on('message', (message) => {
    seen.messages.push(message);
    onMessage(message, running);
  });
  onMessage(undefined, running);
  [seen.code, seen.signal] = await once(child, 'close');
  return seen;
}

async function inWorker(script: string, args: string[], env: Record<string, string>, onMessage: Script): Promise<Seen> {
  await tell(null);
  const child = forkInWorker({ worker: join(folder, 'built/node-worker.js'), home: process.env.HOME!, user: 'root', seat }, script, args, { env, cwd: folder, execArgv: ['--stack-trace-limit=10'] });
  const messages: unknown[] = [];
  const input = child.stdin.getWriter();
  const running: Running = { send: child.send, input: (text) => void input.write(new TextEncoder().encode(text)), kill: () => child.kill('SIGTERM') };
  child.onMessage((message) => {
    messages.push(message);
    onMessage(message, running);
  });
  onMessage(undefined, running);
  const [stdout, stderr, ended] = await Promise.all([new Response(child.stdout as ReadableStream<Uint8Array<ArrayBuffer>>).text(), new Response(child.stderr as ReadableStream<Uint8Array<ArrayBuffer>>).text(), child.ended]);
  return { messages, stdout, stderr, ...ended };
}

async function compare(script: string, { args = [], env = {}, onMessage = () => {} }: { args?: string[]; env?: Record<string, string>; onMessage?: Script } = {}): Promise<Seen> {
  const file = join(folder, script);
  const wanted = await withNode(file, args, env, onMessage);
  // Only the first line of an error is the same: the rest says where Node's own code was.
  const plain = (seen: Seen) => ({ ...seen, stderr: seen.stderr.split('\n').filter((line) => /^\w*Error: |^said: /.test(line)) });
  assert.deepEqual(plain(await inWorker(file, args, env, onMessage)), plain(wanted));
  return wanted;
}

test('messages, outputs, and how a program ends', { timeout: 30_000 }, async () => {
  write({
    'talk.js': `
      process.stdout.write('started with ' + process.argv.slice(2).join() + '\\n');
      process.stderr.write('said: ' + process.env.WORD + '\\n');
      process.stdin.setEncoding('utf8').on('data', (text) => process.send({ input: text }));
      process.on('exit', (code) => console.error('said: exit', code, { a: [1] }));
      console.log('%s and %d', 'text', 2);
      process.on('message', (message) => {
        if (message === 'end') { process.exitCode = 3; process.exit(); }
        process.send({ got: message, cwd: process.cwd(), execArgv: process.execArgv, connected: process.connected, argv: process.argv.slice(1) });
      });
      setTimeout(() => process.send('ready'), 10).unref();
      setImmediate(() => process.send({ immediate: [Buffer.from('ü').length, typeof global, typeof setTimeout(() => {}, 0).unref] }));
    `,
  });
  const seen = await compare('talk.js', {
    args: ['one', 'two words'],
    env: { WORD: 'hello' },
    onMessage(message, program) {
      if (message === 'ready') program.send({ a: [1, null, 'ü'] });
      else if (message?.got) program.input('typed\n');
      else if (message?.input) program.send('end');
    },
  });
  assert.equal(seen.code, 3);
  assert.equal(seen.messages.length, 4);
});

test('errors that nobody catches', { timeout: 30_000 }, async () => {
  write({
    'throws.js': `process.send('before'); setTimeout(() => { throw new TypeError('Too late'); }, 10);`,
    'rejects.js': `process.send('before'); Promise.reject(new RangeError('Nobody waits'));`,
    'caught.js': `process.on('uncaughtException', (error) => { process.send(error.message); process.exit(5); }); setTimeout(() => { throw new Error('Caught at last'); }, 10);`,
    'nothing.js': `require('./no-such-file')`,
  });
  for (const script of ['throws.js', 'rejects.js', 'caught.js', 'nothing.js']) await compare(script);
});

test('a signal ends a program that is busy', { timeout: 30_000 }, async () => {
  write({ 'busy.js': `process.send('busy'); setTimeout(() => { for (;;); }, 50);` });
  const { signal } = await compare('busy.js', { onMessage: (message, program) => message && setTimeout(() => program.kill(), 200) });
  assert.equal(signal, 'SIGTERM');
});

test('finds modules as Node does', { timeout: 30_000 }, async () => {
  const json = JSON.stringify;
  write({
    'app/main.js': `
      const { createRequire } = require('module');
      const from = (place) => (place === '.' ? require : createRequire(__dirname + '/' + place));
      const results = {};
      for (const [place, name] of JSON.parse(process.argv[2])) {
        const load = from(place);
        const about = (run) => { try { return run(); } catch (error) { return error.code; } };
        results[place + ' > ' + name] = [about(() => load.resolve(name)), about(() => load(name)?.name ?? typeof load(name))];
      }
      const one = require('./cycle/one');
      process.send({ results, cycle: [one.fromTwo, one.done], main: require.main === module, cached: Object.keys(require.cache).length, paths: module.paths.slice(0, 2), builtins: [require('node:path') === require('path'), typeof require('fs').promises.readFile] }, () => process.exit());
    `,
    'app/cycle/one.js': `exports.done = false; exports.fromTwo = require('./two').seen; exports.done = true;`,
    'app/cycle/two.js': `exports.seen = require('./one').done;`,
    'app/file.js': `module.exports = { name: 'file' }`,
    'app/data.json': json({ name: 'data' }),
    'app/folder/index.js': `exports.name = 'folder'`,
    'app/with-main/package.json': json({ main: './lib' }),
    'app/with-main/lib/index.js': `exports.name = 'the main one'`,
    'app/wrong-main/package.json': json({ main: './nowhere.js' }),
    'app/wrong-main/index.js': `exports.name = 'the index'`,
    'app/shebang.js': `#!/usr/bin/env node\nexports.name = 'shebang'`,
    'app/node_modules/plain/package.json': json({ name: 'plain', main: 'main.js' }),
    'app/node_modules/plain/main.js': `exports.name = 'plain ' + require('nested').name`,
    'app/node_modules/plain/node_modules/nested/index.js': `exports.name = 'nested'`,
    'app/node_modules/plain/sub/file.js': `exports.name = 'plain sub'`,
    'app/node_modules/@scope/one/package.json': json({ exports: { '.': { import: './esm.mjs', browser: './wrong.js', require: './cjs.js' }, './features/*.js': './src/features/*.js', './features/private/*': null, './deep/*': { node: { default: './node/*.js' } }, './package.json': './package.json' }, imports: { '#inner': './src/inner.js', '#dep': { node: 'plain', default: './none.js' } }, name: '@scope/one' }),
    'app/node_modules/@scope/one/cjs.js': `exports.name = 'one ' + require('#inner').name + ' ' + require('#dep').name + ' ' + require('@scope/one/features/a.js').name`,
    'app/node_modules/@scope/one/src/inner.js': `exports.name = 'inner'`,
    'app/node_modules/@scope/one/src/features/a.js': `exports.name = 'feature a'`,
    'app/node_modules/@scope/one/src/features/private/b.js': '',
    'app/node_modules/@scope/one/node/x/y.js': `exports.name = 'deep'`,
    'app/node_modules/string-exports/package.json': json({ exports: './only.js' }),
    'app/node_modules/string-exports/only.js': `exports.name = 'only'`,
    'app/node_modules/.pnpm/linked@1/node_modules/linked/index.js': `exports.name = 'linked ' + require('beside').name`,
    'app/node_modules/.pnpm/linked@1/node_modules/beside/index.js': `exports.name = 'beside'`,
    'app/node_modules/broken.js': `throw Object.assign(new Error('broken'), { code: 'BROKEN' })`,
  });
  symlinkSync('.pnpm/linked@1/node_modules/linked', join(folder, 'app/node_modules/linked'));
  const names = ['./file', './file.js', './data', './folder', './folder/', './with-main', './wrong-main', './shebang', './nothing', '../app/file', 'plain', 'plain/sub/file', 'plain/sub', 'nested', '@scope/one', '@scope/one/features/a.js', '@scope/one/features/private/b.js', '@scope/one/features/none.js', '@scope/one/deep/x/y', '@scope/one/src/inner.js', '@scope/one/package.json', 'string-exports', 'string-exports/only.js', 'linked', 'broken', 'no-such-package', '#inner', 'fs', 'node:fs', 'node:nothing', join(folder, 'app/file')];
  const questions = [...names.map((name) => ['.', name]), ['node_modules/plain/main.js', 'nested'], ['node_modules/plain/main.js', '../../file'], ['node_modules/@scope/one/cjs.js', '#dep']];
  const { messages } = await compare('app/main.js', { args: [json(questions)] });
  assert.equal(Object.keys((messages[0] as { results: object }).results).length, questions.length);
});

/** TypeScript as VS Code has it. It is there wherever the editor is built. */
const tsserver = join(vscodeDir, 'extensions/node_modules/typescript/lib/tsserver.js');

test('a program watching many folders and files individually hears changes', async () => {
  const dirs: string[] = [];
  for (let i = 0; i < 60; i++) {
    const rel = `watchers/d${i}`;
    write({ [`${rel}/item.txt`]: `v0-${i}` });
    dirs.push(join(folder, rel));
  }
  write({
    'watchers/watch-many.js': `
      const fs = require('fs');
      const path = require('path');
      const dirs = JSON.parse(process.argv[2]);
      const watchers = [];
      for (const dir of dirs) {
        watchers.push(fs.watch(dir, (event, name) => process.send({ kind: 'dir', dir, event, name })));
        watchers.push(fs.watch(path.join(dir, 'item.txt'), (event, name) => process.send({ kind: 'file', dir, event, name })));
      }
      process.send({ ready: watchers.length });
    `,
  });
  await tell([folder]);
  const events: { kind: string; dir: string; event: string; name: string }[] = [];
  await inWorker(join(folder, 'watchers/watch-many.js'), [JSON.stringify(dirs)], {}, (message, program) => {
    if (!message) return;
    if (message.ready) {
      write({ 'watchers/d0/item.txt': 'v1-0' });
      void tell([dirs[0]!]);
      return;
    }
    events.push(message);
    if (events.length === 2) program.kill();
  });
  assert.deepEqual(events.map(({ kind, event, name }) => `${kind}:${event}:${name}`).sort(), ['dir:change:item.txt', 'file:change:item.txt']);
});

test('the real tsserver', { timeout: 120_000, skip: !existsSync(tsserver) && 'VS Code is not set up' }, async () => {
  write({
    'project/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'preserve', target: 'es2024', lib: ['es2024'], types: [], noEmit: true, paths: { '~/*': ['./src/*'] } }, include: ['src'] }),
    'project/src/main.ts': `import { greet } from '~/greet';\nimport { shared } from 'shared';\nimport { linked } from 'linked';\n\nconst text: number = greet(shared.name);\nlinked.toFixed().\n`,
    'project/src/greet.ts': `/** Says hello. */\nexport const greet = (name: string) => \`Hello \${name}\`;\n`,
    'packages/shared/package.json': JSON.stringify({ name: 'shared', types: './index.d.ts' }),
    'packages/shared/index.d.ts': `export declare const shared: { name: string };`,
    'project/node_modules/.pnpm/linked@1/node_modules/linked/index.d.ts': `export declare const linked: number;`,
  });
  symlinkSync('.pnpm/linked@1/node_modules/linked', join(folder, 'project/node_modules/linked'));
  symlinkSync('../../packages/shared', join(folder, 'project/node_modules/shared'));
  const file = join(folder, 'project/src/main.ts');
  const text = readFileSync(file, 'utf8');
  const place = (word: string, offset = 0) => {
    const lines = text.slice(0, text.indexOf(word) + offset).split('\n');
    return { file, line: lines.length, offset: lines.at(-1)!.length + 1 };
  };
  const questions: [string, object][] = [
    ['open', { file }],
    ['geterr', { files: [file], delay: 0 }],
    ['quickinfo', place('greet(', 1)],
    ['definitionAndBoundSpan', place('shared.', 1)],
    ['definitionAndBoundSpan', place('toFixed', 1)],
    ['completionInfo', place('.toFixed().', 11)],
    ['projectInfo', { file, needFileNameList: true }],
  ];
  /** What a client sees, without times and places that differ from one run to the next. */
  const talk = (): Script => {
    let open = 2;
    return (message, program) => {
      if (!message) questions.forEach(([command, args], seq) => program.send({ seq, type: 'request', command, arguments: args }));
      // The errors come after everything else.
      if (message?.command === 'projectInfo' || message?.event === 'requestCompleted') open--;
      if (open === 0) program.kill();
    };
  };
  const args = ['--useNodeIpc', '--disableAutomaticTypingAcquisition'];
  const answers = (seen: Seen) => {
    const all = seen.messages as { type: string; event?: string; command?: string; body?: any }[];
    const about = new Map(all.filter(({ command }) => command).map(({ command, body }, at) => [`${command} ${at}`, body]));
    const errors = Object.fromEntries(all.filter(({ event }) => /Diag$/.test(event ?? '')).map(({ event, body }) => [event, body.diagnostics]));
    return { about: [...about], errors };
  };
  const wanted = answers(await withNode(tsserver, args, { PATH: process.env.PATH! }, talk()));
  const found = answers(await inWorker(tsserver, args, { PATH: process.env.PATH! }, talk()));
  assert.deepEqual(wanted.errors.semanticDiag.map(({ code }: { code: number }) => code), [2322]);
  assert.deepEqual(found, wanted);
});

test('tsserver notices new files, replaced packages, and edited linked workspace packages', { timeout: 120_000, skip: !existsSync(tsserver) && 'VS Code is not set up' }, async () => {
  write({
    'watched/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'preserve', lib: ['es2024'], types: [], noEmit: true }, include: ['src'] }),
    'watched/src/main.ts': `import { late } from './late';\nimport { installed } from 'installed';\nimport { linked } from 'linked';\nconst a: number = late + installed;\nconst b: number = linked;\n`,
    'watched/node_modules/other/index.d.ts': 'export {};',
    'watched-pkg/index.d.ts': 'export declare const linked: string;',
  });
  symlinkSync('../../watched-pkg', join(folder, 'watched/node_modules/linked'));
  await tell([folder]);
  const file = join(folder, 'watched/src/main.ts');
  const codes: number[][] = [];
  const steps: { change?: () => Promise<void>; want: number[] }[] = [
    { want: [2307, 2307, 2322] },
    {
      change: async () => {
        write({ 'watched/src/late.ts': 'export const late = 1;' });
        await tell([join(folder, 'watched/src')]);
      },
      want: [2307, 2322],
    },
    {
      change: async () => {
        write({ 'watched/node_modules/installed/index.d.ts': 'export declare const installed: string;' });
        await tell([join(folder, 'watched/node_modules'), join(folder, 'watched/node_modules/installed')]);
      },
      want: [2322, 2322],
    },
    {
      change: async () => {
        // Package upgrade replaces the file (unlink + write with same byte length in the same millisecond),
        // as npm/pnpm and real Linux tsserver expect.
        rmSync(join(folder, 'watched/node_modules/installed/index.d.ts'));
        write({ 'watched/node_modules/installed/index.d.ts': 'export declare const installed: number;' });
        await tell([join(folder, 'watched/node_modules/installed')]);
      },
      want: [2322],
    },
    {
      change: async () => {
        // Linked workspace package edited in place: realpath is outside node_modules, so file watch catches it.
        write({ 'watched-pkg/index.d.ts': 'export declare const linked: number;' });
        await tell([join(folder, 'watched-pkg')]);
      },
      want: [],
    },
  ];
  let step = 0;
  let seq = 1;
  let tries = 0;
  const ask = (program: Running) => program.send({ seq: ++seq, type: 'request', command: 'geterr', arguments: { files: [file], delay: 0 } });
  await inWorker(tsserver, ['--useNodeIpc', '--disableAutomaticTypingAcquisition'], { PATH: process.env.PATH! }, (message, program) => {
    if (!message) {
      program.send({ seq: 1, type: 'request', command: 'open', arguments: { file } });
      ask(program);
    }
    if (message?.event !== 'semanticDiag') return;
    const got = message.body.diagnostics.map(({ code }: { code: number }) => code).sort();
    const expected = steps[step]!.want;
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      if (++tries > 40) {
        codes.push(got);
        return program.kill();
      }
      setTimeout(ask, 250, program);
      return;
    }
    codes.push(got);
    tries = 0;
    step++;
    if (step >= steps.length) return program.kill();
    void steps[step]!.change!().then(() => setTimeout(ask, 250, program));
  });
  assert.deepEqual(codes, steps.map(({ want }) => want));
});

test('fs.watchFile hears of a file behind a link, and of a link that leads elsewhere', { timeout: 30_000 }, async () => {
  write({ 'gl/two/real.json': '1', 'gl/rel1/config.json': '1', 'gl/rel2/config.json': '22', 'gl/one/x': '' });
  symlinkSync('../two/real.json', join(folder, 'gl/one/link.json'));
  symlinkSync('rel1', join(folder, 'gl/current'));
  write({
    'gl/watch.js': `
    const fs = require('fs');
    fs.watchFile(process.argv[2], { interval: 50 }, (now, last) => process.send({ link: [last.size, now.size] }));
    fs.watchFile(process.argv[3], { interval: 50 }, (now, last) => process.send({ way: [last.size, now.size] }));
    setTimeout(() => process.send({ ready: true }), 200);
  `,
  });
  await tell([folder]);
  const heard: unknown[] = [];
  await inWorker(join(folder, 'gl/watch.js'), [join(folder, 'gl/one/link.json'), join(folder, 'gl/current/config.json')], {}, (message, program) => {
    if (!message) return;
    if (!message.ready) return void heard.push(message);
    write({ 'gl/two/real.json': '1234' });
    rmSync(join(folder, 'gl/current'));
    symlinkSync('rel2', join(folder, 'gl/current'));
    void tell([join(folder, 'gl/two'), join(folder, 'gl')]).then(() => setTimeout(() => program.kill(), 1000));
  });
  assert.deepEqual(heard, [{ link: [1, 4] }, { way: [1, 2] }]);
});
