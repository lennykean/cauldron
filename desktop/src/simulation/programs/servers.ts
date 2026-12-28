// Servers that start, log and answer the simplest requests.

import { fetchOnce, headerOf, serveHttp, SocketReader, typeOf, type HeaderList, type HttpRequest, type HttpResponse } from '../http.ts';
import { SIGNALS, type Main, type Process, type Socket } from '../process.ts';
import { accessTime, httpTime, nginxTime, parts } from './dates.ts';

const now = (process: Process) => process.container.kernel.clock.now();

/** Waits for one of these signals. */
export function stopSignal(process: Process, ...signals: string[]): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  for (const signal of signals) process.on([signal], () => resolve(signal));
  return process.wait(promise);
}

/** A file below a folder, or null. */
function fileResponse(process: Process, root: string, { target, headers }: HttpRequest): HttpResponse | null {
  const path = decodeURIComponent(target.replace(/\?.*$/s, ''));
  const base = `${root}${path}`;
  const file = process.files.look(base)?.type === 'directory' ? `${base.replace(/\/$/, '')}/index.html` : base;
  const node = process.files.look(file);
  if (node?.type !== 'file') return null;
  const tag = `"${Math.floor(node.modified / 1000).toString(16)}-${node.size.toString(16)}"`;
  const about: HeaderList = [['Last-Modified', httpTime(node.modified)], ['ETag', tag], ['Accept-Ranges', 'bytes']];
  if (headerOf(headers, 'if-none-match') === tag) return { status: 304, headers: about };
  return { status: 200, headers: [...about, ['Content-Type', typeOf(file)]], body: node.data ?? new Uint8Array(node.size) };
}

export const httpd: Main = async (process) => {
  const address = process.container.spec.networks[0]?.address ?? '127.0.0.1';
  const stamp = () => {
    const { dayName, monthName, day, clock, milliseconds, year } = parts(now(process));
    return `${dayName} ${monthName} ${day} ${clock}.${milliseconds}000 ${year}`;
  };
  const root = '/usr/local/apache2';
  if (process.files.look(`${root}/conf/httpd.conf`)?.type !== 'file') {
    await process.complain(`httpd: Could not open configuration file ${root}/conf/httpd.conf: No such file or directory\n`);
    return 1;
  }
  const config = process.files.readText(`${root}/conf/httpd.conf`);
  const folder = /^\s*DocumentRoot\s+"?([^"\n]+)"?/m.exec(config)?.[1] ?? `${root}/htdocs`;
  const port = Number(/^\s*Listen\s+(?:\S+:)?(\d+)/m.exec(config)?.[1] ?? 80);
  for (let i = 0; i < 2; i++) await process.complain(`AH00558: httpd: Could not reliably determine the server's fully qualified domain name, using ${address}. Set the 'ServerName' directive globally to suppress this message\n`);
  process.memory = 4_800_000;
  await process.work(10);
  const version = process.env.HTTPD_VERSION ?? '2.4.72';
  await process.complain(`[${stamp()}] [mpm_event:notice] [pid ${process.pid}:tid ${process.pid}] AH00489: Apache/${version} (Unix) configured -- resuming normal operations\n`);
  await process.complain(`[${stamp()}] [core:notice] [pid ${process.pid}:tid ${process.pid}] AH00094: Command line: 'httpd -D FOREGROUND'\n`);
  const user = process.container.findUser('www-data');
  const workers = Array.from({ length: 3 }, () =>
    process.fork(async (worker) => {
      Object.assign(worker, { threads: 27, memory: 2_700_000 });
      await worker.exit;
    }, { user }),
  );
  let next = 0;
  process.listen(port, (socket, worker) =>
    serveHttp(socket, async (request) => {
      await worker.work(0.3);
      const response: HttpResponse = fileResponse(process, folder, request) ?? {
        status: 404,
        headers: [['Content-Type', 'text/html; charset=iso-8859-1']],
        body: '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">\n<html><head>\n<title>404 Not Found</title>\n</head><body>\n<h1>Not Found</h1>\n<p>The requested URL was not found on this server.</p>\n</body></html>\n',
      };
      const { length } = response.body as Uint8Array | string ?? '';
      await process.print(`${socket.remote.address} - - [${accessTime(now(process))}] "${request.method} ${request.target} HTTP/${request.version}" ${response.status} ${length ?? '-'}\n`);
      return { ...response, headers: [['Date', httpTime(now(process))], ['Server', `Apache/${version} (Unix)`], ...(response.headers ?? [])] };
    }), { worker: () => workers[next++ % workers.length] });
  const signal = await stopSignal(process, 'TERM', 'WINCH', 'INT');
  const [name, number] = signal === 'WINCH' ? ['SIGWINCH, shutting down gracefully', 'AH00492'] : ['SIGTERM, shutting down', 'AH00491'];
  await process.complain(`[${stamp()}] [mpm_event:notice] [pid ${process.pid}:tid ${process.pid}] ${number}: caught ${name}\n`);
  return 0;
};

/** Reads the few lines of a Caddyfile that small sites use: ports, `root`, `respond` and `reverse_proxy`. */
export const caddy: Main = async (process) => {
  const { args } = process;
  if (args[1] === 'version') return void (await process.print(`${process.env.CADDY_VERSION ?? 'v2.11.0'}\n`));
  const log = (level: string, fields: Record<string, unknown>) => process.complain(`${JSON.stringify({ level, ts: now(process) / 1000, ...fields })}\n`);
  const path = args.includes('--config') ? args[args.indexOf('--config') + 1]! : '/etc/caddy/Caddyfile';
  const config = process.files.look(path) ? process.files.readText(path).replace(/^\s*#.*$|\s#.*$/gm, '') : ':80 {\n}';
  process.memory = 44_000_000;
  process.threads = 13;
  await log('info', { msg: 'using config from file', file: path });
  await log('info', { msg: 'adapted config to JSON', adapter: 'caddyfile' });
  await process.work(25);
  await log('info', { logger: 'admin', msg: 'admin endpoint started', address: 'localhost:2019', enforce_origin: false, origins: ['//localhost:2019', '//[::1]:2019', '//127.0.0.1:2019'] });
  const port = Number(/^\S*:(\d+)\b/m.exec(config)?.[1] ?? 80);
  const root = /^\s*root\s+(?:\*\s+)?(\S+)/m.exec(config)?.[1] ?? '/usr/share/caddy';
  const target = /^\s*reverse_proxy\s+(?:\/\S*\s+)?(\S+)/m.exec(config)?.[1];
  const fixed = /^\s*respond\s+"([^"]*)"/m.exec(config)?.[1];
  await log('warn', { logger: 'http.auto_https', msg: 'server is listening only on the HTTP port, so no automatic HTTPS will be applied to this server', server_name: 'srv0', http_port: port });
  process.listen(2019, (socket) => serveHttp(socket, async () => ({ status: 200, headers: [['Content-Type', 'application/json']], body: '{}\n' })), { address: '127.0.0.1' });
  process.listen(port, (socket) =>
    serveHttp(socket, async (request) => {
      await process.work(0.4);
      const own: HeaderList = [['Server', 'Caddy'], ['Date', httpTime(now(process))]];
      if (fixed !== undefined) return { status: 200, headers: [...own, ['Content-Type', 'text/plain; charset=utf-8']], body: fixed };
      if (target) {
        const [host = '', port = '80'] = target.replace(/^https?:\/\//, '').split(':');
        try {
          const answer = await fetchOnce(process, host, Number(port), { method: request.method, target: request.target, headers: [...request.headers.filter(([name]) => name.toLowerCase() !== 'connection'), ['Via', '1.1 Caddy']], body: request.body });
          return {
            status: answer.status,
            headers: [['Via', '1.1 Caddy'], ...answer.headers.filter(([name]) => !/^(connection|transfer-encoding|keep-alive)$/i.test(name))],
            body: async (send) => {
              for (let piece = await answer.read(); piece; piece = await answer.read()) await send(piece);
              answer.close();
            },
          };
        } catch (error) {
          if (process.hasEnded) throw error;
          await log('error', { logger: 'http.log.error', msg: `dial tcp: ${host}:${port}: connect: connection refused`, status: 502 });
          return { status: 502, headers: own };
        }
      }
      const response = fileResponse(process, root, request) ?? { status: 404 };
      return { ...response, headers: [...own, ...(response.headers ?? [])] };
    }));
  await log('info', { logger: 'http.log', msg: 'server running', name: 'srv0', protocols: ['h1', 'h2', 'h3'] });
  await log('info', { msg: 'autosaved config (load with --resume flag)', file: '/config/caddy/autosave.json' });
  await log('info', { msg: 'serving initial configuration' });
  const signal = `SIG${await stopSignal(process, 'TERM', 'INT')}`;
  await log('info', { msg: 'shutting down apps, then terminating', signal });
  await log('warn', { msg: 'exiting; byeee!! 👋', signal });
  await log('info', { msg: 'shutdown complete', signal, exit_code: 0 });
  return 0;
};

export const memcached: Main = async (process) => {
  process.memory = 3_200_000;
  process.threads = 10;
  process.idle = 0.0003;
  const data = new Map<string, { flags: string; value: string }>();
  process.save = () => structuredClone(data);
  process.load = (state: typeof data) => {
    data.clear();
    for (const [key, value] of state) data.set(key, { ...value });
  };
  process.listen(11211, async (socket: Socket) => {
    const reader = new SocketReader(socket);
    for (let line = await reader.line(); line !== null; line = await reader.line()) {
      const [command = '', key = '', flags = '0', , size = '0'] = line.split(' ');
      await process.work(0.02);
      if (command === 'set' || command === 'add') {
        const value = new TextDecoder().decode((await reader.exactly(Number(size) + 2)).subarray(0, -2));
        const isNew = !data.has(key);
        if (command === 'set' || isNew) data.set(key, { flags, value });
        await socket.write(command === 'set' || isNew ? 'STORED\r\n' : 'NOT_STORED\r\n');
      } else if (command === 'get' || command === 'gets') {
        const found = line.split(' ').slice(1).flatMap((key) => (data.has(key) ? [[key, data.get(key)!] as const] : []));
        await socket.write(`${found.map(([key, { flags, value }]) => `VALUE ${key} ${flags} ${new TextEncoder().encode(value).length}\r\n${value}\r\n`).join('')}END\r\n`);
      } else if (command === 'delete') {
        await socket.write(data.delete(key) ? 'DELETED\r\n' : 'NOT_FOUND\r\n');
      } else if (command === 'stats') {
        await socket.write(`STAT pid ${process.pid}\r\nSTAT uptime ${Math.floor((now(process) - process.started) / 1000)}\r\nSTAT version ${process.env.MEMCACHED_VERSION ?? '1.6.41'}\r\nSTAT curr_items ${data.size}\r\nEND\r\n`);
      } else if (command === 'version') {
        await socket.write(`VERSION ${process.env.MEMCACHED_VERSION ?? '1.6.41'}\r\n`);
      } else if (command === 'quit') {
        return;
      } else {
        await socket.write('ERROR\r\n');
      }
    }
  });
  await stopSignal(process, 'TERM', 'INT');
  return 0;
};

/** Starts and logs like MariaDB. It does not know any SQL. */
export const mariadb: Main = async (process) => {
  const { files, container } = process;
  const { random } = container.kernel;
  const version = `${(process.env.MARIADB_VERSION ?? '1:13.1.2').replace(/^1:|\+.*$/g, '')}-MariaDB-ubu2604`;
  const stamp = () => {
    const { year, month, day, clock } = parts(now(process));
    return `${year}-${month}-${day} ${clock}`;
  };
  const note = (text: string) => process.complain(`${stamp()} 0 [Note] ${text}\n`);
  process.memory = 138_000_000;
  process.threads = 12;
  process.idle = 0.0012;
  await note(`Starting MariaDB ${version} source revision 8d58226507635114bf4547ce4e10a61f3e578c00 as process ${process.pid}`);
  await note('InnoDB: Compressed tables use zlib 1.3.1');
  await note('InnoDB: Using Linux native AIO');
  await note('InnoDB: Initializing buffer pool, total size = 128.000MiB, chunk size = 2.000MiB');
  await process.work(180);
  await note('InnoDB: Completed initialization of buffer pool');
  await note('InnoDB: 128 rollback segments in 3 undo tablespaces are active.');
  await note(`InnoDB: log sequence number 45${random.integer(500, 900)}; transaction id 14`);
  await process.work(260);
  await note("Server socket created on IP: '0.0.0.0', port: '3306'.");
  await note("Server socket created on IP: '::', port: '3306'.");
  files.makeFolder('/run/mysqld', { parents: true });
  process.listen(3306, async (socket) => {
    // The greeting of the protocol, so that a client at least sees what it has reached.
    const greeting = new TextEncoder().encode(`\x0a5.5.5-${version}\0`);
    await socket.write(new Uint8Array([greeting.length, 0, 0, 0, ...greeting]));
    await socket.read();
  });
  process.listenUnix('/run/mysqld/mysqld.sock', async (socket) => void (await socket.read()));
  await note('mariadbd: Event Scheduler: Loaded 0 events');
  await process.complain(`${stamp()} 0 [Note] mariadbd: ready for connections.\nVersion: '${version}'  socket: '/run/mysqld/mysqld.sock'  port: 3306  mariadb.org binary distribution\n`);
  await stopSignal(process, 'TERM');
  await note('mariadbd (initiated by: unknown): Normal shutdown');
  await note('InnoDB: Starting shutdown...');
  await process.sleep(120);
  await note('InnoDB: Shutdown completed; log sequence number 45969; transaction id 15');
  await note('mariadbd: Shutdown complete');
  return 0;
};

export const mariadbEntrypoint: Main = async (process) => {
  const { files, env } = process;
  const args = process.args.slice(1);
  if (args[0]?.startsWith('-')) args.unshift('mariadbd');
  if (args[0] !== 'mariadbd') return process.exec(args);
  const note = (text: string, level = 'Note') => {
    const { year, month, day, clock } = parts(now(process));
    return process.print(`${year}-${month}-${day} ${clock}+00:00 [${level}] [Entrypoint]: ${text}\n`);
  };
  await note(`Entrypoint script for MariaDB Server ${env.MARIADB_VERSION ?? ''} started.`);
  await note("Switching to dedicated user 'mysql'");
  process.user = process.container.findUser('mysql');
  if (!files.look('/var/lib/mysql/mysql')) {
    if (!Object.keys(env).some((name) => /^(MARIADB|MYSQL)_(ROOT_PASSWORD(_HASH)?|ALLOW_EMPTY(_ROOT)?_PASSWORD|RANDOM_ROOT_PASSWORD)$/.test(name))) {
      await note('Database is uninitialized and password option is not specified\n    You need to specify one of MARIADB_ROOT_PASSWORD, MARIADB_ROOT_PASSWORD_HASH, MARIADB_ALLOW_EMPTY_ROOT_PASSWORD and MARIADB_RANDOM_ROOT_PASSWORD', 'ERROR');
      return 1;
    }
    await note('Initializing database files');
    await process.work(900);
    for (const folder of ['mysql', 'performance_schema', 'sys', ...(env.MARIADB_DATABASE ? [env.MARIADB_DATABASE] : [])]) files.makeFolder(`/var/lib/mysql/${folder}`, { parents: true, mode: 0o700, uid: process.user.uid, gid: process.user.gid });
    files.write('/var/lib/mysql/ibdata1', new Uint8Array(12 * 1024), { mode: 0o660, uid: process.user.uid, gid: process.user.gid });
    await note('Database files initialized');
    await note('MariaDB init process done. Ready for start up.');
  }
  return process.exec(args);
};

export const whoami: Main = async (process) => {
  process.memory = 5_600_000;
  process.threads = 7;
  const port = Number(process.args[process.args.indexOf('--port') + 1] ?? process.env.WHOAMI_PORT_NUMBER ?? 80) || 80;
  await process.complain(`${nginxTime(now(process))} Starting up on port ${port}\n`);
  process.listen(port, (socket) =>
    serveHttp(socket, async (request) => {
      await process.work(0.2);
      const lines = [
        `Hostname: ${process.container.spec.hostname}`,
        'IP: 127.0.0.1',
        'IP: ::1',
        ...process.container.spec.networks.map(({ address }) => `IP: ${address}`),
        `RemoteAddr: ${socket.remote.address}:${socket.remote.port}`,
        `${request.method} ${request.target} HTTP/${request.version}`,
        ...request.headers.map(([name, value]) => `${name}: ${value}`),
      ];
      return { status: 200, headers: [['Date', httpTime(now(process))], ['Content-Type', 'text/plain; charset=utf-8']], body: `${lines.join('\n')}\n\n` };
    }));
  // A program in Go ends at SIGTERM with 2 if it does not say anything else, also as process 1.
  const signal = await stopSignal(process, 'TERM', 'INT');
  return signal === 'TERM' ? 2 : 128 + SIGNALS.INT!;
};

export const hello: Main = async (process) => {
  await process.print(HELLO);
};

const HELLO = `
Hello from Docker!
This message shows that your installation appears to be working correctly.

To generate this message, Docker took the following steps:
 1. The Docker client contacted the Docker daemon.
 2. The Docker daemon pulled the "hello-world" image from the Docker Hub.
    (arm64v8)
 3. The Docker daemon created a new container from that image which runs the
    executable that produces the output you are currently reading.
 4. The Docker daemon streamed that output to the Docker client, which sent it
    to your terminal.

To try something more ambitious, you can run an Ubuntu container with:
 $ docker run -it ubuntu bash

Share images, automate workflows, and more with a free Docker ID:
 https://hub.docker.com/

For more examples and ideas, visit:
 https://docs.docker.com/get-started/

`;
