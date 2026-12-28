// Debugs Python programs in a container, with the extension as the page gets it. This needs the engine and the machine,
// see tools/build.sh, and an image, which comes through $CAULDRON_MIRROR.

import { deepEqual, equal, match } from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { CauldronClient } from '@cauldron/api-client';
import { buildDebugger } from '../../../debugger/build.ts';
import { buildDebugging } from '../build.ts';
import { startContainer, type Container } from './container.ts';
import { TestWindow, type Session } from './vscode.ts';

const files: Record<string, string> = {
  'sum.py': `def add(numbers):
    total = 0
    for number in numbers:
        total += number
    return total


print("The sum is", add([1, 2, 3]))
`,
  '.env': 'GREETING="Hello there"\n',
  'greet.py': `import os
import sys

name = input("Who? ") if len(sys.argv) < 2 else sys.argv[1]
print(os.environ["GREETING"], name)
sys.exit(3)
`,
  'parent.py': `import subprocess
import sys

result = subprocess.run([sys.executable, "child.py"], capture_output=True, text=True)
print("The child says", result.stdout.strip())
`,
  'child.py': `answer = 6 * 7
print(answer)
`,
  'fork.py': `import os

pid = os.fork()
if pid == 0:
    word = "child"
    print("This is the", word)
else:
    os.waitpid(pid, 0)
    print("This is the parent")
`,
  'server.py': `from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        text = "Hello " + self.path[1:]
        self.send_response(200)
        self.end_headers()
        self.wfile.write(text.encode())

    def log_message(self, *_):
        pass


def serve():
    HTTPServer(("127.0.0.1", 3000), Handler).serve_forever()


if __name__ == "__main__":
    serve()
`,
  // As uvicorn does it with --reload.
  'like-flask.py': `import os
import subprocess
import sys
import threading
import time

from server import serve

if os.environ.get("IS_SERVER"):
    threading.Thread(target=serve, daemon=True).start()
    while not os.path.exists("changed"):
        time.sleep(0.1)
    os.remove("changed")
    sys.exit(3)
while subprocess.call([sys.executable, "like-flask.py"], env={**os.environ, "IS_SERVER": "yes"}) == 3:
    pass
`,
  'reload.py': `import multiprocessing
import time

from server import serve

if __name__ == "__main__":
    while True:
        process = multiprocessing.get_context("spawn").Process(target=serve)
        process.start()
        while process.is_alive():
            time.sleep(0.1)
`,
  'broken.py': `import json


def parse(text):
    return json.loads(text)


for text in ["[1]", "[1"]:
    print(len(parse(text)))
`,
};

/** For a PC that has much else to do. */
const patience = { timeout: 120_000 };

let container: Container;
let folder: string;
let window: TestWindow;

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'debugging-'));
  await buildDebugging(join(folder, 'extension'));
  container = await startContainer({ folder: join(folder, 'engine'), image: 'python:3.13-alpine' });
  const write = async (path: string, content: string | Uint8Array) => {
    await container.host.files.createFolder(path.slice(0, path.lastIndexOf('/')));
    await container.host.files.write(path, typeof content === 'string' ? new TextEncoder().encode(content) : content);
  };
  const tools = await buildDebugger();
  for (const entry of await readdir(tools, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) await write(`/opt/cauldron${path.slice(tools.length)}`, await readFile(path));
  }
  for (const [name, content] of Object.entries(files)) await write(`/work/${name}`, content);
  window = new TestWindow('/work', container);
  await window.load(join(folder, 'extension'));
});

after(async () => {
  await container?.close();
  await rm(folder, { recursive: true, force: true });
});

afterEach(() => window.reset());

const launch = (program: string, more: object = {}) => ({ type: 'debugpy', request: 'launch', name: program, program: `\${workspaceFolder}/${program}`, console: 'internalConsole', ...more });

test('stops at a breakpoint, shows and changes variables, and goes on', patience, async () => {
  window.breakpoints['/work/sum.py'] = [{ line: 4, condition: 'number == 3' }];
  const session = (await window.start(launch('sum.py')))!;
  const stop = await window.stopped();
  equal(stop.place, '/work/sum.py:4');
  deepEqual(stop.frames.map(({ name }) => name), ['add', '<module>']);
  const { number, total } = await stop.locals();
  deepEqual([number, total], ['3', '3']);
  equal(await stop.evaluate('total * 2'), '6');
  equal(await stop.set('total', '39'), '39');
  const next = await stop.step('next');
  equal(next.place, '/work/sum.py:3');
  await next.continue();
  await session.ended;
  match(window.output, /The sum is 42/);
});

test('runs in a terminal, with the variables of a file, and leaves a shell there', patience, async () => {
  window.breakpoints['/work/greet.py'] = [{ line: 5 }];
  const session = (await window.start(launch('greet.py', { console: 'integratedTerminal' })))!;
  const terminal = container.terminals.at(-1)!;
  terminal.sendText('Ada');
  const stop = await window.stopped();
  equal((await stop.locals()).name, "'Ada'");
  await stop.continue();
  equal((await session.event('exited')).exitCode, 3);
  await session.ended;
  match(terminal.output, /Who\? .*Hello there Ada/s);
  terminal.sendText('echo "$0 $CAULDRON_DEBUG."; exit');
  await terminal.closed;
  match(terminal.output, /sh \./);
});

test('debugs the programs that a program starts', patience, async () => {
  window.breakpoints['/work/child.py'] = [{ line: 2 }];
  const session = (await window.start(launch('parent.py')))!;
  const stop = await window.stopped();
  equal(stop.place, '/work/child.py:2');
  equal(stop.session.parentSession!.id, session.id);
  equal(await stop.set('answer', '43'), '43');
  await stop.continue();
  await session.ended;
  match(window.output, /The child says 43/);
});

test('debugs a process that comes from a fork', patience, async () => {
  window.breakpoints['/work/fork.py'] = [{ line: 6 }];
  const session = (await window.start(launch('fork.py')))!;
  const stop = await window.stopped();
  equal((await stop.locals()).word, "'child'");
  await stop.continue();
  await session.ended;
  // Nothing but what the program writes.
  equal(window.output, 'This is the child\nThis is the parent\n');
});

test('writes messages without stopping, and stops where a program fails', patience, async () => {
  window.breakpoints['/work/broken.py'] = [{ line: 5, logMessage: 'Reading {text}' }];
  window.exceptions = ['uncaught'];
  const session = (await window.start(launch('broken.py')))!;
  const stop = await window.stopped();
  deepEqual([stop.reason, stop.place], ['exception', '/work/broken.py:5']);
  match(await stop.exception(), /JSONDecodeError/);
  await stop.continue();
  await session.ended;
  match(window.output, /Reading \[1\][^]*Reading \[1/);
});

test('says why there is nothing to debug', patience, async () => {
  await window.start(launch('sum.py', { python: '/usr/bin/python9' })).then(
    () => Promise.reject(new Error('It started')),
    ({ message }: Error) => match(message, /python9/),
  );
});

/** Starts it, as somebody could have done it in a terminal, and waits for its first answer. */
async function serve(...args: string[]): Promise<{ stop(): Promise<void> }> {
  const program = container.environment.spawn('python3', args);
  void program.stdout.cancel();
  const errors = new Response(program.stderr).text();
  equal(await askUntilItRuns(''), 'Hello');
  return {
    async stop() {
      // Also what it has started.
      await container.host.killTree(await program.pid, 'SIGKILL');
      await program.ended;
      const text = await errors;
      if (text) throw new Error(text);
    },
  };
}

async function ask(name: string): Promise<string> {
  const { stdout, stderr } = container.environment.spawn('wget', ['-qO-', `http://127.0.0.1:3000/${name}`]);
  void stderr.cancel();
  return (await new Response(stdout).text()).trim();
}

async function askUntilItRuns(name: string): Promise<string> {
  for (;;) {
    const answer = await ask(name);
    if (answer) return answer;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const isIn = (program: RegExp) => ({ name }: Session) => program.test(name);

test('stops in a server that runs already, after one click', patience, async () => {
  const server = await serve('server.py');
  window.click('/work/server.py', 7);
  const session = await window.session(isIn(/server\.py/));
  await session.ready;
  const answer = ask('Ada');
  const stop = await window.stopped();
  equal(stop.place, '/work/server.py:7');
  equal(await stop.set('text', '"Bye"'), "'Bye'");
  await stop.continue();
  equal(await answer, 'Bye');
  await window.disconnect(session);
  equal(await ask('you'), 'Hello you');

  // The debugger is still in the program, and waits.
  window.click('/work/server.py', 7);
  const again = await window.session((other) => isIn(/server\.py/)(other) && other !== session);
  await again.ready;
  const later = ask('Eve');
  await (await window.stopped()).continue();
  equal(await later, 'Hello Eve');
  await window.disconnect(again);
  await server.stop();
});

test('goes on with Flask, whose reloader sleeps, and which ends with a special number', patience, async () => {
  const server = await serve('like-flask.py');
  window.click('/work/server.py', 7);
  const session = await window.session(isIn(/like-flask\.py/));
  await session.ready;
  await container.host.files.write('/work/changed', new Uint8Array());
  await (await window.session((other) => isIn(/like-flask\.py/)(other) && other !== session)).ready;
  const answer = askUntilItRuns('again');
  await (await window.stopped()).continue();
  equal(await answer, 'Hello again');
  await server.stop();
});

test('goes on with the next program after a change', patience, async () => {
  const server = await serve('reload.py');
  window.click('/work/server.py', 7);
  const session = await window.session(isIn(/reload\.py/));
  await session.ready;
  const { processes } = await new CauldronClient(container.connection).machine();
  await container.host.killTree(processes.find(({ command }) => command.includes('spawn_main'))!.pid, 'SIGKILL');
  await (await window.session((other) => isIn(/reload\.py/)(other) && other !== session)).ready;
  const answer = askUntilItRuns('again');
  const stop = await window.stopped();
  equal((await stop.locals()).text, "'Hello again'");
  await stop.continue();
  equal(await answer, 'Hello again');
  await server.stop();
});
