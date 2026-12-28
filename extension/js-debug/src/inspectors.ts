// The way from a Node.js program in the container to the debugger in the page.
//
// js-debug listens on a Unix socket, and starts a second Node.js program next to each one that it debugs. That one
// connects the inspector of the program with the socket. Here, the debugger is in the page, and can reach the
// inspector itself. So the socket is a pipe with a name (a FIFO), where each program only writes one line that says
// where its inspector is. `bootloader.js` does that. The rest of js-debug's second program is `Target` below.

import type { Hello as AnyHello, Pipes } from '@cauldron/debugging/pipes';
import { createConnection, remember, setOnListen, type Socket } from '@cauldron/node-api';
import { WebSocketClient, type Streams } from './websocket.ts';

/** What `bootloader.js` writes. `pipe` is the path where js-debug listens. */
interface Hello extends AnyHello {
  id: string;
  /** The program that started this one, if that is debugged as well. */
  opener?: string;
  script: string;
  inspector: string;
  /** It was there before the debugger, and does not wait for it. */
  isRunning?: boolean;
  /** js-debug waits for a file with this path that says `about`. */
  aboutFile?: string;
  about: { cwd: string; processId: number; nodeVersion: string; architecture: string };
}

/** A container with programs that somebody debugs. */
export interface Place {
  /** The ID. */
  container: string;
  pipes: Pipes;
  connect(port: number): Promise<Streams>;
}

/** Is js-debug making a server that only VS Code connects to? */
let isForWindow = false;

/** For what makes a server that no program in the container has to find. */
export function insideWindow<T>(run: () => T): T {
  isForWindow = true;
  try {
    return run();
  } finally {
    isForWindow = false;
  }
}

/** Other containers whose programs come to one of these pipes as well. */
const others = new Map<string, Place[]>();

/** From now on, js-debug's sockets are pipes in this container. */
export function connectInspectors(place: Place): void {
  setOnListen((path) => {
    if (isForWindow || !path.includes('node-cdp')) return undefined;
    const close = () => {
      for (const { pipes } of [place, ...(others.get(path) ?? [])]) pipes.close(path);
      others.delete(path);
    };
    return { ready: place.pipes.open<Hello>(path, (hello) => meet(hello, place)), close };
  });
}

/** Programs of another container can say hello to the same debugger. */
export async function listenIn(place: Place, path: string): Promise<void> {
  others.set(path, [...(others.get(path) ?? []), place]);
  await place.pipes.open<Hello>(path, (hello) => meet(hello, place));
}

/** The programs that js-debug knows now. */
const targets = new Set<Target>();

export const isDebugged = (container: string, pid: number): boolean => [...targets].some((target) => target.is(container, pid));

/** The program with its inspector on this port, by the name of its file. */
export const debuggedAt = (container: string, port: number): string | undefined => [...targets].find((target) => target.isAt(container, port))?.name;

/** Who wants to know about the programs that come to a pipe, by its path. */
export const followers = new Map<string, Follower>();

export interface Follower {
  /** The program has all breakpoints. */
  onReady(hello: Hello): void;
  onLeave(hello: Hello): void;
}

/** A program has started, and waits for the debugger. */
function meet(hello: Hello, place: Place): void {
  if (hello.aboutFile) remember(hello.aboutFile, JSON.stringify(hello.about));
  const socket = createConnection(hello.pipe);
  // js-debug has stopped listening in the meantime. Without a debugger, the program can go on.
  socket.once('error', () => void release(place, hello.inspector));
  socket.once('connect', () => void new Target(hello, place, socket));
}

export async function openInspector(place: Place, address: string): Promise<WebSocketClient> {
  const { port, pathname } = new URL(address);
  return WebSocketClient.open(await place.connect(Number(port)), pathname);
}

async function release(place: Place, address: string): Promise<void> {
  const inspector = await openInspector(place, address);
  inspector.send(JSON.stringify({ id: 1, method: 'Runtime.runIfWaitingForDebugger' }));
  inspector.onMessage = () => inspector.close();
}

/**
 * One program as js-debug knows it: a "target" of Chrome's protocol that somebody can attach to. Everything else goes
 * directly to the inspector and back.
 */
class Target {
  readonly #hello: Hello;
  readonly #place: Place;
  readonly #socket: Socket;
  #inspector: WebSocketClient | undefined;
  #rest = '';
  /** What arrives while the connection opens. */
  #isOpening = false;
  #waiting: string[] = [];

  constructor(hello: Hello, place: Place, socket: Socket) {
    this.#hello = hello;
    this.#place = place;
    this.#socket = socket;
    targets.add(this);
    const { id: targetId, opener: openerId, pid: processId, script, inspector } = hello;
    const processInspectorPort = Number(new URL(inspector).port);
    // js-debug says the same of programs that run already. Otherwise it does not begin.
    const targetInfo = { targetId, processId, type: 'waitingForDebugger', title: script, url: `file://${script}`, openerId, attached: true, canAccessOpener: false, processInspectorPort };
    this.#tell({ method: 'Target.targetCreated', params: { targetInfo } });
    const decoder = new TextDecoder();
    socket.on('data', (data: Uint8Array) => {
      const messages = (this.#rest + decoder.decode(data, { stream: true })).split('\0');
      this.#rest = messages.pop()!;
      for (const message of messages) this.#receive(message);
    });
    socket.once('close', () => {
      targets.delete(this);
      this.#inspector?.close();
      followers.get(hello.pipe)?.onLeave(hello);
    });
    socket.once('error', () => {});
  }

  is(container: string, pid: number): boolean {
    return this.#place.container === container && this.#hello.pid === pid;
  }

  isAt(container: string, port: number): boolean {
    return this.#place.container === container && Number(new URL(this.#hello.inspector).port) === port;
  }

  get name(): string {
    return this.#hello.script.split('/').at(-1)!;
  }

  #tell(message: object): void {
    this.#pass(JSON.stringify(message));
  }

  #pass(message: string): void {
    if (this.#socket.writable) this.#socket.write(`${message}\0`);
  }

  #receive(message: string): void {
    if (this.#isOpening) {
      this.#waiting.push(message);
      return;
    }
    if (/"Target\.(attachTo|detachFrom)Target"/.test(message)) {
      const { id, method } = JSON.parse(message) as { id: number; method: string };
      if (method === 'Target.attachToTarget') return void this.#attach(id);
      if (method === 'Target.detachFromTarget') {
        const inspector = this.#inspector;
        this.#inspector = undefined;
        inspector?.close();
        this.#tell({ id, result: {} });
        // js-debug has asked for more by now, and waits for that until the connection ends.
        return this.#leave();
      }
    }
    this.#inspector?.send(message);
    // It comes after the breakpoints, also if the program was running all the time.
    if (message.includes('"Runtime.runIfWaitingForDebugger"')) followers.get(this.#hello.pipe)?.onReady(this.#hello);
  }

  async #attach(id: number): Promise<void> {
    this.#isOpening = true;
    try {
      const inspector = await openInspector(this.#place, this.#hello.inspector);
      this.#inspector = inspector;
      inspector.onMessage = (message) => this.#pass(message);
      inspector.onClose = () => {
        if (this.#inspector === inspector) this.#leave();
      };
      // js-debug has to look at what such a program has loaded so far.
      this.#tell({ id, result: { sessionId: this.#hello.id, ...(this.#hello.isRunning && { __dynamicAttach: true }) } });
    } catch {
      this.#leave();
    }
    this.#isOpening = false;
    for (const message of this.#waiting.splice(0)) this.#receive(message);
  }

  /** The program has ended. */
  #leave(): void {
    const { id: targetId } = this.#hello;
    this.#tell({ method: 'Target.targetDestroyed', params: { targetId, sessionId: targetId } });
    this.#socket.end();
  }
}
