// Starts Python programs, and hears from each one, and from those that they start, as soon as Python runs there.

import * as vscode from 'vscode';
import type { Host } from '@cauldron/node-api';
import { containerHost } from '@cauldron/node-api/container-host';
import type { ContainerTools, Environment } from '../../../container-tools/api.ts';
import { randomText } from '../../../container-tools/src/random.ts';
import { Pipes, type Hello as AnyHello } from '../pipes.ts';
import type { Root } from '../running/containers.ts';
import { Terminals } from '../terminal.ts';
import type { PythonTools } from './tools.ts';
import { OWN } from './types.ts';

/** What debugger/python/sitecustomize.py says about its program. */
interface Hello extends AnyHello {
  /** Where pydevd listens, on 127.0.0.1. */
  port: number;
  /** The process that has started this one, if that is debugged as well. */
  opener?: number | null;
}

export interface Launch {
  command: string[];
  /** The Python in it. */
  python: string;
  cwd: string;
  env: Record<string, string | undefined>;
  /** On the tab, if it runs in a terminal. */
  terminal: string | undefined;
  isDebugged: boolean;
  /** Also the Python programs that it starts. */
  withChildren: boolean;
}

/** A program that runs already. */
export interface Running {
  pid: number;
  /** What starts it again after a change, such as `uvicorn --reload`. */
  watcher?: number;
  /** For its session. */
  name: string;
  /** The folder of the project. */
  folder: vscode.WorkspaceFolder | undefined;
  /** Where its files are, if not in the same place as in the editor. */
  roots: Root[];
}

/** One that has debugpy already, which waits on a port, as with `python -m debugpy --listen 5678`. */
export type Listening = Omit<Running, 'pid' | 'watcher'> & { port: number };

/** A program that has a debugger since `attach`, or all that one watcher has started. */
interface Group {
  pipe: string;
  /** Those that are connected, or soon. */
  pids: Set<number>;
  /** Who waits until one of them has its breakpoints. */
  waiting: Map<number, { resolve(): void; reject(error: unknown): void }>;
  opened: Promise<Opened>;
}

interface Opened {
  pipe: string;
  /** The folder with debugpy. */
  tools: string;
  /** For sitecustomize.py, as a text in Python. */
  options: string;
}

/** What a watcher runs before it starts the next program. It can still be waiting for that, so this file stays. */
const NEXT = (watcher: number) => `/tmp/cauldron-python-next-${watcher}.py`;

/**
 * Frameworks end their server with `sys.exit(3)` after a change. debugpy takes that for a mistake, and stops, if it does
 * not know that there is one. This also makes breakpoints in templates work, and does nothing in a program without them.
 */
const FRAMEWORK = (name: string) => (/(^|[\s/])manage\.py\b/.test(name) ? { django: true } : { jinja: true });

/** Milliseconds until a program has loaded the debugger. A busy one begins late. */
const PATIENCE = 20_000;

/** A program that runs. */
export interface Run {
  /** The port of its debugger. Rejects if it has ended without one. */
  readonly port: Promise<number>;
  /** Its exit code, if anybody knows it. */
  readonly ended: Promise<number | undefined>;
  kill(): void;
}

/** The same Python as in the program with the number `$1`. */
const PYTHON_OF = '"$(readlink /proc/$1/exe)"';
const pipePath = () => `/tmp/cauldron-python-${randomText().slice(0, 8)}`;

/** The Python programs in one container. */
export class PythonPrograms {
  readonly environment: Environment;
  readonly #isOwn: boolean;
  readonly #tools: PythonTools;
  readonly #host: Host;
  readonly #pipes: Pipes;
  readonly #terminals: Terminals;
  /** By the pipe and the number of the process. */
  readonly #sessions = new Map<string, vscode.DebugSession>();

  /** What has a debugger since `attach`, by the number of its watcher or its own. */
  readonly #groups = new Map<number, Group>();
  /** Who waits until a session has its breakpoints, by the port. */
  readonly #ready = new Map<number, () => void>();
  /** The ports of debuggers with which a session is connected. */
  readonly #connected = new Set<number>();

  /** `isOwn` says whether it is the container of this window. */
  constructor(tools: ContainerTools, python: PythonTools, environment: Environment, isOwn: boolean) {
    this.environment = environment;
    this.#tools = python;
    this.#isOwn = isOwn;
    this.#host = containerHost(tools.connection, environment);
    this.#pipes = new Pipes((script) => environment.spawn('sh', ['-c', script]));
    this.#terminals = new Terminals(tools, environment, this.#pipes);
  }

  async run({ command, python, cwd, env, terminal, isDebugged, withChildren }: Launch, session: vscode.DebugSession, onOutput: (stream: 'stdout' | 'stderr', text: string) => void): Promise<Run> {
    const pipe = pipePath();
    if (isDebugged) {
      const folder = await this.#tools.in(this.environment, '"$1"', python);
      const { PYTHONPATH = this.environment.env.PYTHONPATH } = env;
      env = { ...env, PYTHONPATH: [folder, PYTHONPATH].filter(Boolean).join(':'), CAULDRON_DEBUG: JSON.stringify({ pipe, children: withChildren }) };
    }
    const first = Promise.withResolvers<Hello>();
    let isRunning = false;
    const onHello = (hello: Hello) => {
      if (isRunning) return void this.#follow(hello, session);
      isRunning = true;
      this.#sessions.set(`${pipe}:${hello.pid}`, session);
      first.resolve(hello);
    };
    if (isDebugged) await this.#pipes.open(pipe, onHello);

    const { ended, kill } = terminal === undefined ? this.#start({ command, cwd, env }, onOutput) : await this.#terminals.run({ name: terminal, command, cwd, env });
    const forget = () => {
      if (isDebugged) this.#pipes.close(pipe);
      for (const key of this.#sessions.keys()) if (key.startsWith(`${pipe}:`)) this.#sessions.delete(key);
      first.reject(new Error('The program has ended before the debugger could connect with it. Its output says more.'));
    };
    ended.then(forget, (error: Error) => {
      first.reject(error);
      forget();
    });
    first.promise.catch(() => {});
    return { port: first.promise.then(({ port }) => port), ended, kill };
  }

  /**
   * Connects with a program that runs already, and with the next one that its watcher starts. Resolves when it stops at
   * breakpoints, or at once with false if it has a debugger.
   */
  async attach({ pid, watcher, name, folder, roots }: Running): Promise<boolean> {
    const key = watcher ?? pid;
    const group = this.#groups.get(key) ?? this.#openGroup(key, { watcher, name, folder, roots });
    if (group.pids.has(pid) || [...this.#sessions.keys()].some((one) => one.endsWith(`:${pid}`))) return false;
    group.pids.add(pid);
    try {
      const { pipe, tools, options } = await group.opened;
      const isReady = new Promise<void>((resolve, reject) => group.waiting.set(pid, { resolve, reject }));
      await this.#inject(pid, `${pipe}-${pid}.py`, tools, `load().start(dict(json.loads(${options}), running=True))`);
      await inTime(isReady, `The debugger does not begin in ${name}`);
      return true;
    } catch (error) {
      group.pids.delete(pid);
      if (!group.pids.size) this.#closeGroup(key);
      throw error;
    } finally {
      group.waiting.delete(pid);
    }
  }

  /** Whatever the watcher starts from now on says hello. Workers, as those of gunicorn, share one. */
  #openGroup(key: number, { watcher, name, folder, roots }: Omit<Running, 'pid'>): Group {
    const pipe = pipePath();
    const group: Group = { pipe, pids: new Set(), waiting: new Map(), opened: this.#prepare(key, watcher, pipe, (hello) => {
      const isWanted = group.pids.has(hello.pid) || !hello.opener || hello.opener === watcher;
      if (isWanted) group.pids.add(hello.pid);
      const onGone = () => isWanted && void this.#onGone(key, group, hello.pid, watcher);
      const { resolve, reject } = group.waiting.get(hello.pid) ?? { resolve: () => {}, reject: (error: unknown) => console.error('The debugger cannot follow', name, error) };
      this.#meet(hello, isWanted ? name : undefined, folder, roots, onGone).then(resolve, reject);
    }) };
    group.opened.catch(() => {});
    this.#groups.set(key, group);
    return group;
  }

  async #prepare(key: number, watcher: number | undefined, pipe: string, onHello: (hello: Hello) => void): Promise<Opened> {
    const tools = await this.#tools.in(this.environment, PYTHON_OF, String(key));
    await this.#pipes.open(pipe, onHello);
    // As a text in Python.
    const options = JSON.stringify(JSON.stringify({ pipe, children: true }));
    if (watcher) await this.#inject(watcher, NEXT(watcher), tools, `load().follow(json.loads(${options}))`, 'later');
    return { pipe, tools, options };
  }

  #closeGroup(key: number): void {
    const group = this.#groups.get(key);
    if (!group) return;
    this.#groups.delete(key);
    this.#pipes.close(group.pipe);
    this.#runs(key, `rm -f ${group.pipe}-*.py`).catch(() => {});
  }

  /**
   * The same with one that has debugpy already. Two debuggers would get in each other's way, and debugpy takes care of
   * all processes that the program starts. So there is only one connection, whichever of them somebody wants.
   */
  async join({ port, name, folder, roots }: Listening): Promise<boolean> {
    if (this.#connected.has(port)) return false;
    this.#connected.add(port);
    const isReady = new Promise<void>((resolve) => this.#ready.set(port, resolve));
    try {
      await inTime(Promise.all([isReady, vscode.debug.startDebugging(folder, this.#configuration({ name, port, roots }))]), `debugpy does not answer on port ${port}`);
      return true;
    } catch (error) {
      this.#connected.delete(port);
      throw error;
    } finally {
      this.#ready.delete(port);
    }
  }

  #configuration({ name, port, roots }: Pick<Listening, 'name' | 'port' | 'roots'>): vscode.DebugConfiguration {
    const place = this.#isOwn ? {} : { container: this.environment.container };
    const pathMappings = roots.map(({ local, remote }) => ({ localRoot: local, remoteRoot: remote }));
    return { type: OWN, request: 'attach', name, connect: { port }, internalConsoleOptions: 'neverOpen', ...FRAMEWORK(name), ...place, ...(pathMappings.length && { pathMappings }) };
  }

  async connect(port: number): ReturnType<Environment['connect']> {
    const connection = await this.environment.connect(port);
    this.#connected.add(port);
    return connection;
  }

  /** A session has let go of this port. */
  forget(port: number): void {
    this.#connected.delete(port);
  }

  /** The adapter says that a program has its breakpoints. */
  sayReady(port: number): void {
    this.#ready.get(port)?.();
    this.#ready.delete(port);
  }

  /** Runs one line in a program, with `load`, which returns sitecustomize.py. */
  async #inject(pid: number, file: string, tools: string, line: string, when = ''): Promise<void> {
    const script = `import json, os, sys
def load():
    import importlib.util
    spec = importlib.util.spec_from_file_location("cauldron_debug", "${tools}/sitecustomize.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
try:
    ${line}
except BaseException as error:
    sys.stderr.write("The debugger could not start: %s\\n" % error)
`;
    await this.#host.files.write(file, new TextEncoder().encode(script));
    // The same Python as in the program. Whoever may look into the program may do this.
    await this.#runs(pid, `${PYTHON_OF} -I ${tools}/attach.py "$1" ${file} ${when}`);
  }

  async #runs(pid: number, script: string): Promise<void> {
    const { ended, stdout, stderr } = this.environment.spawn('sh', ['-c', script, 'sh', String(pid)]);
    const [{ code }, text] = await Promise.all([ended, new Response(stderr).text(), stdout.cancel()]);
    if (code) throw new Error(text.trim().split('\n').at(-1) || `It ended with ${code}`);
  }

  /** A session for a program that has said hello after `attach`. Those that it starts are below it. */
  async #meet({ pipe, pid, opener, port }: Hello, name: string | undefined, folder: vscode.WorkspaceFolder | undefined, roots: Root[], onGone: () => void): Promise<void> {
    const parentSession = this.#sessions.get(`${pipe}:${opener}`);
    const isReady = new Promise<void>((resolve) => this.#ready.set(port, resolve));
    const ends = vscode.debug.onDidTerminateDebugSession((session) => {
      if (session.configuration.connect?.port !== port) return;
      ends.dispose();
      this.#sessions.delete(`${pipe}:${pid}`);
      onGone();
    });
    const starts = vscode.debug.onDidStartDebugSession((session) => {
      if (session.configuration.connect?.port === port) this.#sessions.set(`${pipe}:${pid}`, session);
    });
    try {
      await vscode.debug.startDebugging(folder, this.#configuration({ name: name ?? `Process ${pid}`, port, roots }), { parentSession });
      await isReady;
    } finally {
      starts.dispose();
    }
  }

  /** Has the program ended, and does something start it again? Otherwise nobody waits for it any more. */
  async #onGone(key: number, group: Group, pid: number, watcher: number | undefined): Promise<void> {
    group.pids.delete(pid);
    // It says goodbye before it has ended.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const lives = (number: number) => this.#runs(number, 'kill -0 "$1"').then(() => true, () => false);
    const isOver = !watcher || (await lives(pid)) || !(await lives(watcher));
    // Meanwhile, somebody can have connected it again.
    if (isOver && !group.pids.size && this.#groups.get(key) === group) this.#closeGroup(key);
  }

  /** Its output goes to the debug console. */
  #start({ command: [command, ...args], cwd, env }: Pick<Launch, 'command' | 'cwd' | 'env'>, onOutput: (stream: 'stdout' | 'stderr', text: string) => void): Omit<Run, 'port'> {
    const program = this.environment.spawn(command!, args, { cwd, env });
    program.stdin.close().catch(() => {});
    const show = async (stream: 'stdout' | 'stderr') => {
      for await (const text of program[stream].pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>)) onOutput(stream, text);
    };
    const outputs = [show('stdout'), show('stderr')];
    const ended = program.ended.then(async ({ code }) => {
      await Promise.allSettled(outputs);
      return code ?? undefined;
    });
    return { ended, kill: () => void program.pid.then((pid) => this.#host.killTree(pid, 'SIGKILL')).catch(() => {}) };
  }

  /** A program that another one has started gets a session of its own below it. */
  async #follow({ pipe, pid, opener, port }: Hello, root: vscode.DebugSession): Promise<void> {
    const parentSession = this.#sessions.get(`${pipe}:${opener}`) ?? root;
    const { justMyCode, showReturnValue, django, jinja, pathMappings, rules, type, container } = root.configuration;
    const configuration = { justMyCode, showReturnValue, django, jinja, pathMappings, rules, type, container, request: 'attach', name: `Process ${pid}`, connect: { port } };
    const started = vscode.debug.onDidStartDebugSession((session) => {
      if (session.configuration.connect?.port === port) this.#sessions.set(`${pipe}:${pid}`, session);
    });
    try {
      await vscode.debug.startDebugging(root.workspaceFolder, configuration, { parentSession, lifecycleManagedByParent: true, consoleMode: vscode.DebugConsoleMode.MergeWithParent });
    } finally {
      started.dispose();
    }
  }
}

function inTime<T>(work: Promise<T>, problem: string): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(problem)), PATIENCE);
  return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

/** Those of all containers that this window debugs. */
export class PythonContainers {
  readonly #tools: ContainerTools;
  readonly #python: PythonTools;
  readonly #programs = new Map<string, Promise<PythonPrograms>>();
  /** Those of the container of this window. */
  readonly own: PythonPrograms;

  constructor(tools: ContainerTools, python: PythonTools, environment: Environment) {
    this.#tools = tools;
    this.#python = python;
    this.own = new PythonPrograms(tools, python, environment, true);
  }

  /** Without a container, it is that of this window. */
  in(container: string = this.own.environment.container): Promise<PythonPrograms> {
    if (container === this.own.environment.container) return Promise.resolve(this.own);
    let programs = this.#programs.get(container);
    if (!programs) {
      programs = this.#tools.open(container).then((environment) => new PythonPrograms(this.#tools, this.#python, environment, false));
      this.#programs.set(container, programs);
      programs.catch(() => this.#programs.delete(container));
    }
    return programs;
  }

  /** debugpy starts the sessions for further processes itself. They are where the first one is. */
  of(session: vscode.DebugSession): Promise<PythonPrograms> {
    for (let one: vscode.DebugSession | undefined = session; one; one = one.parentSession) if (one.configuration.container) return this.in(one.configuration.container);
    return this.in();
  }
}
