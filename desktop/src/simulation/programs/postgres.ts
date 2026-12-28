// Postgres: the server with its background processes and one process for each
// connection, a client for the other programs, psql and pg_isready.
//
// Tables are JSON files at the place where Postgres keeps its own, so they stay
// in the volume, and go back in time with it.

import { NetworkError } from '../../../../machine/src/gossamer.ts';
import type { FileNode } from '../files.ts';
import { SocketReader } from '../http.ts';
import { LookupError, SIGNALS, type Main, type Process, type Socket } from '../process.ts';
import { join } from '../tar.ts';
import { postgresTime } from './dates.ts';
import { runSql, SqlError, type Result, type Table, type TableStore, type Value } from './sql.ts';

const SOCKET = '/var/run/postgresql/.s.PGSQL.5432';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const dataFolder = (process: Process) => process.env.PGDATA ?? '/var/lib/postgresql/data';
const now = (process: Process) => process.container.kernel.clock.now();
const versionOf = (process: Process) => process.env.PG_VERSION ?? '17.12';

// --- The protocol --------------------------------------------------------------------
//
// https://www.postgresql.org/docs/current/protocol-message-formats.html

const int16 = (value: number) => Uint8Array.of(value >> 8, value);
const int32 = (value: number) => Uint8Array.of(value >> 24, value >> 16, value >> 8, value);
const text = (value: string) => encoder.encode(`${value}\0`);

function message(letter: string, ...parts: Uint8Array[]): Uint8Array {
  const body = join(parts.length > 0 ? parts : [new Uint8Array()]);
  return join([encoder.encode(letter), int32(body.length + 4), body]);
}

async function readMessage(reader: SocketReader): Promise<{ letter: string; body: Uint8Array } | null> {
  const letter = await reader.some(1);
  if (!letter) return null;
  const length = new DataView((await reader.exactly(4)).slice().buffer).getInt32(0);
  return { letter: String.fromCharCode(letter[0]!), body: await reader.exactly(length - 4) };
}

const TYPE_NUMBERS: Record<string, number> = { integer: 23, bigint: 20, boolean: 16, text: 25, 'timestamp with time zone': 1184 };
const shown = (value: Value) => (value === true ? 't' : value === false ? 'f' : String(value));

function describe({ columns, rows, tag }: Result): Uint8Array[] {
  const messages: Uint8Array[] = [];
  if (columns.length > 0) {
    messages.push(message('T', int16(columns.length), ...columns.flatMap(({ name, type }) => [text(name), int32(0), int16(0), int32(TYPE_NUMBERS[type] ?? 25), int16(-1), int32(-1), int16(0)])));
  }
  for (const row of rows) {
    if (columns.length === 0) break;
    const values = row.map((value) => (value === null ? null : encoder.encode(shown(value))));
    messages.push(message('D', int16(values.length), ...values.flatMap((value) => (value ? [int32(value.length), value] : [int32(-1)]))));
  }
  return [...messages, message('C', text(tag))];
}

const READY = message('Z', encoder.encode('I'));

/** For the other programs. */
export class PostgresClient {
  readonly #socket: Socket;
  readonly #reader: SocketReader;

  private constructor(socket: Socket) {
    this.#socket = socket;
    this.#reader = new SocketReader(socket);
  }

  static async open(socket: Socket, user: string, database = user): Promise<PostgresClient> {
    const client = new PostgresClient(socket);
    await socket.write(message('', int32(196608), text('user'), text(user), text('database'), text(database), Uint8Array.of(0)));
    await client.#answers();
    return client;
  }

  /** Runs one or more statements. */
  async query(sql: string): Promise<{ names: string[]; rows: (string | null)[][]; tag: string }[]> {
    await this.#socket.write(message('Q', text(sql)));
    return this.#answers();
  }

  close(): void {
    this.#socket.close();
  }

  async #answers() {
    const results: { names: string[]; rows: (string | null)[][]; tag: string }[] = [];
    let current = { names: [] as string[], rows: [] as (string | null)[][], tag: '' };
    let error: Error | null = null;
    for (;;) {
      const next = await readMessage(this.#reader);
      if (!next) throw new Error('server closed the connection unexpectedly');
      const { letter, body } = next;
      const view = new DataView(body.buffer, body.byteOffset, body.length);
      if (letter === 'T') {
        for (let left = view.getInt16(0), at = 2; left > 0; left--) {
          const end = body.indexOf(0, at);
          current.names.push(decoder.decode(body.subarray(at, end)));
          at = end + 19;
        }
      } else if (letter === 'D') {
        let at = 2;
        current.rows.push(
          current.names.map(() => {
            const length = view.getInt32(at);
            at += 4 + Math.max(0, length);
            return length < 0 ? null : decoder.decode(body.subarray(at - length, at));
          }),
        );
      } else if (letter === 'C') {
        results.push({ ...current, tag: decoder.decode(body.subarray(0, -1)) });
        current = { names: [], rows: [], tag: '' };
      } else if (letter === 'E') {
        error = new Error(decoder.decode(body).split('\0').find((part) => part[0] === 'M')?.slice(1));
      } else if (letter === 'Z') {
        if (error) throw error;
        return results;
      }
    }
  }
}

// --- The server ----------------------------------------------------------------------

/** The tables in the files of a container. */
class FileTables implements TableStore {
  readonly #process: Process;
  readonly #folder: string;
  /** What was read before. A file that changes becomes another node. */
  readonly #known = new WeakMap<FileNode, Table>();

  constructor(process: Process) {
    this.#process = process;
    this.#folder = `${dataFolder(process)}/base/5`;
  }

  get version(): string {
    return `PostgreSQL ${versionOf(this.#process)} on aarch64-unknown-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit`;
  }

  now(): number {
    return now(this.#process);
  }

  names(): string[] {
    return [...this.#tables().keys()].sort();
  }

  read(name: string): Table | null {
    return this.#tables().get(name)?.table ?? null;
  }

  write(table: Table): void {
    const { files, user } = this.#process;
    const tables = this.#tables();
    const file = tables.get(table.name)?.file ?? String(Math.max(16_383, ...[...tables.values()].map(({ file }) => Number(file))) + 1);
    files.write(`${this.#folder}/${file}`, JSON.stringify(table), { mode: 0o600, uid: user.uid, gid: user.gid });
  }

  remove(name: string): void {
    const found = this.#tables().get(name);
    if (found) this.#process.files.remove(`${this.#folder}/${found.file}`);
  }

  #tables(): Map<string, { table: Table; file: string }> {
    const tables = new Map<string, { table: Table; file: string }>();
    for (const { name: file, node } of this.#process.files.list(this.#folder)) {
      if (node.type !== 'file' || !node.data || !/^\d{5}$/.test(file)) continue;
      let table = this.#known.get(node);
      if (!table) {
        table = JSON.parse(decoder.decode(node.data)) as Table;
        this.#known.set(node, table);
      }
      tables.set(table.name, { table, file });
    }
    return tables;
  }
}

/** One connection. It has a process of its own. */
async function serve(server: Process, store: TableStore, socket: Socket, process: Process): Promise<void> {
  const log = (kind: string, text: string) => server.complain(`${postgresTime(now(process))} [${process.pid}] ${kind}:  ${text}\n`);
  const answer = (messages: Uint8Array[]) => socket.write(join(messages));
  const fail = ({ code, message: text_ }: SqlError, severity: string) => message('E', text(`S${severity}`), text(`V${severity}`), text(`C${code}`), text(`M${text_}`), Uint8Array.of(0));
  const reader = new SocketReader(socket);
  const length = new DataView((await reader.exactly(4)).slice().buffer).getInt32(0);
  const words = decoder.decode((await reader.exactly(length - 4)).subarray(4)).split('\0');
  const settings = new Map(words.flatMap((word, i) => (i % 2 === 0 ? [[word, words[i + 1] ?? ''] as const] : [])));
  const user = settings.get('user') ?? '';
  const from = socket.remote.address.startsWith('/') ? '[local]' : `${socket.remote.address}(${socket.remote.port})`;
  const show = (state: string) => void (process.command = `postgres: ${user} ${settings.get('database') ?? user} ${from} ${state}`);

  show('authentication');
  await process.work(1.5);
  if (user !== (process.env.POSTGRES_USER ?? 'postgres')) {
    const error = new SqlError('28000', `role "${user}" does not exist`);
    await log('FATAL', error.message);
    return answer([fail(error, 'FATAL')]);
  }
  await answer([message('R', int32(0)), message('S', text('server_version'), text(versionOf(process))), message('K', int32(process.pid), int32(0)), READY]);
  for (;;) {
    show('idle');
    const next = await readMessage(reader);
    if (!next || next.letter === 'X') return;
    if (next.letter !== 'Q') continue;
    const sql = decoder.decode(next.body.subarray(0, -1));
    show(/^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase() ?? 'idle');
    await process.work(0.9);
    let answers: Uint8Array[];
    try {
      answers = runSql(sql, store).flatMap(describe);
    } catch (error) {
      if (!(error instanceof SqlError)) throw error;
      await log('ERROR', error.message);
      await log('STATEMENT', sql);
      answers = [fail(error, 'ERROR')];
    }
    await answer([...answers, READY]);
  }
}

export const postgres: Main = async (process) => {
  if (process.args[1] === '--version' || process.args[1] === '-V') return void (await process.print(`postgres (PostgreSQL) ${versionOf(process)}\n`));
  if (process.user.uid === 0) {
    await process.complain('"root" execution of the PostgreSQL server is not permitted.\nThe server must be started under an unprivileged user ID to prevent\npossible system security compromise.  See the documentation for\nmore information on how to properly start the server.\n');
    return 1;
  }
  const log = (text: string, pid = process.pid) => process.complain(`${postgresTime(now(process))} [${pid}] LOG:  ${text}\n`);
  const store = new FileTables(process);
  process.memory = 27_700_000;
  process.command = 'postgres';
  await log(`starting ${store.version}`);
  await process.work(12);
  // The one for the first setup is only for the container itself.
  const isPrivate = process.args.includes('listen_addresses=');
  if (!isPrivate) {
    await log('listening on IPv4 address "0.0.0.0", port 5432');
    await log('listening on IPv6 address "::", port 5432');
  }
  await log(`listening on Unix socket "${SOCKET}"`);

  const helpers: Process[] = [];
  const helper = (title: string, memory: number, idle = 0) => {
    const child = process.fork(async (child) => {
      Object.assign(child, { command: `postgres: ${title}`, memory, idle });
      await child.exit;
    });
    helpers.push(child);
    return child;
  };
  const checkpointer = helper('checkpointer', 5_600_000);
  helper('background writer', 5_700_000, 0.0002);
  const startup = helper('startup', 5_000_000);
  await process.sleep(25);
  await log(`database system was shut down at ${postgresTime(now(process)).replace(/\.\d+/, '')}`, startup.pid);
  startup.end(0);
  helper('walwriter', 5_500_000, 0.0002);
  helper('autovacuum launcher', 8_500_000);
  const replication = helper('logical replication launcher', 7_900_000);
  await process.sleep(15);

  const clients = new Set<Process>();
  const worker = () => {
    const child = process.fork(async (child) => {
      child.memory = 13_900_000;
      await child.exit;
    });
    clients.add(child);
    void child.exit.then(() => clients.delete(child));
    return child;
  };
  const accept = (socket: Socket, child: Process) => serve(process, store, socket, child).finally(() => child.end(0));
  if (!isPrivate) process.listen(5432, accept, { worker });
  process.listenUnix(SOCKET, accept, { worker });
  await log('database system is ready to accept connections');

  const stop = Promise.withResolvers<string>();
  process.on(['INT'], () => stop.resolve('fast'));
  process.on(['TERM'], () => stop.resolve('smart'));
  process.on(['QUIT'], () => stop.resolve('immediate'));
  const kind = await process.wait(stop.promise);
  await log(`received ${kind} shutdown request`);
  if (kind === 'fast') await log('aborting any active transactions');
  for (const client of clients) client.end(1);
  await log(`background worker "logical replication launcher" (PID ${replication.pid}) exited with exit code 1`);
  await log('shutting down', checkpointer.pid);
  await log('checkpoint starting: shutdown immediate', checkpointer.pid);
  await process.sleep(30);
  await log('checkpoint complete: wrote 3 buffers (0.0%); 0 WAL file(s) added, 0 removed, 0 recycled; write=0.005 s, sync=0.001 s, total=0.037 s; sync files=2, longest=0.001 s, average=0.001 s; distance=0 kB, estimate=0 kB', checkpointer.pid);
  for (const child of helpers) child.end(child === replication ? 1 : 0);
  await log('database system is shut down');
  return 0;
};

/** docker-entrypoint.sh of the image: creates the database on the first start. */
export const postgresEntrypoint: Main = async (process) => {
  const args = process.args.slice(1);
  if (args[0]?.startsWith('-')) args.unshift('postgres');
  if (args[0] !== 'postgres') return process.exec(args);
  const { files, container, env } = process;
  const folder = dataFolder(process);
  process.user = container.findUser('postgres');
  const { uid, gid } = process.user;
  if (files.look(`${folder}/PG_VERSION`)) {
    await process.print('\nPostgreSQL Database directory appears to contain a database; Skipping initialization\n\n');
    return process.exec(args);
  }
  const trust = env.POSTGRES_HOST_AUTH_METHOD === 'trust';
  if (!env.POSTGRES_PASSWORD && !trust) {
    await process.complain(NO_PASSWORD);
    return 1;
  }
  if (trust) await process.complain(TRUST);
  const user = env.POSTGRES_USER ?? 'postgres';
  await process.print(`The files belonging to this database system will be owned by user "postgres".\nThis user must also own the server process.\n\nThe database cluster will be initialized with locale "${env.LANG ?? 'en_US.utf8'}".\nThe default database encoding has accordingly been set to "UTF8".\nThe default text search configuration will be set to "english".\n\nData page checksums are disabled.\n\n`);
  for (const [step, time] of INIT_STEPS) {
    await process.print(`${step} ... `);
    await process.work(time);
    await process.print(`${INIT_RESULTS[step] ?? 'ok'}\n`);
  }
  const own = { uid, gid };
  files.makeFolder(folder, { parents: true, mode: 0o700, ...own });
  files.change(folder, { mode: 0o700, ...own });
  for (const name of ['base', 'base/1', 'base/4', 'base/5', 'global', 'pg_logical', 'pg_stat', 'pg_tblspc', 'pg_wal', 'pg_xact']) files.makeFolder(`${folder}/${name}`, { parents: true, mode: 0o700, ...own });
  const sample = (name: string) => (files.look(`/usr/local/share/postgresql/${name}.sample`) ? files.readText(`/usr/local/share/postgresql/${name}.sample`) : '');
  for (const [name, contents] of [
    ['PG_VERSION', `${versionOf(process).split('.')[0]}\n`],
    ['postgresql.conf', sample('postgresql.conf')],
    ['pg_hba.conf', `${sample('pg_hba.conf')}\nhost all all all ${trust ? 'trust' : 'scram-sha-256'}\n`],
    ['postgresql.auto.conf', '# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n'],
  ] as const) files.write(`${folder}/${name}`, contents, { mode: 0o600, ...own });
  await process.print('\n\nSuccess. You can now start the database server using:\n\n    pg_ctl -D /var/lib/postgresql/data -l logfile start\n\n');

  // It starts once for the scripts in /docker-entrypoint-initdb.d, and then again.
  await process.print('waiting for server to start....');
  const temporary = process.spawn(['postgres', '-c', 'listen_addresses=', '-p', '5432']);
  await process.sleep(220);
  while (!process.container.sockets.has(SOCKET) && !temporary.hasEnded) await process.sleep(20);
  await process.print(' done\nserver started\n');
  const scripts = files.list('/docker-entrypoint-initdb.d');
  if (scripts.length === 0) await process.print('\n/usr/local/bin/docker-entrypoint.sh: ignoring /docker-entrypoint-initdb.d/*\n');
  for (const { name } of scripts) {
    await process.print(`\n/usr/local/bin/docker-entrypoint.sh: ${name.endsWith('.sql') ? 'running' : 'ignoring'} /docker-entrypoint-initdb.d/${name}\n`);
    if (!name.endsWith('.sql')) continue;
    const client = await PostgresClient.open(await process.connectUnix(SOCKET), user);
    for (const { tag } of await client.query(files.readText(`/docker-entrypoint-initdb.d/${name}`))) await process.print(`${tag}\n`);
    client.close();
  }
  await process.print('\nwaiting for server to shut down....');
  temporary.signal(SIGNALS.INT!);
  await process.wait(temporary.exit);
  await process.print(' done\nserver stopped\n\nPostgreSQL init process complete; ready for start up.\n\n');
  return process.exec(args);
};

const INIT_STEPS: [string, number][] = [
  ['fixing permissions on existing directory /var/lib/postgresql/data', 3],
  ['creating subdirectories', 10],
  ['selecting dynamic shared memory implementation', 5],
  ['selecting default "max_connections"', 30],
  ['selecting default "shared_buffers"', 30],
  ['selecting default time zone', 5],
  ['creating configuration files', 10],
  ['running bootstrap script', 260],
  ['performing post-bootstrap initialization', 420],
  ['syncing data to disk', 60],
];
const INIT_RESULTS: Record<string, string> = {
  'selecting dynamic shared memory implementation': 'posix',
  'selecting default "max_connections"': '100',
  'selecting default "shared_buffers"': '128MB',
  'selecting default time zone': 'UTC',
};

const TRUST = `********************************************************************************
WARNING: POSTGRES_HOST_AUTH_METHOD has been set to "trust". This will allow
         anyone with access to the Postgres port to access your database without
         a password, even if POSTGRES_PASSWORD is set. See PostgreSQL
         documentation about "trust":
         https://www.postgresql.org/docs/current/auth-trust.html
         In Docker's default configuration, this is effectively any other
         container on the same system.

         It is not recommended to use POSTGRES_HOST_AUTH_METHOD=trust. Replace
         it with "-e POSTGRES_PASSWORD=password" instead to set a password in
         "docker run".
********************************************************************************
`;
const NO_PASSWORD = `Error: Database is uninitialized and superuser password is not specified.
       You must specify POSTGRES_PASSWORD to a non-empty value for the
       superuser. For example, "-e POSTGRES_PASSWORD=password" on "docker run".

       You may also use "POSTGRES_HOST_AUTH_METHOD=trust" to allow all
       connections without a password. This is *not* recommended.

       See PostgreSQL documentation about "trust":
       https://www.postgresql.org/docs/current/auth-trust.html
`;

// --- The clients ---------------------------------------------------------------------

/** What is common to psql and pg_isready. */
function clientOptions(process: Process) {
  const options: Record<string, string> = { h: process.env.PGHOST ?? '', p: '5432', U: process.env.PGUSER ?? process.user.name, d: '' };
  const rest: string[] = [];
  const args = process.args.slice(1);
  const long: Record<string, string> = { '--host': '-h', '--port': '-p', '--username': '-U', '--dbname': '-d', '--command': '-c', '--file': '-f' };
  for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
    const [name = '', value] = arg.startsWith('--') ? arg.split(/=(.*)/s) : [arg];
    const short = long[name] ?? name;
    if (/^-[hpUdcf]/.test(short)) options[short[1]!] = value ?? (short.slice(2) || (args.shift() ?? ''));
    else if (short.startsWith('-')) for (const letter of short.slice(1)) options[letter] = '';
    else rest.push(arg);
  }
  options.d ||= rest[0] ?? '';
  return options;
}

/** Without a host, both use the socket file. */
const connect = (process: Process, { h: host = '', p: port = '' }: Record<string, string>) => (host ? process.connect(host, Number(port)) : process.connectUnix(SOCKET));

export const pgIsReady: Main = async (process) => {
  const options = clientOptions(process);
  const place = `${options.h || SOCKET.replace(/\/\.s.*$/, '')}:${options.p}`;
  process.memory = 6_300_000;
  await process.work(2);
  try {
    const client = await PostgresClient.open(await connect(process, options), options.U ?? 'postgres');
    client.close();
  } catch (error) {
    if (process.hasEnded) throw error;
    if (error instanceof NetworkError || error instanceof LookupError) {
      await process.print(`${place} - no response\n`);
      return 2;
    }
  }
  if (!('q' in options)) await process.print(`${place} - accepting connections\n`);
  return 0;
};

export const psql: Main = async (process) => {
  const options = clientOptions(process);
  const { U: user = '', d: database = '', h: host = '', p: port = '' } = options;
  process.memory = 8_900_000;
  await process.work(4);
  let client: PostgresClient;
  try {
    client = await PostgresClient.open(await connect(process, options), user, database || user);
  } catch (error) {
    if (process.hasEnded) throw error;
    const place = host ? `connection to server at "${host}", port ${port} failed` : `connection to server on socket "${SOCKET}" failed`;
    const reason = error instanceof LookupError ? `could not translate host name "${host}" to address: Name does not resolve` : error instanceof NetworkError ? 'Connection refused\n\tIs the server running locally and accepting connections on that socket?' : `FATAL:  ${(error as Error).message}`;
    await process.complain(`psql: error: ${place}: ${reason}\n`);
    return 2;
  }
  const plain = 't' in options || 'A' in options;
  const run = async (sql: string): Promise<boolean> => {
    try {
      const query = sql.startsWith('\\') ? META[sql.trim().slice(1, 3)] : sql;
      if (query === undefined) {
        await process.complain(`invalid command ${sql.trim()}\n`);
        return false;
      }
      for (const result of await client.query(query)) {
        if (result.names.length === 0) await process.print('q' in options ? '' : `${result.tag}\n`);
        else await process.print(plain ? result.rows.map((row) => `${row.map((value) => value ?? '').join('|')}\n`).join('') : drawTable(result));
      }
      return true;
    } catch (error) {
      if (process.hasEnded || error instanceof NetworkError) throw error;
      await process.complain(`ERROR:  ${(error as Error).message}\n`);
      return false;
    }
  };
  if ('l' in options) return (await run('\\l')) ? 0 : 1;
  if (options.c !== undefined) return (await run(options.c)) ? 0 : 1;
  if (options.f !== undefined) return (await run(process.files.readText(process.path(options.f)))) ? 0 : 1;
  if (process.terminal) await process.print(`psql (${versionOf(process)})\nType "help" for help.\n\n`);
  let sql = '';
  for (;;) {
    if (process.terminal) await process.print(`${database || user}${sql ? '-' : '='}# `);
    const line = await process.read();
    if (!line) break;
    sql += decoder.decode(line);
    if (/^\s*\\q/.test(sql)) return 0;
    if (!sql.startsWith('\\') && !/;\s*$/.test(sql)) continue;
    await run(sql);
    sql = '';
  }
  if (sql.trim()) await run(sql);
  return 0;
};

const META: Record<string, string> = { dt: 'select schemaname as "Schema", tablename as "Name", tableowner as "Owner" from pg_tables', l: "select 'postgres' as \"Name\"" };

function drawTable({ names, rows }: { names: string[]; rows: (string | null)[][] }): string {
  const widths = names.map((name, i) => Math.max(name.length, ...rows.map((row) => (row[i] ?? '').length)));
  const isNumber = names.map((_, i) => rows.length > 0 && rows.every((row) => /^-?\d+$/.test(row[i] ?? '')));
  const center = (name: string, i: number) => {
    const space = widths[i]! - name.length;
    return ` ${' '.repeat(Math.floor(space / 2))}${name}${' '.repeat(Math.ceil(space / 2))} `;
  };
  const cell = (value: string | null, i: number) => ` ${isNumber[i] ? (value ?? '').padStart(widths[i]!) : (value ?? '').padEnd(widths[i]!)} `;
  return [names.map(center).join('|'), widths.map((width) => '-'.repeat(width + 2)).join('+'), ...rows.map((row) => row.map(cell).join('|').trimEnd()), `(${rows.length} ${rows.length === 1 ? 'row' : 'rows'})`, '', ''].join('\n');
}
