// cauldron-bridge for the page: the server starts it, and passes the page's connection on to it.
//
// So containers reach everything from the first second. Nobody has to start another program or enter a
// token, and the page only talks to its own origin, which no other page can do. The bridge does all of
// the networking. The server only sees a WebSocket.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';

/** Where the page finds it. */
export const BRIDGE_PATH = '/bridge';

const isWindows = process.platform === 'win32';
const system = isWindows ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
const program = path.join(import.meta.dirname, '../bridge/dist', system, `cauldron-bridge${isWindows ? '.exe' : ''}`);

/** The program that `node bridge/build.mjs native` has built, if it is there. */
export const builtBridge = (): string | undefined => (existsSync(program) ? program : undefined);

export const NOT_BUILT = 'Containers only reach the web, because cauldron-bridge is not built. This builds it: node bridge/build.mjs native';

/** What it prints besides what a person should know. */
const NOISE = /^(Allowed to connect|Name servers|a client )/;
/** It says goodbye to its clients first. */
const TIME_TO_STOP = 4000;

export interface PageBridgeOptions {
  /** The path of the program. */
  program: string;
  /** The page that uses it. */
  origin: string;
  /** Private addresses that containers may reach, such as `192.168.1.0/24`. */
  allow?: string[];
  /** Ports of this PC that containers never reach. The server cannot tell a container from the page. */
  closed: number[];
}

export class PageBridge {
  readonly #options: PageBridgeOptions;
  readonly #token = randomBytes(32).toString('hex');
  readonly #connections = new Set<net.Socket>();
  #process: ChildProcess | undefined;
  /** The port that it listens on. Undefined after it has ended. */
  #port: Promise<number> | undefined;

  private constructor(options: PageBridgeOptions) {
    this.#options = options;
  }

  /** Fails if the program cannot run, or does not know an option. */
  static async start(options: PageBridgeOptions): Promise<PageBridge> {
    const bridge = new PageBridge(options);
    await (bridge.#port = bridge.#launch());
    return bridge;
  }

  #launch(): Promise<number> {
    const { program, origin, allow = [], closed } = this.#options;
    const options = ['--port', '0', '--until-eof', '--origin', origin];
    for (const range of allow) options.push('--allow', range);
    for (const port of closed) options.push('--closed', `${port}`);
    // It stops when its standard input ends, so also when this program crashes.
    const child = spawn(program, options, { env: { ...process.env, CAULDRON_BRIDGE_TOKEN: this.#token }, stdio: ['pipe', 'ignore', 'pipe'] });
    this.#process = child;
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    let isRunning = false;
    const said: string[] = [];
    createInterface({ input: child.stderr! }).on('line', (line) => {
      const [, port] = /^Listening on ws:\/\/127\.0\.0\.1:(\d+)\/$/.exec(line) ?? [];
      if (port) {
        isRunning = true;
        resolve(Number(port));
      } else if (!isRunning) said.push(line);
      else if (!NOISE.test(line)) console.log(`cauldron-bridge: ${line}`);
    });
    child.stdin!.on('error', () => {}); // It has ended.
    child.on('error', reject);
    child.on('close', (code) => {
      this.#port = undefined;
      reject(new Error(`cauldron-bridge does not start: ${said.join(' ') || `code ${code}`}`));
    });
    return promise;
  }

  /**
   * Joins a WebSocket of the page with the bridge. The caller has checked where it comes from. If the
   * bridge has ended, this starts it again. The page tries again by itself, with growing pauses.
   */
  async passOn({ headers }: IncomingMessage, page: net.Socket, first: Buffer): Promise<void> {
    this.#connections.add(page);
    page.on('error', () => page.destroy()).on('close', () => this.#connections.delete(page));
    let port: number;
    try {
      port = await (this.#port ??= this.#launch());
    } catch (error) {
      console.warn((error as Error).message);
      return void page.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    }
    const bridge = net.connect({ host: '127.0.0.1', port, noDelay: true });
    // Each end can still have something to say after the other one has closed.
    bridge.on('error', () => page.destroy()).on('close', () => page.destroySoon());
    page.on('close', () => bridge.destroy());
    const request = {
      host: `127.0.0.1:${port}`,
      origin: headers.origin,
      // Only the server knows this.
      authorization: `Bearer ${this.#token}`,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-key': headers['sec-websocket-key'],
      'sec-websocket-version': headers['sec-websocket-version'],
    };
    bridge.write(`GET / HTTP/1.1\r\n${Object.entries(request).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`);
    bridge.write(first);
    page.pipe(bridge).pipe(page);
  }

  async close(): Promise<void> {
    for (const page of this.#connections) page.destroy();
    const child = this.#process;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const timer = setTimeout(() => child.kill('SIGKILL'), TIME_TO_STOP);
    child.stdin!.end();
    await once(child, 'close');
    clearTimeout(timer);
  }
}
