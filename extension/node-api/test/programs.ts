// Code for Node, as extensions have it. compare.test.ts runs it with Node's own modules and with ours.

import { exec, execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Transform, pipeline } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect, promisify } from 'node:util';

/** What code can see of an error. */
const about = ({ name, code, syscall, message }: any) => ({ name, code, syscall, message });
const failure = (run: Promise<unknown>) => run.then(() => 'It worked', about);
/** The engine cannot make links, so there is no `fs.symlink`. */
const link = (target: string, name: string) => promisify(execFile)('ln', ['-s', target, name]);

/** `folder` is empty, and the program at `port` answers as in compare.test.ts. */
export const programs: Record<string, (folder: string, port: number) => Promise<unknown>> = {
  async 'files with promises'(folder) {
    const file = path.join(folder, 'a.txt');
    await fs.promises.writeFile(file, 'Grüße');
    await fs.promises.appendFile(file, '!');
    await fs.promises.mkdir(path.join(folder, 'deep/er'), { recursive: true });
    await fs.promises.rename(file, path.join(folder, 'deep/b.txt'));
    await fs.promises.copyFile(path.join(folder, 'deep/b.txt'), path.join(folder, 'c.txt'));
    const entries = await fs.promises.readdir(folder, { withFileTypes: true });
    const { size } = await fs.promises.stat(path.join(folder, 'c.txt'));
    const bytes = await fs.promises.readFile(path.join(folder, 'c.txt'));
    await fs.promises.rm(path.join(folder, 'deep'), { recursive: true });
    return { size, isBuffer: Buffer.isBuffer(bytes), text: bytes.toString('utf8'), entries: entries.map((entry) => [entry.name, entry.isDirectory(), entry.isFile()]).sort(), left: await fs.promises.readdir(folder) };
  },

  async 'files that are not there'(folder) {
    const missing = path.join(folder, 'missing');
    return [
      await failure(fs.promises.readFile(missing)),
      await failure(fs.promises.stat(missing)),
      await failure(fs.promises.readdir(missing)),
      await failure(fs.promises.readFile(folder)),
      await new Promise((resolve) => fs.readFile(missing, 'utf8', (error) => resolve(about(error)))),
      await new Promise((resolve) => fs.access(missing, (error) => resolve(about(error)))),
    ];
  },

  async 'files at once'(folder) {
    const at = (name: string) => path.join(folder, name);
    fs.writeFileSync(at('a.txt'), 'Grüße');
    fs.appendFileSync(at('a.txt'), '!');
    fs.writeFileSync(at('a.txt'), '?', { flag: 'a' });
    fs.writeFileSync(at('hex'), '4772', 'hex');
    const created = [fs.mkdirSync(at('one/two/three'), { recursive: true }), fs.mkdirSync(at('one/two'), { recursive: true }), fs.mkdirSync(at('plain'))];
    fs.renameSync(at('hex'), at('one/hex'));
    fs.copyFileSync(at('one/hex'), at('one/two/copy'));
    await link('one/two', at('link'));

    const descriptor = fs.openSync(at('log'), 'a+');
    const written = [fs.writeSync(descriptor, 'first\n'), fs.writeSync(descriptor, Buffer.from('a second line'), 2, 6)];
    fs.closeSync(descriptor);
    const reader = fs.openSync(at('log'), 'r');
    const piece = Buffer.alloc(8, '.');
    const read = [fs.readSync(reader, piece, 1, 3, 0), fs.readSync(reader, piece, 4, 2, null), fs.fstatSync(reader).size, piece.toString()];
    fs.closeSync(reader);

    const { size, mode } = fs.statSync(at('link/copy'));
    const seen = {
      created: created.map((name) => name && path.relative(folder, name)),
      text: fs.readFileSync(at('a.txt'), 'utf8'),
      hex: fs.readFileSync(at('link/copy'), { encoding: 'latin1' }),
      log: fs.readFileSync(at('log'), 'utf8'),
      written,
      read,
      size,
      isFile: (mode & fs.constants.S_IFMT) === fs.constants.S_IFREG,
      names: fs.readdirSync(folder).sort(),
      all: (fs.readdirSync(folder, { recursive: true }) as string[]).sort(),
      entries: fs.readdirSync(at('one'), { withFileTypes: true }).map((entry) => [entry.name, entry.isDirectory(), entry.parentPath]).sort(),
      link: [fs.readlinkSync(at('link')), fs.realpathSync(at('link/copy')), fs.realpathSync.native(at('link/three')), fs.lstatSync(at('link')).isSymbolicLink(), fs.statSync(at('link')).isDirectory()],
      exists: [fs.existsSync(at('link/three')), fs.existsSync(at('link/four')), fs.existsSync(at('a.txt/b'))],
      missing: [fs.statSync(at('nothing'), { throwIfNoEntry: false }), fs.lstatSync(at('b/c'), { throwIfNoEntry: false })],
    };
    fs.unlinkSync(at('link'));
    fs.rmdirSync(at('plain'));
    fs.rmSync(at('one'), { recursive: true });
    fs.rmSync(at('nothing'), { force: true });
    return { seen, left: fs.readdirSync(folder).sort() };
  },

  async 'files at once that are not there'(folder) {
    const at = (name: string) => path.join(folder, name);
    fs.writeFileSync(at('file'), '');
    fs.mkdirSync(at('folder/inner'), { recursive: true });
    await link('circle', at('circle'));
    const attempts: (() => unknown)[] = [];
    for (const name of ['missing', 'file/below', 'circle']) {
      for (const run of [fs.statSync, fs.accessSync, fs.readFileSync, fs.readdirSync, fs.realpathSync.native, (path: string) => fs.openSync(path, 'r')]) attempts.push(() => run(at(name)));
    }
    attempts.push(
      () => fs.lstatSync(at('missing')),
      () => fs.statSync(at('file/below'), { throwIfNoEntry: false }),
      () => fs.readFileSync(at('folder')),
      () => fs.readdirSync(at('file')),
      () => fs.readlinkSync(at('file')),
      () => fs.readlinkSync(at('missing')),
      () => fs.mkdirSync(at('folder')),
      () => fs.mkdirSync(at('missing/below')),
      () => fs.unlinkSync(at('missing')),
      () => fs.rmdirSync(at('folder')),
      () => fs.rmdirSync(at('missing')),
      () => fs.rmSync(at('missing')),
      () => fs.writeFileSync(at('file'), '', { flag: 'wx' }),
      () => fs.writeFileSync(at('missing/below'), ''),
      () => fs.writeFileSync(at('folder'), ''),
      () => fs.openSync(at('file'), 'wx'),
      () => fs.copyFileSync(at('folder/missing'), at('file')),
      () => fs.closeSync(9999),
    );
    return attempts.map((attempt) => {
      try {
        return ['It worked', attempt()];
      } catch (error: any) {
        return { code: error.code, syscall: error.syscall, path: error.path, message: error.message, errno: typeof error.errno };
      }
    });
  },

  async 'files as streams'(folder) {
    const file = path.join(folder, 'large');
    const target = fs.createWriteStream(file);
    for (let i = 0; i < 1000; i++) target.write(`line ${i}\n`);
    target.end();
    await once(target, 'finish');
    let text = '';
    for await (const piece of fs.createReadStream(file, 'utf8')) text += piece;
    return createHash('sha256').update(text).digest('hex');
  },

  async 'programs and how they end'(folder) {
    const run = async (command: string, args: string[], start?: (child: ReturnType<typeof spawn>) => void) => {
      const child = spawn(command, args, { cwd: folder, env: { ...process.env, WORD: 'hello' } });
      const events: unknown[] = [];
      let [output, errors] = ['', ''];
      child.stdout!.on('data', (data) => (output += data));
      child.stderr!.on('data', (data) => (errors += data));
      for (const name of ['exit', 'close']) child.on(name, (...rest) => events.push([name, ...rest]));
      child.on('error', ({ code, syscall, path }: any) => events.push(['error', code, syscall, path]));
      start?.(child);
      await new Promise((resolve) => child.on('close', resolve).on('error', resolve));
      return { events, output, errors };
    };
    const missing = await run('no-such-program', []);
    return [
      await run('sh', ['-c', 'echo "$WORD"; echo problem >&2; exit 3']),
      await run('cat', [], ({ stdin }) => stdin!.end('through a pipe')),
      await run('sleep', ['60'], (child) => void child.once('spawn', () => setTimeout(() => child.kill(), 100))),
      missing.events.filter(([name]: any) => name === 'error'),
    ];
  },

  async 'programs with a callback'() {
    const { stdout } = await promisify(exec)('echo "two words" | tr a-z A-Z');
    const error: any = await promisify(execFile)('sh', ['-c', 'echo out; exit 4']).catch((error) => error);
    return { stdout, code: error.code, of: error.stdout, message: error.message };
  },

  async 'requests with http'(_folder, port) {
    const agent = new http.Agent({ keepAlive: true });
    const ask = (options: http.RequestOptions, body?: string) =>
      new Promise((resolve, reject) => {
        const request = http.request({ port, host: '127.0.0.1', agent, ...options }, (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (piece) => (text += piece));
          response.on('end', () => resolve({ status: response.statusCode, words: response.statusMessage, type: response.headers['content-type'], text }));
        });
        request.on('error', reject);
        request.end(body);
      });
    const results = [await ask({ path: '/echo', method: 'POST', headers: { 'X-Word': 'hello' } }, 'Grüße'), await ask({ path: '/pieces' }), await ask({ path: '/nothing' })];
    agent.destroy();
    return results;
  },

  async 'the end of a request, when somebody reads the answer late'(_folder, port) {
    const events: string[] = [];
    const request = http.get({ port, host: '127.0.0.1', path: '/nothing', agent: false });
    const closed = once(request, 'close').then(() => events.push('the request is closed'));
    const [response] = (await once(request, 'response')) as [http.IncomingMessage];
    await new Promise((resolve) => setTimeout(resolve, 200));
    events.push(`somebody reads ${(request as { res?: unknown }).res === response}`);
    response.on('end', () => events.push('the end of the answer'));
    response.resume();
    await Promise.all([closed, once(response, 'end')]);
    return events;
  },

  async 'the name of a host that is an address'(_folder, port) {
    const nameOf = (host: string) => {
      const request = http.request({ host, port });
      request.on('error', () => {});
      const name = String(request.getHeader('host')).replace(String(port), 'PORT');
      request.destroy();
      return name;
    };
    return ['127.0.0.1', '::1', 'localhost'].map(nameOf);
  },

  /** As the package `ws` does it: what came too early goes back, and nobody calls `resume`. */
  async 'a connection that is no longer http'(_folder, port) {
    const request = http.get({ port, host: '127.0.0.1', headers: { Connection: 'Upgrade', Upgrade: 'words' } });
    const [response, socket, head] = (await once(request, 'upgrade')) as [http.IncomingMessage, net.Socket, Buffer];
    if (head.length) socket.unshift(head);
    let text = '';
    socket.on('data', (data) => {
      text += data;
      if (text.endsWith('two ')) socket.write('three');
    });
    await once(socket, 'end', { signal: AbortSignal.timeout(2000) });
    return { status: response.statusCode, protocol: response.headers.upgrade, text };
  },

  async 'connections'(_folder, port) {
    const socket = net.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.end('GET /pieces HTTP/1.0\r\n\r\n');
    let text = '';
    for await (const piece of socket) text += piece;
    return { first: text.split('\r\n')[0], last: text.slice(-6), destroyed: socket.destroyed };
  },

  async 'a server for itself'() {
    const server = net.createServer((socket) => socket.on('data', (data) => socket.end(String(data).toUpperCase())));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    socket.write('hello');
    const [data] = await once(socket, 'data');
    server.close();
    await once(server, 'close');
    return String(data);
  },

  async 'streams and events'() {
    const double = new Transform({ objectMode: true, transform: (value, _encoding, done) => done(null, value * 2) });
    const doubled: number[] = [];
    for await (const value of Readable.from([1, 2, 3]).pipe(double)) doubled.push(value);
    const [from, to] = [new PassThrough(), new PassThrough()];
    const ended = new Promise((resolve) => pipeline(from, to, (error) => resolve(error?.message)));
    from.destroy(new Error('Broken'));
    const emitter = new EventEmitter();
    emitter.once('word', (word) => doubled.push(word.length));
    return [doubled, await ended, emitter.emit('word', 'four'), emitter.emit('word', 'nobody'), emitter.listenerCount('word')];
  },

  async 'small things'() {
    const data = Buffer.from('Grüße');
    return [
      [data.toString('base64'), data.toString('hex'), Buffer.from('4772', 'hex').toString(), Buffer.byteLength('ü'), Buffer.concat([data, data]).length, data.readUInt16BE(0)],
      [path.relative('/a/b/c', '/a/d'), path.resolve('/a', '../b'), path.extname('x.test.ts'), path.join('a', '..', 'b'), path.parse('/a/b.txt')],
      [fileURLToPath('file:///a%20b/c'), String(pathToFileURL('/a b/#c'))],
      [createHash('md5').update('a').digest('hex'), createHash('sha1').update('a').digest('base64'), randomUUID().length],
      inspect({ a: [1, 'two', null], b: { c: true } }),
      [os.EOL, os.homedir(), path.isAbsolute(os.tmpdir()), process.env.HOME],
    ];
  },
};
