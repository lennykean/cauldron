// Starts the real cauldron-bridge for tests, and servers on this PC that it leads to.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { limitFor, readQuery, writeAnswer, type Answer, type Query } from '../src/dns-message.ts';

const FOLDERS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macos/cauldron-bridge', win32: 'windows/cauldron-bridge.exe' };
const program = fileURLToPath(new URL(`../../bridge/dist/${FOLDERS[process.platform] ?? 'linux/cauldron-bridge'}`, import.meta.url));
const wasm = fileURLToPath(new URL('../../bridge/client/build/bridge-client.wasm', import.meta.url));

/** What to build before these tests can run, or false. */
export const missing: string | false =
  (!existsSync(program) && `needs cauldron-bridge: node bridge/build.mjs ${process.platform === 'darwin' ? 'macos' : ''}`) ||
  (!existsSync(wasm) && 'needs the wasm for the bridge: bridge/client/build.sh');

export const TOKEN = 'only for these tests';
/** The page that may use the bridge. */
export const PAGE = 'http://page.example';

export interface Bridge {
  url: string;
  port: number;
  /** What it has printed. */
  log(): string;
  /** Ends it, by default the friendly way. */
  stop(signal?: NodeJS.Signals): Promise<void>;
}

export async function startBridge(args: string[] = [], { port = 0, origin = PAGE } = {}): Promise<Bridge> {
  const child = spawn(program, ['--origin', origin, '--port', `${port}`, '--verbose', ...args], {
    env: { ...process.env, CAULDRON_BRIDGE_TOKEN: TOKEN },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const kill = () => void child.kill('SIGKILL');
  process.once('exit', kill);
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let log = '';
  const url = await new Promise<string>((resolve, reject) => {
    child.once('exit', () => reject(new Error(`cauldron-bridge did not start:\n${log}`)));
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      log += text;
      const [, address] = /Listening on (ws:\S+)/.exec(log) ?? [];
      if (address) resolve(address);
    });
  });
  return {
    url,
    port: Number(new URL(url).port),
    log: () => log,
    async stop(signal = 'SIGINT') {
      child.kill(signal);
      await ended;
      process.off('exit', kill);
    },
  };
}

/** A TCP server on 127.0.0.1. `close` also ends its connections. */
export async function serveTcp(handle: (socket: net.Socket) => void, port = 0): Promise<{ port: number; close(): void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** What a name server says, or null for nothing. */
export type AnswerName = (query: Query, isTcp: boolean) => Answer | null;

/** A name server on this PC, over UDP and TCP. `address` is for the bridge's `--dns`. */
export async function serveNames(answer: AnswerName): Promise<{ address: string; close(): void }> {
  const reply = (message: Uint8Array, isTcp: boolean): Uint8Array | null => {
    const query = readQuery(message) as Query;
    const found = answer(query, isTcp);
    return found && writeAnswer(query, found, isTcp ? 65535 : limitFor(query, 65534));
  };
  const { port, close } = await serveTcp((socket) => {
    socket.on('data', (data: Buffer) => {
      const answer = reply(data.subarray(2), true)!;
      socket.write(Buffer.concat([Uint8Array.of(answer.length >> 8, answer.length), answer]));
    });
  });
  const socket = dgram.createSocket('udp4');
  socket.on('message', (data, from) => {
    const answer = reply(data, false);
    if (answer) socket.send(answer, from.port, from.address);
  });
  socket.bind(port, '127.0.0.1');
  await once(socket, 'listening');
  return {
    address: `127.0.0.1:${port}`,
    close: () => {
      close();
      socket.close();
    },
  };
}

/**
 * Describes data by its length and digest. Compare these and not the data itself: when large data
 * differs, Node needs gigabytes to print how.
 */
export const describe = (data: Uint8Array): string => `${data.length} bytes, ${createHash('sha256').update(data).digest('hex')}`;
