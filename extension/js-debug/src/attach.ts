// Connects the debugger with Node.js programs that run already, in any container, without starting them again.
//
// The signal USR1 opens the inspector of a program. Through that, the same script runs there that comes first in
// programs with a debugger, so from then on this is one of them.

import * as vscode from 'vscode';
import { CauldronClient, type MachineProcess } from '@cauldron/api-client';
import { containerHost } from '@cauldron/node-api';
import bootloader from 'js-debug:bootloader';
import { Steps } from '@cauldron/debugging/steps';
import type { Environment } from '../../container-tools/api.ts';
import { FOLDER } from './folder.ts';
import { openHiddenTerminal, type Variables } from './hidden-terminal.ts';
import { debuggedAt, followers, isDebugged, listenIn, openInspector, type Place } from './inspectors.ts';
import { here, placeIn } from './tools.ts';
import type { WebSocketClient } from './websocket.ts';

export interface Wanted {
  container: string;
  /** The program to debug. */
  pid: number;
  /** What starts it again after a change, such as `node --watch`. The debugger then goes on with the next one. */
  watcher?: number;
  /** Where the files are, if not in the same place as in the editor. */
  localRoot?: string;
  remoteRoot?: string;
}

/** Where Node.js opens its inspector if nobody says anything else. */
const PORT = 9229;
/** Milliseconds. A busy program looks at its signals late. */
const PATIENCE = 10_000;
/** Milliseconds that a program can still live after the debugger has gone. */
const GOODBYE = 1500;
/** Milliseconds between two looks at the processes. */
const PAUSE = 200;

/** What the debugger is connected with, or was until it started again, as container and process. */
const attached = new Set<string>();

/** Sessions that somebody has started with a port, as launch.json can have it. */
const byPort = new Set<vscode.DebugSession>();
const portOf = ({ type, request, port, address = 'localhost', delegateId, __pendingTargetId }: vscode.DebugConfiguration): number | undefined =>
  /^(pwa-)?node$/.test(type) && request === 'attach' && /^(localhost|127\..*|::1)$/.test(address) && !delegateId && !__pendingTargetId ? Number(port ?? PORT) : undefined;

/** Two debuggers in one program get in each other's way. So whichever way comes second finds that there is one. */
export function watchPorts(container: string): vscode.Disposable[] {
  const provider: vscode.DebugConfigurationProvider = {
    async resolveDebugConfigurationWithSubstitutedVariables(_folder, configuration) {
      const port = portOf(configuration);
      const name = port === undefined ? undefined : debuggedAt(container, port);
      if (!name) return configuration;
      void vscode.window.showInformationMessage(`The debugger is connected to ${name} already. It stops where you click next to a line number.`);
      return undefined;
    },
  };
  return [
    ...['node', 'pwa-node'].map((type) => vscode.debug.registerDebugConfigurationProvider(type, provider)),
    vscode.debug.onDidStartDebugSession((session) => portOf(session.configuration) !== undefined && byPort.add(session)),
    vscode.debug.onDidTerminateDebugSession((session) => byPort.delete(session)),
  ];
}

/** Returns when the program stops at breakpoints, or at once with false if it has a debugger already. */
export async function attach({ container, pid, watcher, localRoot, remoteRoot }: Wanted): Promise<boolean> {
  const key = `${container}:${watcher ?? pid}`;
  const { tools, environment, place: own } = here!;
  const isOwn = container === environment.container;
  const cauldron = new CauldronClient(tools.connection);
  const list = async () => (await cauldron.machine()).processes.filter((process) => process.container === container);
  if (attached.has(key) || isDebugged(container, pid)) return false;
  attached.add(key);
  const steps = new Steps();
  try {
    const { command, listening } = (await list()).find((process) => process.pid === pid) ?? { command: '', listening: [] };
    const isConnected = isOwn && [...byPort].some(({ configuration }) => listening.some(({ port }) => port === portOf(configuration)));
    if (isConnected) {
      attached.delete(key);
      return false;
    }
    steps.done('processes');
    const other = isOwn ? environment : await tools.open(container);
    const place = isOwn ? own : placeIn(other);
    const script = isOwn ? `${FOLDER}/bootloader.js` : '/tmp/cauldron-debug-bootloader.js';
    if (!isOwn) await containerHost(tools.connection, other).files.write(script, new TextEncoder().encode(bootloader));

    const terminal = await openHiddenTerminal(vscode.workspace.workspaceFolders?.[0], { localRoot, remoteRoot });
    const variables = Object.fromEntries(Object.entries(terminal.variables).map(([name, value]) => [name, value.replaceAll(`${FOLDER}/bootloader.js`, script)]));
    const pipe = pipeIn(variables);
    steps.done('js-debug');
    if (!isOwn) await listenIn(place, pipe);

    const connect = (pid: number) => prepare({
      place,
      find: async () => (await list()).find((process) => process.pid === pid),
      findOnPort: async (port) => (await list()).find((process) => process.pid !== pid && process.listening.some((one) => one.port === port)),
      signal: () => sendSignal(other, pid),
    }, variables, steps);
    const end = () => {
      followers.delete(pipe);
      attached.delete(key);
      terminal.close();
    };
    const lives = async (pid: number) => (await list()).some((process) => process.pid === pid && process.state !== 'zombie');
    /** `ready` resolves when the program has its breakpoints, and `left` when the debugger is no longer there. */
    const begin = (pid: number) => {
      const [ready, left] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const timer = setTimeout(() => ready.reject(new Error('The debugger does not begin')), PATIENCE);
      // What this program starts can come and go as well.
      followers.set(pipe, { onReady: (hello) => hello.pid === pid && ready.resolve(), onLeave: (hello) => hello.pid === pid && left.resolve() });
      connect(pid).catch(ready.reject);
      left.promise.then(() => ready.reject(new Error('The debugger has gone')));
      let isWaiting = true;
      const settled = ready.promise.finally(() => {
        isWaiting = false;
        clearTimeout(timer);
      });
      // One that ends before it has said hello cannot say goodbye either.
      void (async () => {
        while (isWaiting && (await lives(pid))) await pause();
        ready.reject(new Error('The program has ended'));
      })().catch(ready.reject);
      return { ready: settled, left: left.promise };
    };
    /** js-debug can also let go of a program just before that ends. So this looks at the process itself. */
    const hasEnded = async (pid: number) => {
      for (const end = Date.now() + GOODBYE; Date.now() < end; await pause()) if (!(await lives(pid))) return true;
      return false;
    };
    const follow = async (left: Promise<void>) => {
      for (let last = pid; ; ) {
        await left;
        const next = watcher && (await hasEnded(last)) ? await nextOf(watcher, last, command, list) : undefined;
        if (!next) return end();
        last = next;
        const session = begin(next);
        // Somebody can save twice, and this one is gone before the debugger was there.
        left = session.ready.then(() => session.left, (error) => console.warn('The debugger could not follow', command, error));
      }
    };
    const { ready, left } = begin(pid);
    await ready.catch((error) => {
      end();
      throw error;
    });
    steps.done('breakpoints');
    follow(left).catch((error) => {
      console.error('The debugger does not follow', command, 'any more', error);
      end();
    });
    return true;
  } catch (error) {
    attached.delete(key);
    throw error;
  } finally {
    steps.tell(`Process ${pid}`);
  }
}

const pipeIn = ({ VSCODE_INSPECTOR_OPTIONS = '' }: Variables): string => (JSON.parse(VSCODE_INSPECTOR_OPTIONS.replace(/^:+/, '')) as { inspectorIpc: string }).inspectorIpc;

/** The program that comes in the place of `last`. Nothing if the watcher has ended, too. */
async function nextOf(watcher: number, last: number, command: string, list: () => Promise<MachineProcess[]>): Promise<number | undefined> {
  // A watcher whose program fails can wait for hours until somebody changes a file.
  for (let ms = PAUSE; ; ms = Math.min(ms * 1.2, 1000)) {
    const processes = await list();
    const parents = new Map(processes.map(({ pid, parent }) => [pid, parent]));
    if (!parents.has(watcher)) return undefined;
    const isBelow = (pid: number | undefined): boolean => pid !== undefined && (pid === watcher || isBelow(parents.get(pid)));
    const next = processes.find((process) => process.pid !== last && process.pid !== watcher && process.state !== 'zombie' && process.command === command && isBelow(process.pid));
    if (next) return next.pid;
    await pause(ms);
  }
}

const pause = (ms = PAUSE) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens the inspector. A program that does not listen to the signal yet would end from it. */
async function sendSignal(environment: Environment, pid: number): Promise<void> {
  const USR1 = 0x200;
  const script = `for i in $(seq 50); do
    caught=$(sed -n 's/^SigCgt:[[:space:]]*//p' "/proc/$1/status") || exit
    [ $((0x$caught & ${USR1})) != 0 ] && exec kill -s USR1 "$1"
    sleep 0.1
  done`;
  const { ended, stdout, stderr } = environment.spawn('sh', ['-c', script, 'sh', String(pid)]);
  await Promise.all([ended, stdout.cancel(), stderr.cancel()]);
}

interface Program {
  place: Place;
  find(): Promise<MachineProcess | undefined>;
  /** Another one in the same container that listens there. */
  findOnPort(port: number): Promise<MachineProcess | undefined>;
  signal(): Promise<void>;
}

async function prepare(program: Program, variables: Variables, steps: Steps): Promise<void> {
  let isNew = false;
  const begin = Date.now();
  // One that has just started can have a port before anybody answers there. The script does nothing at once, so it does
  // no harm to send it again.
  for (;; await pause()) {
    try {
      const found = await inspectorOf(program);
      isNew ||= found.isNew;
      steps.done('inspector');
      await evaluate(await openInspector(program.place, found.address), expression(variables, isNew));
      steps.done('script');
      return;
    } catch (error) {
      steps.done(`again after "${(error as Error).message}"`);
      // A program that has only just been connected gives the port back at once.
      const patience = error instanceof PortTaken ? GOODBYE : PATIENCE;
      if (Date.now() > begin + patience || !(await program.find())) throw error;
    }
  }
}

async function evaluate(inspector: WebSocketClient, expression: string): Promise<void> {
  const answer = new Promise<{ error?: object; result?: { exceptionDetails?: { exception?: { description?: string } } } }>((resolve) => {
    inspector.onMessage = (text) => {
      const message = JSON.parse(text);
      if (message.id === 1) resolve(message);
    };
    inspector.onClose = () => resolve({ error: { message: 'The program has ended' } });
  });
  // `require` is only there with the command line's functions.
  inspector.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, includeCommandLineAPI: true } }));
  const { error, result } = await answer;
  inspector.close();
  const problem = error ? JSON.stringify(error) : result?.exceptionDetails?.exception?.description;
  if (problem) throw new Error(problem);
}

/**
 * What the program does. Node.js could still be starting, and must not load its own modules out of order then. A timer
 * only runs after that. It also lets the inspector close, to free the port for the next program: that waits until nobody
 * is connected. The command line's functions are gone by then. Whatever happens, the program goes on.
 */
const expression = (variables: Variables, isNew: boolean) => `{
  const load = require;
  setTimeout(() => {
    try {
      Object.assign(process.env, ${JSON.stringify(variables)});
      ${isNew ? "load('inspector').close();" : ''}
      ${start(variables)}
    } catch (error) {
      console.error('The debugger could not start: ' + error);
    }
  });
}`;

const start = ({ VSCODE_INSPECTOR_OPTIONS = '' }: Variables) => {
  const options = { ...(JSON.parse(VSCODE_INSPECTOR_OPTIONS.replace(/^:+/, '')) as object), isRunning: true };
  return `delete globalThis.$jsDebugIsRegistered;
    process.env.VSCODE_INSPECTOR_OPTIONS = ${JSON.stringify(JSON.stringify(options))};
    new Function('require', ${JSON.stringify(bootloader)})(load);`;
};

/** The address of its inspector, and whether it was only opened for this. */
async function inspectorOf({ place, find, findOnPort, signal }: Program): Promise<{ address: string; isNew: boolean }> {
  const { command, listening } = (await find()) ?? { command: '', listening: [] };
  const wanted = Number(/--(?:inspect(?:-brk|-wait)?|inspect-port|debug-port)=(?:\S*:)?(\d+)/.exec(command)?.[1] ?? PORT);
  const isOpen = ({ port }: { port: number }) => port === wanted;
  if (listening.some(isOpen)) return { address: await addressOf(place, wanted), isNew: false };
  const holder = await findOnPort(wanted);
  if (holder) throw new PortTaken(`to stop here, start ${shortName(command)} with --inspect-port=0: ${shortName(holder.command)} has port ${wanted}`);
  // This one opens it itself. After a signal, it would look as if nobody else wanted it.
  const isAsked = /\s--inspect(-brk|-wait)?(=|\s|$)/.test(command);
  if (!isAsked) await signal();
  const before = new Set(listening.map(({ port }) => port));
  for (const end = Date.now() + PATIENCE; Date.now() < end; await pause()) {
    const process = await find();
    if (!process) throw new Error('The program has ended');
    // With port 0, it takes any that is free. Its own server can open one in the same moment, so this asks.
    for (const { port } of process.listening.filter((one) => (wanted ? isOpen(one) : !before.has(one.port)))) {
      const address = await addressOf(place, port).catch(() => undefined);
      if (address) return { address, isNew: !isAsked };
    }
  }
  throw new Error(`The program does not open its inspector on port ${wanted}`);
}

/** Another program in the container has the port, and this one cannot open its inspector. The message is for the line. */
class PortTaken extends Error {
  override name = 'PortTaken';
}

/** `server.js`. */
const shortName = (command: string) => command.split(' ').find((word) => /\.[cm]?[jt]sx?$/.test(word))?.split('/').at(-1) ?? command;

/** The inspector tells it to everybody who asks with HTTP. */
async function addressOf(place: Place, port: number): Promise<string> {
  const { readable, writable } = await place.connect(port);
  const writer = writable.getWriter();
  await writer.write(new TextEncoder().encode('GET /json/list HTTP/1.1\r\nHost: localhost\r\n\r\n'));
  const decoder = new TextDecoder();
  let text = '';
  for await (const data of readable) {
    text += decoder.decode(data, { stream: true });
    const [, address] = /"webSocketDebuggerUrl": "ws:\/\/[^/]*(\/[^"]+)"/.exec(text) ?? [];
    if (!address) continue;
    writer.close().catch(() => {});
    return `ws://127.0.0.1:${port}${address}`;
  }
  throw new Error(`There is no inspector on port ${port}`);
}
