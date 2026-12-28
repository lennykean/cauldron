// nginx: a master and its workers, files from the container, and proxy_pass.
// It reads the real configuration files, and knows the directives that small
// setups use.

import type { FileNode, Files } from '../files.ts';
import { HttpClient, headerOf, serveHttp, typeOf, type HeaderList, type HttpRequest, type HttpResponse } from '../http.ts';
import { KERNEL_VERSION } from '../kernel.ts';
import { LookupError, type Main, type Process, type Socket } from '../process.ts';
import { accessTime, httpTime, nginxTime } from './dates.ts';

interface Directive {
  name: string;
  args: string[];
  block: Directive[] | null;
  /** For messages: the file and the line. */
  place: string;
}

class ConfigError extends Error {}

function parse(text: string, path: string): Directive[] {
  const words = [...text.matchAll(/#[^\n]*|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|[{};]|(?:\$\{\w+\}|[^\s{};])+/g)].filter(([word]) => !word.startsWith('#'));
  let at = 0;
  const lineOf = (index: number) => text.slice(0, index).split('\n').length;
  const readBlock = (isInside: boolean): Directive[] => {
    const directives: Directive[] = [];
    for (;;) {
      const first = words[at++];
      if (!first) {
        if (isInside) throw new ConfigError(`unexpected end of file, expecting "}" in ${path}:${lineOf(text.length)}`);
        return directives;
      }
      if (first[0] === '}') return directives;
      const place = `${path}:${lineOf(first.index)}`;
      const args: string[] = [];
      for (;;) {
        const word = words[at++];
        if (!word || word[0] === '}') throw new ConfigError(`directive "${first[0]}" is not terminated by ";" in ${place}`);
        if (word[0] === ';' || word[0] === '{') {
          directives.push({ name: first[0], args, place, block: word[0] === '{' ? readBlock(true) : null });
          break;
        }
        args.push(word[1] ?? word[2] ?? word[0]);
      }
    }
  };
  return readBlock(false);
}

/** Reads a file, and what it includes. */
function readConfig(files: Files, path: string): Directive[] {
  if (!files.look(path)) throw new ConfigError(`open() "${path}" failed (2: No such file or directory)`);
  const expand = (directives: Directive[]): Directive[] =>
    directives.flatMap((directive) => {
      if (directive.name !== 'include') return { ...directive, block: directive.block && expand(directive.block) };
      const wanted = directive.args[0]!.startsWith('/') ? directive.args[0]! : `/etc/nginx/${directive.args[0]}`;
      const folder = wanted.slice(0, wanted.lastIndexOf('/'));
      const pattern = new RegExp(`^${wanted.slice(folder.length + 1).replaceAll('.', '\\.').replaceAll('*', '.*')}$`);
      if (files.look(folder)?.type !== 'directory') return [];
      return files.list(folder).filter(({ name }) => pattern.test(name) && name !== 'mime.types').flatMap(({ name }) => readConfig(files, `${folder}/${name}`));
    });
  return expand(parse(files.readText(path), path));
}

const all = (block: Directive[] | null, name: string) => (block ?? []).filter((directive) => directive.name === name);

interface Config {
  servers: Directive[];
  upstreams: Map<string, { hosts: string[]; keepalive: number }>;
  workers: string;
}

function load(files: Files): Config {
  const top = readConfig(files, '/etc/nginx/nginx.conf');
  const http = all(top, 'http')[0]?.block ?? [];
  const upstreams = new Map(
    all(http, 'upstream').map(({ args, block }) => [
      args[0]!,
      { hosts: all(block, 'server').map(({ args }) => args[0]!), keepalive: Number(all(block, 'keepalive')[0]?.args[0] ?? 0) },
    ]),
  );
  return { servers: all(http, 'server'), upstreams, workers: all(top, 'worker_processes')[0]?.args[0] ?? '1' };
}

/** nginx looks up all names when it starts, and does not start without them. */
async function checkUpstreams(process: Process, { servers, upstreams }: Config): Promise<void> {
  const check = async (host: string, place: string) => {
    try {
      await process.lookup(host.replace(/:\d+$/, ''));
    } catch (error) {
      if (error instanceof LookupError) throw new ConfigError(`host not found in upstream "${host}" in ${place}`);
      throw error;
    }
  };
  for (const { block } of servers) {
    for (const location of [...all(block, 'location')]) {
      for (const { args, place } of all(location.block, 'proxy_pass')) {
        const host = args[0]!.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        const known = upstreams.get(host);
        if (args[0]!.includes('$')) continue;
        for (const each of known?.hosts ?? [host]) await check(each, place);
      }
    }
  }
}

const portsOf = (server: Directive) => {
  const ports = all(server.block, 'listen').map(({ args }) => Number(/(?:^|:)(\d+)$/.exec(args[0]!)?.[1] ?? 80));
  return ports.length > 0 ? [...new Set(ports)] : [80];
};

function findLocation(server: Directive, path: string): Directive | null {
  let best: Directive | null = null;
  let length = -1;
  for (const location of all(server.block, 'location')) {
    const [first = '', second] = location.args;
    if (first === '=' && second === path) return location;
    const prefix = second === undefined ? first : first === '^~' ? second : null;
    if (prefix !== null && path.startsWith(prefix) && prefix.length > length) [best, length] = [location, prefix.length];
  }
  if (best?.args[0] === '^~') return best;
  for (const location of all(server.block, 'location')) {
    const [kind, pattern] = location.args;
    if ((kind === '~' || kind === '~*') && new RegExp(pattern!, kind === '~*' ? 'i' : '').test(path)) return location;
  }
  return best;
}

/** One worker, with its connections to other servers that it can use again. */
class Worker {
  readonly process: Process;
  readonly #getConfig: () => Config;
  readonly #version: string;
  readonly #idle = new Map<string, HttpClient[]>();

  constructor(process: Process, getConfig: () => Config) {
    this.process = process;
    this.#getConfig = getConfig;
    this.#version = process.env.NGINX_VERSION ?? '1.31.11';
  }

  serve(socket: Socket, number: number): Promise<void> {
    const { process } = this;
    return serveHttp(socket, async (request) => {
      const config = this.#getConfig();
      const servers = config.servers.filter((server) => portsOf(server).includes(socket.local.port));
      const host = (headerOf(request.headers, 'host') ?? '').replace(/:\d+$/, '');
      const server = servers.find(({ block }) => all(block, 'server_name').some(({ args }) => args.includes(host))) ?? servers[0]!;
      const context = { request, socket, number, server, host };
      let sent = 0;
      await process.work(0.15);
      const response = await this.#answer(context, config);
      const { status, body = '', headers = [] } = response;
      const log = () => {
        const field = (name: string) => headerOf(request.headers, name) ?? '-';
        return process.print(
          `${socket.remote.address} - - [${accessTime(process.container.kernel.clock.now())}] "${request.method} ${request.target} HTTP/${request.version}" ${status} ${sent} "${field('referer')}" "${field('user-agent')}" "${field('x-forwarded-for')}"\n`,
        );
      };
      const common: HeaderList = [['Server', `nginx/${this.#version}`], ['Date', httpTime(process.container.kernel.clock.now())]];
      if (typeof body !== 'function') {
        if (request.method !== 'HEAD') sent = typeof body === 'string' ? new TextEncoder().encode(body).length : body.length;
        await log();
        return { status, body, headers: [...common, ...headers] };
      }
      return {
        status,
        headers: [...common, ...headers],
        body: async (send) => {
          try {
            await body(async (piece) => {
              sent += piece.length;
              await send(piece);
            });
          } finally {
            await log();
          }
        },
      };
    });
  }

  async #answer(context: RequestContext, config: Config): Promise<HttpResponse> {
    const { request, server } = context;
    const path = decodeURIComponent(request.target.replace(/\?.*$/s, ''));
    const location = findLocation(server, path);
    const blocks = [location?.block ?? [], server.block ?? []];
    const setting = (name: string) => blocks.map((block) => all(block, name)[0]?.args).find((args) => args !== undefined);
    const response = await this.#respond(context, location, path, setting, config);
    const page = blocks.flatMap((block) => all(block, 'error_page')).find(({ args }) => args.slice(0, -1).includes(String(response.status)))?.args.at(-1);
    if (page && response.status >= 400) {
      const node = this.process.files.look(`${setting('root')?.[0] ?? DEFAULT_ROOT}${page}`);
      if (node?.type === 'file' && node.data) return { status: response.status, headers: [['Content-Type', 'text/html']], body: node.data };
    }
    const added: HeaderList = blocks.flatMap((block) => all(block, 'add_header')).map(({ args }) => [args[0]!, fill(args[1] ?? '', context)]);
    return added.length > 0 && response.status < 400 ? { ...response, headers: [...(response.headers ?? []), ...added] } : response;
  }

  async #respond(context: RequestContext, location: Directive | null, path: string, setting: (name: string) => string[] | undefined, config: Config): Promise<HttpResponse> {
    const { request } = context;
    const fixed = setting('return');
    if (fixed) {
      const status = Number(fixed[0]);
      const text = fill(fixed[1] ?? '', context);
      if (status >= 300 && status < 400) return { ...this.#page(status), headers: [['Content-Type', 'text/html'], ['Location', text]] };
      return fixed[1] === undefined ? this.#page(status) : { status, headers: [['Content-Type', 'text/plain']], body: text };
    }
    const proxy = all(location?.block ?? null, 'proxy_pass')[0]?.args[0];
    if (proxy) return this.#forward(context, location!, fill(proxy, context), config);
    if (request.method !== 'GET' && request.method !== 'HEAD') return this.#page(405);

    const alias = all(location?.block ?? null, 'alias')[0]?.args[0];
    const root = setting('root')?.[0] ?? DEFAULT_ROOT;
    const fileOf = (path: string) => (alias ? alias + path.slice(location!.args.at(-1)!.length) : root + path);
    const index = setting('index') ?? ['index.html'];
    const files = this.process.files;
    const candidates = setting('try_files')?.map((name) => fill(name, context));
    if (candidates) {
      const last = candidates.pop()!;
      const found = candidates.find((name) => (name.endsWith('/') ? files.look(fileOf(name))?.type === 'directory' : files.look(fileOf(name))?.type === 'file'));
      if (!found && last.startsWith('=')) return this.#page(Number(last.slice(1)));
      path = found ?? last;
    }
    const node = files.look(fileOf(path));
    if (node?.type === 'directory') {
      if (!path.endsWith('/')) return { ...this.#page(301), headers: [['Content-Type', 'text/html'], ['Location', `http://${headerOf(request.headers, 'host') ?? context.host}${path}/`]] };
      for (const name of index) {
        const page = files.look(`${fileOf(path)}${name}`);
        if (page?.type === 'file') return this.#file(page, name, request);
      }
      await this.#complain(context, `directory index of "${fileOf(path)}" is forbidden`);
      return this.#page(403);
    }
    if (node?.type === 'file') return this.#file(node, path, request);
    await this.#complain(context, `open() "${fileOf(path)}" failed (2: No such file or directory)`);
    return this.#page(404);
  }

  #file(node: FileNode, name: string, { headers }: HttpRequest): HttpResponse {
    const seconds = Math.floor(node.modified / 1000);
    const tag = `"${seconds.toString(16)}-${node.size.toString(16)}"`;
    const about: HeaderList = [['Last-Modified', httpTime(node.modified)], ['ETag', tag]];
    if (headerOf(headers, 'if-none-match') === tag || Date.parse(headerOf(headers, 'if-modified-since') ?? '') >= seconds * 1000) return { status: 304, headers: about };
    return { status: 200, headers: [['Content-Type', typeOf(name)], ...about, ['Accept-Ranges', 'bytes']], body: node.data ?? new Uint8Array(node.size) };
  }

  #page(status: number): HttpResponse {
    const title = { 301: '301 Moved Permanently', 302: '302 Found', 403: '403 Forbidden', 404: '404 Not Found', 405: '405 Not Allowed', 502: '502 Bad Gateway' }[status] ?? String(status);
    const lines = ['<html>', `<head><title>${title}</title></head>`, '<body>', `<center><h1>${title}</h1></center>`, `<hr><center>nginx/${this.#version}</center>`, '</body>', '</html>', ''];
    return { status, headers: [['Content-Type', 'text/html']], body: lines.join('\r\n') };
  }

  /** `proxy_pass`. The answer goes back piece by piece, as it comes. */
  async #forward(context: RequestContext, location: Directive, target: string, { upstreams }: Config): Promise<HttpResponse> {
    const { request, server } = context;
    const { process } = this;
    const [, host = '', path] = /^https?:\/\/([^/]+)(\/.*)?$/.exec(target) ?? [];
    const upstream = upstreams.get(host);
    const address = upstream ? upstream.hosts[context.number % upstream.hosts.length]! : host;
    const [name = '', port = '80'] = address.split(':');
    const prefix = location.args.at(-1)!;
    const settings = [...all(server.block, 'proxy_set_header'), ...all(location.block, 'proxy_set_header')];
    const set = new Map(settings.map(({ args }) => [args[0]!.toLowerCase(), args] as const));
    const headers: HeaderList = [
      ...(set.has('host') ? [] : [['Host', host] as [string, string]]),
      ...(set.has('connection') ? [] : [['Connection', 'close'] as [string, string]]),
      ...[...set.values()].map(([name = '', value = '']): [string, string] => [name, fill(value, context)]).filter(([, value]) => value !== ''),
      ...request.headers.filter(([name]) => !set.has(name.toLowerCase()) && !['host', 'connection', 'keep-alive', 'transfer-encoding'].includes(name.toLowerCase())),
    ];
    const idle = this.#idle.get(address) ?? [];
    this.#idle.set(address, idle);
    let ip = name;
    try {
      ip = await process.lookup(name);
      const client = idle.pop() ?? new HttpClient(await process.connect(ip, Number(port)));
      const version = all(location.block, 'proxy_http_version')[0]?.args[0] ?? '1.0';
      const answer = await client.request({ method: request.method, target: path === undefined ? request.target : path + request.target.slice(prefix.length), headers, body: request.body, version });
      const canKeep = idle.length < (upstream?.keepalive ?? 0) && answer.version === '1.1' && (headerOf(answer.headers, 'connection') ?? '').toLowerCase() !== 'close';
      return {
        status: answer.status,
        headers: answer.headers.filter(([name]) => !['connection', 'keep-alive', 'date', 'server', 'transfer-encoding'].includes(name.toLowerCase())),
        body: async (send) => {
          let isComplete = false;
          try {
            for (let piece = await answer.read(); piece; piece = await answer.read()) await send(piece);
            isComplete = true;
          } finally {
            if (canKeep && isComplete) idle.push(client);
            else client.socket.close();
          }
        },
      };
    } catch (error) {
      if (process.hasEnded) throw error;
      const reason = error instanceof LookupError ? `${name} could not be resolved (3: Host not found)` : 'connect() failed (111: Connection refused) while connecting to upstream';
      await this.#complain(context, reason, `, upstream: "http://${ip}:${port}${request.target}"`);
      return this.#page(502);
    }
  }

  #complain({ request, socket, number, server }: RequestContext, problem: string, upstream = ''): Promise<void> {
    const { process } = this;
    const name = all(server.block, 'server_name')[0]?.args[0] ?? '';
    return process.complain(
      `${nginxTime(process.container.kernel.clock.now())} [error] ${process.pid}#${process.pid}: *${number} ${problem}, client: ${socket.remote.address}, server: ${name}, request: "${request.method} ${request.target} HTTP/${request.version}"${upstream}, host: "${headerOf(request.headers, 'host') ?? ''}"\n`,
    );
  }
}

const DEFAULT_ROOT = '/etc/nginx/html';

interface RequestContext {
  request: HttpRequest;
  socket: Socket;
  /** Of the connection, for the log. */
  number: number;
  server: Directive;
  host: string;
}

function fill(text: string, { request, socket, host }: RequestContext): string {
  return text.replace(/\$\{?(\w+)\}?/g, (_, name: string) => {
    const [path = '', args = ''] = request.target.split(/\?(.*)/s);
    const forwarded = headerOf(request.headers, 'x-forwarded-for');
    const known: Record<string, string> = {
      host,
      http_host: headerOf(request.headers, 'host') ?? '',
      uri: path,
      request_uri: request.target,
      args,
      is_args: args ? '?' : '',
      remote_addr: socket.remote.address,
      scheme: 'http',
      request_method: request.method,
      server_port: String(socket.local.port),
      proxy_add_x_forwarded_for: forwarded ? `${forwarded}, ${socket.remote.address}` : socket.remote.address,
      connection_upgrade: '',
    };
    return known[name] ?? (name.startsWith('http_') ? (headerOf(request.headers, name.slice(5).replaceAll('_', '-')) ?? '') : '');
  });
}

export const nginx: Main = async (process) => {
  const { container, files, args } = process;
  const { clock, random, cpus } = container.kernel;
  const version = process.env.NGINX_VERSION ?? '1.31.11';
  const notice = (text: string) => process.complain(`${nginxTime(clock.now())} [notice] ${process.pid}#${process.pid}: ${text}\n`);

  if (args[1] === '-v' || args[1] === '-V') return void (await process.complain(`nginx version: nginx/${version}\n`));
  let config: Config;
  try {
    config = load(files);
    await checkUpstreams(process, config);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    await process.complain(`${args[1] === '-t' ? '' : `${nginxTime(clock.now())} [emerg] ${process.pid}#${process.pid}: ${error.message}\n`}nginx: [emerg] ${error.message}\n`);
    if (args[1] === '-t') await process.complain('nginx: configuration file /etc/nginx/nginx.conf test failed\n');
    return 1;
  }
  if (args[1] === '-t') {
    await process.complain('nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful\n');
    return 0;
  }
  if (args[1] === '-s') {
    const signal = { reload: 1, stop: 15, quit: 3 }[args[2] ?? ''];
    if (!signal) return void (await process.complain(`nginx: invalid option: "-s ${args[2] ?? ''}"\n`));
    await process.complain(`${nginxTime(clock.now())} [notice] ${process.pid}#${process.pid}: signal process started\n`);
    container.main?.signal(signal);
    return 0;
  }

  process.command = `nginx: master process ${args.join(' ')}`;
  process.memory = 6_200_000;
  await process.work(18);
  const user = container.findUser(files.look('/etc/passwd') && files.readText('/etc/passwd').includes('\nnginx:') ? 'nginx' : '');

  let workers: Worker[] = [];
  let connections = 0;
  const startWorkers = async () => {
    const count = config.workers === 'auto' ? cpus : Number(config.workers) || 1;
    const old = workers;
    workers = [];
    await notice('start worker processes');
    for (let i = 0; i < count; i++) {
      const child = process.fork(async (worker) => {
        worker.command = 'nginx: worker process';
        worker.memory = () => 2_950_000 + Math.min(connections, 40) * 9_000;
        await worker.exit;
      }, { user });
      workers.push(new Worker(child, () => config));
      await notice(`start worker process ${child.pid}`);
    }
    for (const { process } of old) process.end(0);
  };

  await notice('using the "epoll" event method');
  await notice(`nginx/${version}`);
  await notice(`OS: Linux ${KERNEL_VERSION}`);
  await notice('getrlimit(RLIMIT_NOFILE): 1048576:1048576');
  await startWorkers();

  const chosen = new WeakMap<Process, Worker>();
  for (const port of new Set(config.servers.flatMap(portsOf))) {
    process.listen(port, (socket, worker) => chosen.get(worker)!.serve(socket, ++connections), {
      worker: () => {
        const worker = workers[random.integer(0, workers.length - 1)]!;
        chosen.set(worker.process, worker);
        return worker.process;
      },
    });
  }

  const stop = Promise.withResolvers<string>();
  process.on(['QUIT'], () => stop.resolve('signal 3 (SIGQUIT) received, shutting down'));
  process.on(['TERM', 'INT'], () => stop.resolve('signal 15 (SIGTERM) received, exiting'));
  process.on(['HUP'], () => {
    process.background(
      (async () => {
        await notice('signal 1 (SIGHUP) received, reconfiguring');
        try {
          const next = load(files);
          await checkUpstreams(process, next);
          config = next;
          await notice('reconfiguring');
          await startWorkers();
        } catch (error) {
          if (!(error instanceof ConfigError)) throw error;
          await process.complain(`${nginxTime(clock.now())} [emerg] ${process.pid}#${process.pid}: ${error.message}\n`);
        }
      })(),
    );
  });
  await notice(await process.wait(stop.promise));
  for (const { process: worker } of workers) {
    worker.end(0);
    await notice(`signal 17 (SIGCHLD) received from ${worker.pid}`);
    await notice(`worker process ${worker.pid} exited with code 0`);
  }
  await notice('exit');
  return 0;
};

/** /docker-entrypoint.sh of the image, with what it prints. */
export const nginxEntrypoint: Main = async (process) => {
  const [script = '', ...args] = process.args;
  if (args[0] !== 'nginx' || process.env.NGINX_ENTRYPOINT_QUIET_LOGS) return process.exec(args);
  const log = async (text: string) => {
    await process.print(`${text}\n`);
    await process.work(1.5);
  };
  const { files } = process;
  await log(`${script}: /docker-entrypoint.d/ is not empty, will attempt to perform configuration`);
  await log(`${script}: Looking for shell scripts in /docker-entrypoint.d/`);
  const listen = '/etc/nginx/conf.d/default.conf';
  for (const { name } of files.list('/docker-entrypoint.d')) {
    await log(`${script}: ${name.endsWith('.envsh') ? 'Sourcing' : 'Launching'} /docker-entrypoint.d/${name}`);
    if (!name.startsWith('10-')) continue;
    const isOurs = files.mountAt(listen) === null;
    if (!files.look(listen)) await log(`${name}: info: ${listen} is not a file or does not exist`);
    else if (files.mountAt(listen)?.readOnly) await log(`${name}: info: can not modify ${listen} (read-only file system?)`);
    else if (isOurs) {
      await log(`${name}: info: Getting the checksum of ${listen}`);
      files.write(listen, files.readText(listen).replace(/^( *)listen( +)80;$/m, '$1listen$280;\n$1listen  [::]:80;'));
      await log(`${name}: info: Enabled listen on IPv6 in ${listen}`);
    } else await log(`${name}: info: ${listen} differs from the packaged version`);
  }
  await log(`${script}: Configuration complete; ready for start up`);
  // The scripts were processes too.
  process.container.nextPid = Math.max(process.container.nextPid, 30);
  return process.exec(args);
};
