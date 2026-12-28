// Debugs programs in a container, with the extension as the page gets it. This needs the engine and the machine, see
// tools/build.sh, and an image, which comes through $CAULDRON_MIRROR.

import { deepEqual, equal, match } from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { promisify } from 'node:util';
import { CauldronClient, type MachineProcess } from '@cauldron/api-client';
import { containerHost } from '@cauldron/node-api';
import { startContainer, type Container } from '../../debugging/test/container.ts';
import { TestWindow } from '../../debugging/test/vscode.ts';
import { FOLDER } from '../src/folder.ts';

const files: Record<string, string> = {
  'sum.js': `const list = [1, 2, 3];
function add(a, b) {
  const sum = a + b;
  return sum;
}
const sum = list.reduce(add);
console.log('The sum is', sum);
`,
  // Node.js runs this as it is.
  'shop/price.ts': `interface Item {
  name: string;
  price: number;
}

export function total(items: Item[], discount = 0): number {
  const sum = items.reduce((sum, { price }) => sum + price, 0);
  return sum * (1 - discount);
}
`,
  'shop/main.ts': `import { total } from './price.ts';

const cart = [{ name: 'Tea', price: 4 }, { name: 'Pot', price: 16 }];
console.log('Together', total(cart, 0.25));
`,
  // What a compiler has made of src/greet.ts.
  'compiled/src/greet.ts': `type Name = string;

export const greet = (name: Name) => {
  const text: string = \`Hello \${name}\`;
  return text;
};
console.log(greet('container'));
`,
  'compiled/dist/greet.js': `export const greet = (name) => {
    const text = \`Hello \${name}\`;
    return text;
};
console.log(greet('container'));
//# sourceMappingURL=greet.js.map
`,
  'compiled/dist/greet.js.map': JSON.stringify({ version: 3, file: 'greet.js', sourceRoot: '', sources: ['../src/greet.ts'], names: [], mappings: 'AAEA,MAAM,CAAC,MAAM,KAAK,GAAG,CAAC,IAAU,EAAE,EAAE;IAClC,MAAM,IAAI,GAAW,SAAS,IAAI,EAAE,CAAC;IACrC,OAAO,IAAI,CAAC;AAAA,CACb,CAAC;AACF,OAAO,CAAC,GAAG,CAAC,KAAK,CAAC,WAAW,CAAC,CAAC,CAAC' }),
  'shop/.env': 'CURRENCY=EUR\n',
  'shop/package.json': '{ "type": "module", "scripts": { "start": "node main.ts" } }',
  'compiled/package.json': '{ "type": "module" }',
  'parent.js': `const { spawnSync } = require('child_process');
const { stdout } = spawnSync(process.execPath, [__dirname + '/child.js']);
console.log('The child says', stdout.toString().trim());
`,
  'child.js': `const answer = 6 * 7;
console.log(answer);
`,
  'server.js': `const { createServer } = require('http');
const { total } = require('./total');
createServer((request, response) => {
  const count = Number(request.url.slice(1));
  response.end('The total is ' + total(count));
}).listen(3000);
`,
  'total.js': `exports.total = (count) => {
  const price = 5;
  return count * price;
};
`,
  'broken.js': `function parse(text) {
  const { length } = text;
  if (length === 0) return undefined;
  return JSON.parse(text);
}
try {
  parse('{');
} catch {}
const settings = parse('[1');
`,
};

/** For a PC that has much else to do. */
const patience = { timeout: 90_000 };

let container: Container;
let folder: string;
let window: TestWindow;

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'js-debug-'));
  // In a process of its own, because the bundler keeps its memory.
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../build.ts'), join(folder, 'extension')]);
  container = await startContainer({ folder: join(folder, 'engine'), image: 'node:24-alpine' });
  const write = async (path: string, content: string | Uint8Array) => {
    await container.host.files.createFolder(path.slice(0, path.lastIndexOf('/')));
    await container.host.files.write(path, typeof content === 'string' ? new TextEncoder().encode(content) : content);
  };
  await write(`${FOLDER}/bootloader.js`, readFileSync(new URL('../../../debugger/js/bootloader.js', import.meta.url)));
  for (const [name, content] of Object.entries(files)) await write(`/work/${name}`, content);
  window = new TestWindow('/work', container);
  await window.load(join(folder, 'extension'));
});

/** What a program in the container writes. */
async function outputOf(command: string, args: string[]): Promise<string> {
  const { stdout, stderr } = container.environment.spawn(command, args);
  void stderr.cancel();
  return (await new Response(stdout).text()).trim();
}

/** The first process that fits, as soon as there is one. */
async function processes(fits: (process: MachineProcess) => boolean): Promise<MachineProcess> {
  for (;;) {
    const found = (await new CauldronClient(container.connection).machine()).processes.find(fits);
    if (found) return found;
  }
}

after(async () => {
  await container?.close();
  await rm(folder, { recursive: true, force: true });
});

afterEach(() => window.reset());

test('stops at a breakpoint, shows and changes variables, and goes on', patience, async () => {
  window.breakpoints['/work/sum.js'] = [{ line: 3, condition: 'a > 1' }];
  const session = (await window.start({ type: 'node', request: 'launch', name: 'Sum', program: '${workspaceFolder}/sum.js' }))!;
  const stop = await window.stopped();
  equal(stop.place, '/work/sum.js:3');
  deepEqual(await stop.locals(), { a: '3', b: '3', this: 'global' });
  equal(await stop.evaluate('[a, b].map((value) => value * 2)'), '(2) [6, 6]');
  equal(await stop.set('a', '40 - 1'), '39');
  const next = await stop.step('next');
  equal(next.place, '/work/sum.js:4');
  equal((await next.locals()).sum, '42');
  await next.continue();
  await session.ended;
  match(window.output, /The sum is 42/);
});

test('stops in TypeScript that Node.js runs itself', patience, async () => {
  window.breakpoints['/work/shop/price.ts'] = [{ line: 8 }];
  const session = (await window.start({ type: 'node', request: 'launch', name: 'Shop', program: '${workspaceFolder}/shop/main.ts' }))!;
  const stop = await window.stopped();
  equal(stop.place, '/work/shop/price.ts:8');
  equal((await stop.locals()).sum, '20');
  const caller = await stop.step('stepOut');
  equal(caller.place, '/work/shop/main.ts:4');
  await caller.continue();
  await session.ended;
  match(window.output, /Together 15/);
});

test('stops in TypeScript that a compiler has translated', patience, async () => {
  window.breakpoints['/work/compiled/src/greet.ts'] = [{ line: 5 }];
  const session = (await window.start({ type: 'node', request: 'launch', name: 'Greet', program: '${workspaceFolder}/compiled/dist/greet.js', outFiles: ['${workspaceFolder}/compiled/dist/**/*.js'] }))!;
  const stop = await window.stopped();
  equal(stop.place, '/work/compiled/src/greet.ts:5');
  equal(await stop.evaluate('text', 'hover'), "'Hello container'");
  await stop.continue();
  await session.ended;
});

test('debugs the programs that a program starts', patience, async () => {
  window.breakpoints['/work/child.js'] = [{ line: 2 }];
  const session = (await window.start({ type: 'node', request: 'launch', name: 'Parent', program: '${workspaceFolder}/parent.js' }))!;
  const stop = await window.stopped();
  equal(stop.place, '/work/child.js:2');
  equal(await stop.set('answer', '43'), '43');
  await stop.continue();
  await session.ended;
  match(window.output, /The child says 43/);
});

/** Runs until `kill`. Nobody wants its output, but it only ends if somebody takes that. */
function runInBackground(command: string, ...args: string[]) {
  const program = container.environment.spawn(command, args);
  void program.stdout.cancel();
  void program.stderr.cancel();
  return program;
}

/** What server.js answers. */
const ask = (count: number) => outputOf('node', ['-e', `fetch('http://127.0.0.1:3000/${count}').then((response) => response.text()).then(console.log)`]);

test('attaches to a server, also after it has started again', patience, async () => {
  const { host } = container;
  const server = runInBackground('node', '--watch', '--inspect', 'server.js');
  window.breakpoints['/work/total.js'] = [{ line: 3 }];
  const connection = (await window.start({ type: 'node', request: 'attach', name: 'API', port: 9229, restart: true }))!;
  let program = await window.session((session) => session !== connection);
  await program.ready;
  let answer = ask(3);
  let stop = await window.stopped();
  equal(stop.place, '/work/total.js:3');
  await stop.set('count', '4');
  await stop.continue();
  equal(await answer, 'The total is 20');

  await host.files.write('/work/total.js', new TextEncoder().encode(files['total.js']!.replace('5', '6')));
  program = await window.session((session) => session !== connection && session !== program);
  await program.ready;
  answer = ask(3);
  stop = await window.stopped();
  equal((await stop.locals()).price, '6');
  await stop.continue();
  equal(await answer, 'The total is 18');

  // There is one debugger, whichever way comes second.
  const { pid } = await processes((process) => process.command.endsWith(' --inspect server.js') && !process.command.includes('--watch'));
  const attach = () => window.vscode.commands.executeCommand('cauldron.js-debug.attach', { container: container.environment.container, pid });
  equal(await attach(), false);
  await window.disconnect(connection);
  equal(await attach(), true);
  equal(await window.start({ type: 'node', request: 'attach', name: 'API', port: 9229 }), undefined);
  await window.disconnect(await window.session(({ name }) => name.startsWith('server.js')));
  equal(await ask(1), 'The total is 6');
  server.kill();
  await server.ended;
});

test('attaches to a server that knows nothing of debuggers, and to the next one after a change', patience, async () => {
  const { environment, host } = container;
  await host.files.write('/work/total.js', new TextEncoder().encode(files['total.js']!));
  const server = runInBackground('node', '--watch', 'server.js');
  while ((await ask(1)) !== 'The total is 5');
  const watcher = await server.pid;
  const child = await processes((process) => process.parent === watcher);
  window.breakpoints['/work/total.js'] = [{ line: 3 }];
  await window.vscode.commands.executeCommand('cauldron.js-debug.attach', { container: environment.container, pid: child.pid, watcher });
  let session = await window.session(({ name }) => name.startsWith('server.js'));
  await session.ready;
  let answer = ask(3);
  let stop = await window.stopped();
  equal(stop.place, '/work/total.js:3');
  await stop.continue();
  equal(await answer, 'The total is 15');

  await host.files.write('/work/total.js', new TextEncoder().encode(files['total.js']!.replace('5', '6')));
  session = await window.session((other) => other.name.startsWith('server.js') && other !== session);
  await session.ready;
  answer = ask(3);
  stop = await window.stopped();
  equal((await stop.locals()).price, '6');
  await stop.continue();
  equal(await answer, 'The total is 18');

  // Twice, and the second time as soon as the watcher sees changes again.
  const seen = new Set([(await processes((process) => process.parent === watcher)).pid]);
  for (const price of ['7', '8']) {
    await host.files.write('/work/total.js', new TextEncoder().encode(files['total.js']!.replace('5', price)));
    seen.add((await processes((process) => process.parent === watcher && !seen.has(process.pid) && process.listening.some(({ port }) => port === 3000))).pid);
  }
  session = await window.session(({ name }) => name === `server.js [${[...seen].at(-1)}]`);
  await session.ready;
  answer = ask(3);
  stop = await window.stopped();
  equal((await stop.locals()).price, '8');
  await stop.continue();
  equal(await answer, 'The total is 24');

  await window.disconnect(session);
  equal(await ask(1), 'The total is 8');
  server.kill();
  await server.ended;
});

test('attaches to a program in another container', patience, async () => {
  const { docker } = container;
  const { Id: api } = await docker.containers.create({ Image: 'node:24-alpine', WorkingDir: '/app', Cmd: ['sh', '-c', 'while [ ! -e server.js ]; do sleep 0.1; done; node server.js'], Labels: { 'com.docker.compose.service': 'api' } });
  await docker.containers.start(api);
  const other = await container.open(api);
  const host = containerHost(container.connection, other);
  for (const name of ['total.js', 'server.js']) {
    const text = new TextEncoder().encode(files[name]!);
    // The same in both places. Otherwise js-debug shows the other one, because that is what runs.
    await Promise.all([host.files.write(`/app/${name}`, text), container.host.files.write(`/work/${name}`, text)]);
  }
  const program = await processes((process) => process.container === api && process.listening.some(({ port }) => port === 3000));
  window.breakpoints['/work/total.js'] = [{ line: 3 }];
  await window.vscode.commands.executeCommand('cauldron.js-debug.attach', { container: api, pid: program.pid, localRoot: '/work', remoteRoot: '/app' });
  const session = await window.session(({ name }) => name.startsWith('server.js'));
  await session.ready;
  const { stdout, stderr } = other.spawn('node', ['-e', `fetch('http://127.0.0.1:3000/3').then((response) => response.text()).then(console.log)`]);
  void stderr.cancel();
  const stop = await window.stopped();
  equal(stop.place, '/work/total.js:3');
  equal(await stop.set('price', '7'), '7');
  await stop.continue();
  match(await new Response(stdout).text(), /The total is 21/);
  await window.disconnect(session);
  await docker.containers.remove(api, { force: true });
});

test('runs a script of the project in a terminal, and starts it again', patience, async () => {
  window.breakpoints['/work/shop/price.ts'] = [{ line: 8 }];
  const session = (await window.start({ type: 'node', request: 'launch', name: 'Shop', runtimeExecutable: 'npm', runtimeArgs: ['run', 'start'], cwd: '${workspaceFolder}/shop', console: 'integratedTerminal', envFile: '${workspaceFolder}/shop/.env' }))!;
  let stop = await window.stopped();
  equal(stop.place, '/work/shop/price.ts:8');
  equal(await stop.evaluate('process.env.CURRENCY'), "'EUR'");
  equal(await stop.set('sum', '100'), '100');
  await session.request('restart');
  stop = await window.stopped();
  equal((await stop.locals()).sum, '20');
  await stop.continue();
  await session.ended;
  const terminal = container.terminals.at(-1)!;
  match(terminal.output, /Together .*15/);
  // What comes after the program is a shell without the debugger.
  terminal.sendText('node -p "[1, 2].length, process.env.NODE_OPTIONS"; exit');
  await terminal.closed;
  match(terminal.output, /undefined/);
});

test('writes messages without stopping, and stops where a program fails', patience, async () => {
  window.breakpoints['/work/broken.js'] = [{ line: 3, logMessage: 'Reading {length}' }];
  window.exceptions = ['uncaught'];
  const session = (await window.start({ type: 'node', request: 'launch', name: 'Broken', program: '${workspaceFolder}/broken.js' }))!;
  const stop = await window.stopped();
  deepEqual([stop.reason, stop.place], ['exception', '/work/broken.js:4']);
  match(await stop.exception(), /SyntaxError/);
  await stop.continue();
  await session.ended;
  match(window.output, /Reading 1[^]*Reading 2/);
});
