// redis-server with the commands that small programs use, redis-cli, and a
// client for the other programs here.

import { SocketReader } from '../http.ts';
import { SIGNALS, type Main, type Process, type Socket } from '../process.ts';
import { join } from '../tar.ts';
import { redisTime } from './dates.ts';

/** A `Map` is a hash, an array a list. */
type Value = string | string[] | Set<string> | Map<string, string>;
type Reply = string | number | null | RedisError | Status | Reply[];

interface State {
  data: Map<string, Value>;
  /** When keys go away. */
  expires: Map<string, number>;
}

export class RedisError extends Error {}

/** A short answer without quotes, such as OK. */
class Status {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

const OK = new Status('OK');
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encode(reply: Reply): string {
  if (reply === null) return '$-1\r\n';
  if (typeof reply === 'number') return `:${reply}\r\n`;
  if (typeof reply === 'string') return `$${encoder.encode(reply).length}\r\n${reply}\r\n`;
  if (reply instanceof Status) return `+${reply.text}\r\n`;
  if (reply instanceof RedisError) return `-${reply.message}\r\n`;
  return `*${reply.length}\r\n${reply.map(encode).join('')}`;
}

async function decode(reader: SocketReader): Promise<Reply | undefined> {
  const line = await reader.line();
  if (line === null) return undefined;
  const rest = line.slice(1);
  switch (line[0]) {
    case '+': return new Status(rest);
    case '-': return new RedisError(rest);
    case ':': return Number(rest);
    case '$': return Number(rest) < 0 ? null : decoder.decode((await reader.exactly(Number(rest) + 2)).subarray(0, -2));
    case '*': {
      const items: Reply[] = [];
      for (let i = 0; i < Number(rest); i++) items.push((await decode(reader)) ?? null);
      return Number(rest) < 0 ? null : items;
    }
    // Typed by a person, without the protocol.
    default: return line.split(' ').filter(Boolean);
  }
}

class Client {
  readonly socket: Socket;
  readonly id: number;
  readonly channels = new Set<string>();
  /** Gives it an element that it waits for. */
  waitsFor: { keys: string[]; fromEnd: boolean; give: (reply: Reply) => void } | null = null;
  name = '';

  constructor(socket: Socket, id: number) {
    this.socket = socket;
    this.id = id;
  }

  send(reply: Reply): Promise<void> {
    return this.socket.write(encode(reply));
  }
}

class Server {
  readonly process: Process;
  state: State = { data: new Map(), expires: new Map() };
  readonly clients = new Set<Client>();
  commands = 0;
  changes = 0;
  #lastClient = 2;

  constructor(process: Process) {
    this.process = process;
  }

  async serve(socket: Socket): Promise<void> {
    const client = new Client(socket, ++this.#lastClient);
    this.clients.add(client);
    const reader = new SocketReader(socket);
    try {
      for (;;) {
        const words = await decode(reader);
        if (words === undefined) return;
        if (!Array.isArray(words) || words.length === 0) continue;
        this.commands++;
        await this.process.work(0.03);
        const reply = await this.#run(client, words.map(String));
        if (reply !== undefined) await client.send(reply);
      }
    } finally {
      this.clients.delete(client);
    }
  }

  /** After a restored moment: whoever waits for a list may get something now. */
  serveWaiting(): void {
    for (const key of this.state.data.keys()) this.#feed(key);
  }

  #get<T extends Value>(key: string, isRight: (value: Value) => value is T): T | undefined {
    const end = this.state.expires.get(key);
    if (end !== undefined && end <= this.process.container.kernel.clock.now()) this.#delete(key);
    const value = this.state.data.get(key);
    if (value !== undefined && !isRight(value)) throw new RedisError('WRONGTYPE Operation against a key holding the wrong kind of value');
    return value as T | undefined;
  }

  #set(key: string, value: Value): void {
    this.changes++;
    this.state.data.set(key, value);
  }

  #delete(key: string): boolean {
    this.changes++;
    this.state.expires.delete(key);
    return this.state.data.delete(key);
  }

  /** Gives elements of a list to the clients that wait for them, the one that has waited longest first. */
  #feed(key: string): void {
    for (const client of this.clients) {
      const list = this.state.data.get(key);
      if (!Array.isArray(list) || list.length === 0) return;
      const { waitsFor } = client;
      if (!waitsFor?.keys.includes(key)) continue;
      client.waitsFor = null;
      // Whoever waits again goes to the end of the line.
      this.clients.delete(client);
      this.clients.add(client);
      waitsFor.give([key, this.#take(key, list, waitsFor.fromEnd)]);
    }
  }

  #take(key: string, list: string[], fromEnd: boolean): string {
    const item = (fromEnd ? list.pop() : list.shift())!;
    if (list.length === 0) this.#delete(key);
    return item;
  }

  async #run(client: Client, [name = '', ...args]: string[]): Promise<Reply | undefined> {
    const command = COMMANDS[name.toLowerCase()];
    if (!command) return new RedisError(`ERR unknown command '${name}', with args beginning with: ${args.slice(0, 5).map((arg) => `'${arg}' `).join('')}`);
    const [least, most, run] = command;
    if (args.length < least || args.length > most) return new RedisError(`ERR wrong number of arguments for '${name.toLowerCase()}' command`);
    try {
      return await run(this.#tools, args, client);
    } catch (error) {
      if (error instanceof RedisError) return error;
      throw error;
    }
  }

  readonly #tools = {
    server: this as Server,
    text: (key: string) => this.#get(key, (value) => typeof value === 'string'),
    list: (key: string) => this.#get(key, (value) => Array.isArray(value)),
    hash: (key: string) => this.#get(key, (value) => value instanceof Map),
    set: (key: string) => this.#get(key, (value) => value instanceof Set),
    any: (key: string) => this.#get(key, (_): _ is Value => true),
    put: (key: string, value: Value) => this.#set(key, value),
    remove: (key: string) => this.#delete(key),
    feed: (key: string) => this.#feed(key),
    take: (key: string, list: string[], fromEnd: boolean) => this.#take(key, list, fromEnd),
  };
}

type Tools = { server: Server } & {
  text(key: string): string | undefined;
  list(key: string): string[] | undefined;
  hash(key: string): Map<string, string> | undefined;
  set(key: string): Set<string> | undefined;
  any(key: string): Value | undefined;
  put(key: string, value: Value): void;
  remove(key: string): boolean;
  feed(key: string): void;
  take(key: string, list: string[], fromEnd: boolean): string;
};

type Run = (tools: Tools, args: string[], client: Client) => Reply | undefined | Promise<Reply | undefined>;

const integer = (text: string): number => {
  if (!/^-?\d+$/.test(text)) throw new RedisError('ERR value is not an integer or out of range');
  return Number(text);
};

const add = ({ text, put }: Tools, key: string, amount: number): number => {
  const value = integer(text(key) ?? '0') + amount;
  put(key, String(value));
  return value;
};

const push = ({ list, put, feed }: Tools, [key = '', ...items]: string[], atStart: boolean): number => {
  const all = list(key) ?? [];
  if (atStart) all.unshift(...items.reverse());
  else all.push(...items);
  put(key, all);
  const { length } = all;
  feed(key);
  return length;
};

const pop = ({ list, take }: Tools, [key = '', count]: string[], fromEnd: boolean): Reply => {
  const items = list(key);
  if (!items) return null;
  if (count === undefined) return take(key, items, fromEnd);
  return Array.from({ length: Math.min(integer(count), items.length) }, () => take(key, items, fromEnd));
};

const popOrWait = ({ server, list, take }: Tools, args: string[], client: Client, fromEnd: boolean): Reply | Promise<Reply> => {
  const keys = args.slice(0, -1);
  for (const key of keys) {
    const items = list(key);
    if (items) return [key, take(key, items, fromEnd)];
  }
  const timeout = Number(args.at(-1)) * 1000;
  const { promise, resolve } = Promise.withResolvers<Reply>();
  client.waitsFor = { keys, fromEnd, give: resolve };
  if (timeout > 0) {
    server.process.background(server.process.sleep(timeout).then(() => {
      if (client.waitsFor?.give !== resolve) return;
      client.waitsFor = null;
      resolve(null);
    }));
  }
  return server.process.wait(promise);
};

const range = (items: string[], from: string, to: string): string[] => {
  const at = (text: string) => (integer(text) < 0 ? items.length + integer(text) : integer(text));
  return items.slice(Math.max(0, at(from)), at(to) + 1);
};

const matches = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^$(){}|\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`, 's');

const many = Infinity;

const COMMANDS: Record<string, [least: number, most: number, run: Run]> = {
  ping: [0, 1, (_, [text]) => text ?? new Status('PONG')],
  echo: [1, 1, (_, [text]) => text!],
  select: [1, 1, () => OK],
  hello: [0, many, () => new RedisError('NOPROTO unsupported protocol version')],
  command: [0, many, () => []],
  client: [1, many, (_, [name = '', value = ''], client) => {
    if (/^setname$/i.test(name)) client.name = value;
    return /^id$/i.test(name) ? client.id : /^getname$/i.test(name) ? client.name : OK;
  }],
  config: [1, many, (_, [name = '', key = '']) => (/^get$/i.test(name) ? [key, { maxmemory: '0', appendonly: 'no', save: '3600 1 300 100 60 10000' }[key] ?? ''] : OK)],
  dbsize: [0, 0, ({ server }) => server.state.data.size],
  info: [0, many, ({ server }) => {
    const { process, state, clients, commands } = server;
    const { clock } = process.container.kernel;
    return ['# Server', `redis_version:${process.env.REDIS_VERSION ?? '8.12.2'}`, 'redis_mode:standalone', `process_id:${process.pid}`, 'tcp_port:6379', `uptime_in_seconds:${Math.floor((clock.now() - process.started) / 1000)}`, '', '# Clients', `connected_clients:${clients.size}`, '', '# Memory', `used_memory:${sizeOfData(state)}`, '', '# Stats', `total_commands_processed:${commands}`, '', '# Keyspace', ...(state.data.size > 0 ? [`db0:keys=${state.data.size},expires=${state.expires.size},avg_ttl=0`] : []), ''].join('\r\n');
  }],
  set: [2, many, ({ server, put, any }, [key = '', value = '', ...options]) => {
    const words = options.map((option) => option.toLowerCase());
    if ((words.includes('nx') && any(key) !== undefined) || (words.includes('xx') && any(key) === undefined)) return null;
    put(key, value);
    server.state.expires.delete(key);
    const now = server.process.container.kernel.clock.now();
    if (words.includes('ex')) server.state.expires.set(key, now + integer(options[words.indexOf('ex') + 1] ?? '') * 1000);
    if (words.includes('px')) server.state.expires.set(key, now + integer(options[words.indexOf('px') + 1] ?? ''));
    return OK;
  }],
  get: [1, 1, ({ text }, [key = '']) => text(key) ?? null],
  mget: [1, many, ({ any }, keys) => keys.map((key) => { const value = any(key); return typeof value === 'string' ? value : null; })],
  mset: [2, many, ({ put }, args) => {
    for (let i = 0; i + 1 < args.length; i += 2) put(args[i]!, args[i + 1]!);
    return OK;
  }],
  append: [2, 2, ({ text, put }, [key = '', more = '']) => {
    const value = (text(key) ?? '') + more;
    put(key, value);
    return value.length;
  }],
  strlen: [1, 1, ({ text }, [key = '']) => (text(key) ?? '').length],
  incr: [1, 1, (tools, [key = '']) => add(tools, key, 1)],
  decr: [1, 1, (tools, [key = '']) => add(tools, key, -1)],
  incrby: [2, 2, (tools, [key = '', amount = '']) => add(tools, key, integer(amount))],
  decrby: [2, 2, (tools, [key = '', amount = '']) => add(tools, key, -integer(amount))],
  del: [1, many, ({ any, remove }, keys) => keys.filter((key) => any(key) !== undefined && remove(key)).length],
  exists: [1, many, ({ any }, keys) => keys.filter((key) => any(key) !== undefined).length],
  type: [1, 1, ({ any }, [key = '']) => {
    const value = any(key);
    return new Status(value === undefined ? 'none' : typeof value === 'string' ? 'string' : Array.isArray(value) ? 'list' : value instanceof Map ? 'hash' : 'set');
  }],
  keys: [1, 1, ({ server }, [pattern = '']) => [...server.state.data.keys()].filter((key) => matches(pattern).test(key))],
  scan: [1, many, ({ server }) => ['0', [...server.state.data.keys()]]],
  expire: [2, many, ({ server, any }, [key = '', seconds = '']) => {
    if (any(key) === undefined) return 0;
    server.state.expires.set(key, server.process.container.kernel.clock.now() + integer(seconds) * 1000);
    return 1;
  }],
  persist: [1, 1, ({ server }, [key = '']) => Number(server.state.expires.delete(key))],
  ttl: [1, 1, ({ server, any }, [key = '']) => {
    if (any(key) === undefined) return -2;
    const end = server.state.expires.get(key);
    return end === undefined ? -1 : Math.ceil((end - server.process.container.kernel.clock.now()) / 1000);
  }],
  lpush: [2, many, (tools, args) => push(tools, args, true)],
  rpush: [2, many, (tools, args) => push(tools, args, false)],
  lpop: [1, 2, (tools, args) => pop(tools, args, false)],
  rpop: [1, 2, (tools, args) => pop(tools, args, true)],
  blpop: [2, many, (tools, args, client) => popOrWait(tools, args, client, false)],
  brpop: [2, many, (tools, args, client) => popOrWait(tools, args, client, true)],
  llen: [1, 1, ({ list }, [key = '']) => list(key)?.length ?? 0],
  lrange: [3, 3, ({ list }, [key = '', from = '', to = '']) => range(list(key) ?? [], from, to)],
  hset: [3, many, ({ hash, put }, [key = '', ...pairs]) => {
    const map = hash(key) ?? new Map<string, string>();
    const before = map.size;
    for (let i = 0; i + 1 < pairs.length; i += 2) map.set(pairs[i]!, pairs[i + 1]!);
    put(key, map);
    return map.size - before;
  }],
  hget: [2, 2, ({ hash }, [key = '', field = '']) => hash(key)?.get(field) ?? null],
  hgetall: [1, 1, ({ hash }, [key = '']) => [...(hash(key) ?? [])].flat()],
  hdel: [2, many, ({ hash }, [key = '', ...fields]) => fields.filter((field) => hash(key)?.delete(field)).length],
  sadd: [2, many, ({ set, put }, [key = '', ...items]) => {
    const all = set(key) ?? new Set<string>();
    const before = all.size;
    for (const item of items) all.add(item);
    put(key, all);
    return all.size - before;
  }],
  srem: [2, many, ({ set }, [key = '', ...items]) => items.filter((item) => set(key)?.delete(item)).length],
  smembers: [1, 1, ({ set }, [key = '']) => [...(set(key) ?? [])]],
  flushall: [0, many, ({ server }) => {
    server.state = { data: new Map(), expires: new Map() };
    server.changes++;
    return OK;
  }],
  flushdb: [0, many, (tools, args, client) => COMMANDS.flushall![2](tools, args, client)],
  save: [0, 0, ({ server }) => (save(server), OK)],
  bgsave: [0, 0, ({ server }) => (save(server), new Status('Background saving started'))],
  publish: [2, 2, async ({ server }, [channel = '', message = '']) => {
    const readers = [...server.clients].filter(({ channels }) => channels.has(channel));
    await Promise.all(readers.map((client) => client.send(['message', channel, message]).catch(() => {})));
    return readers.length;
  }],
  subscribe: [1, many, async (_, channels, client) => {
    for (const channel of channels) await client.send(['subscribe', channel, client.channels.add(channel).size]);
    return undefined;
  }],
  unsubscribe: [0, many, async (_, channels, client) => {
    for (const channel of channels.length > 0 ? channels : [...client.channels]) {
      client.channels.delete(channel);
      await client.send(['unsubscribe', channel, client.channels.size]);
    }
    return undefined;
  }],
  shutdown: [0, many, ({ server }) => void server.process.signal(SIGNALS.TERM!)],
};

const sizeOfData = ({ data }: State) => {
  let size = 1_050_000;
  for (const [key, value] of data) size += 72 + key.length + (typeof value === 'string' ? value.length : [...value].reduce((sum, item) => sum + 16 + (typeof item === 'string' ? item.length : item[0].length + item[1].length), 0));
  return size;
};

/** Not Redis's format, but at the same place, so that the data stays when the container goes. */
function save({ process, state }: Server): number {
  const entries = [...state.data].map(([key, value]) => [key, value instanceof Map ? { hash: [...value] } : value instanceof Set ? { set: [...value] } : value, state.expires.get(key) ?? null]);
  const text = `REDIS0012${JSON.stringify(entries)}`;
  process.files.write(process.path('dump.rdb'), text, { mode: 0o600, uid: process.user.uid, gid: process.user.gid });
  return text.length;
}

function restore(text: string): State {
  const state: State = { data: new Map(), expires: new Map() };
  for (const [key, value, expires] of JSON.parse(text.slice(9) || '[]')) {
    state.data.set(key, value.hash ? new Map(value.hash) : value.set ? new Set(value.set) : value);
    if (expires !== null) state.expires.set(key, expires);
  }
  return state;
}

export const redisServer: Main = async (process) => {
  const { clock } = process.container.kernel;
  const version = process.env.REDIS_VERSION ?? '8.12.2';
  let role = 'C';
  const log = (level: '*' | '#', text: string) => process.print(`${process.pid}:${role} ${redisTime(clock.now())} ${level} ${text}\n`);
  const option = (name: string) => (process.args.includes(name) ? process.args[process.args.indexOf(name) + 1] : undefined);
  if (process.args.includes('--version') || process.args.includes('-v')) return void (await process.print(`Redis server v=${version} sha=00000000:0 malloc=jemalloc-5.3.0 bits=64\n`));
  const port = Number(option('--port') ?? 6379);

  await log('*', 'oO0OoO0OoO0Oo Redis is starting oO0OoO0OoO0Oo');
  await log('*', `Redis version=${version}, bits=64, commit=00000000, modified=1, pid=${process.pid}, just started`);
  if (process.args.length > 1) await log('*', 'Configuration loaded');
  else await log('#', 'Warning: no config file specified, using the default config. In order to specify a config file use redis-server /path/to/redis.conf');
  role = 'M';
  await process.work(9);
  await log('*', 'monotonic clock: ARM CNTVCT @ 24 ticks/us');
  await log('*', `Running mode=standalone, port=${port}.`);

  const server = new Server(process);
  const file = process.path('dump.rdb');
  await log('*', 'Server initialized');
  if (process.files.look(file)) {
    await log('*', `Loading RDB produced by version ${version}`);
    server.state = restore(process.files.readText(file));
    await log('*', `Done loading RDB, keys loaded: ${server.state.data.size}, keys expired: 0.`);
    await log('*', 'DB loaded from disk: 0.001 seconds');
  }
  process.command = `redis-server *:${port}`;
  process.threads = 6;
  process.idle = 0.0016;
  process.memory = () => 22_700_000 + sizeOfData(server.state) + server.clients.size * 20_500;
  process.save = () => structuredClone(server.state);
  process.load = (state: State) => {
    server.state = structuredClone(state);
    server.serveWaiting();
  };
  process.listen(port, (socket) => server.serve(socket));
  if (!option('--protected-mode') && !option('--requirepass')) {
    await log('#', 'WARNING: Redis does not require authentication and is not protected by network restrictions. Redis will accept connections from any IP address on any network interface.');
  }
  await log('*', 'Ready to accept connections tcp');

  // `--save ""` means never.
  const keeps = option('--save') !== '';
  if (keeps) {
    process.background(
      (async () => {
        for (let waited = 0; ; waited += 10) {
          await process.sleep(10_000);
          if (server.changes === 0) waited = 0;
          else if (waited >= 3600 || (waited >= 300 && server.changes >= 100) || (waited >= 60 && server.changes >= 10_000)) {
            await log('*', `${server.changes} changes in ${waited} seconds. Saving...`);
            save(server);
            await log('*', 'Background saving terminated with success');
            server.changes = 0;
          }
        }
      })(),
    );
  }

  const stop = Promise.withResolvers<string>();
  process.on(['TERM'], () => stop.resolve('SIGTERM'));
  process.on(['INT'], () => stop.resolve('SIGINT'));
  const signal = await process.wait(stop.promise);
  await process.print(`${process.pid}:signal-handler (${Math.floor(clock.now() / 1000)}) Received ${signal} scheduling shutdown...\n`);
  await process.sleep(60);
  await log('*', 'User requested shutdown...');
  if (keeps) {
    await log('*', 'Saving the final RDB snapshot before exiting.');
    const size = save(server);
    await log('*', `BGSAVE done, ${server.state.data.size} keys saved, 0 keys skipped, ${size} bytes written.`);
    await log('*', 'DB saved on disk');
  }
  await log('#', 'Redis is now ready to exit, bye bye...');
  return 0;
};

/** For the other programs: sends commands, and waits for the answers. */
export class RedisClient {
  readonly #socket: Socket;
  readonly #reader: SocketReader;

  constructor(socket: Socket) {
    this.#socket = socket;
    this.#reader = new SocketReader(socket);
  }

  async send(...words: (string | number)[]): Promise<Reply> {
    const parts: Uint8Array[] = [encoder.encode(`*${words.length}\r\n`)];
    for (const word of words) {
      const data = encoder.encode(String(word));
      parts.push(encoder.encode(`$${data.length}\r\n`), data, encoder.encode('\r\n'));
    }
    await this.#socket.write(join(parts));
    return this.next();
  }

  /** The next answer or message. */
  async next(): Promise<Reply> {
    const reply = await decode(this.#reader);
    if (reply === undefined) throw new Error('Connection closed by server');
    if (reply instanceof RedisError) throw reply;
    return reply;
  }

  close(): void {
    this.#socket.close();
  }
}

export const redisCli: Main = async (process) => {
  const words = process.args.slice(1);
  let [host, port] = ['127.0.0.1', '6379'];
  while (words[0]?.startsWith('-')) {
    const name = words.shift()!;
    if (name === '-v' || name === '--version') return void (await process.print(`redis-cli ${process.env.REDIS_VERSION ?? '8.12.2'}\n`));
    if (name === '-h') host = words.shift() ?? '';
    if (name === '-p') port = words.shift() ?? '';
    if (name === '-n' || name === '-a' || name === '-u') words.shift();
  }
  process.memory = 5_100_000;
  await process.work(2);
  let client: RedisClient;
  try {
    client = new RedisClient(await process.connect(host, Number(port)));
  } catch (error) {
    if (process.hasEnded) throw error;
    await process.complain(`Could not connect to Redis at ${host}:${port}: Connection refused\n`);
    return 1;
  }
  const run = async (words: string[]): Promise<boolean> => {
    try {
      await process.print(`${show(await client.send(...words), process.terminal !== null)}\n`);
      return true;
    } catch (error) {
      if (!(error instanceof RedisError)) throw error;
      await process.print(`${process.terminal ? '(error) ' : ''}${error.message}\n`);
      return false;
    }
  };
  if (words.length > 0) return (await run(words)) ? 0 : 1;
  for (;;) {
    if (process.terminal) await process.print(`${host}:${port}> `);
    const line = await process.read();
    if (!line) return 0;
    for (const text of decoder.decode(line).split('\n').filter((text) => text.trim())) {
      if (/^(quit|exit)$/i.test(text.trim())) return 0;
      await run([...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!));
    }
  }
};

/** As redis-cli shows it, which depends on whether a person looks at it. */
function show(reply: Reply, isTerminal: boolean, indent = ''): string {
  if (reply instanceof Status) return reply.text;
  if (reply === null) return isTerminal ? '(nil)' : '';
  if (typeof reply === 'number') return isTerminal ? `(integer) ${reply}` : String(reply);
  if (typeof reply === 'string') return isTerminal ? JSON.stringify(reply) : reply;
  if (reply instanceof RedisError) return reply.message;
  if (reply.length === 0) return isTerminal ? '(empty array)' : '';
  return reply.map((item, i) => (isTerminal ? `${i > 0 ? indent : ''}${i + 1}) ${show(item, true, `${indent}   `)}` : show(item, false))).join('\n');
}
