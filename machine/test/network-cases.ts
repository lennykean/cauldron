// How containers reach each other and the outside, and how a browser reaches them. More cases for
// cases.ts, so they run in Node, where connections go the direct way, and in Chrome, where Scry is
// the only way out.
import type { Case } from './cases.ts';
import type { ConnectionInfo } from '../src/machine.ts';
import type { FromMachine, PreviewRequest, ToMachine } from '../src/preview-messages.ts';
import type { SocketServer } from '../src/types.ts';
import { anyPort, type Container, encode, expect, expectEqual, inNetwork, until } from './sandbox.ts';

const SIGKILL = 9;

const isPage = 'document' in globalThis;

/** What a container gets that is started without any options. */
export const ONLINE = {
  networks: [{ network: 'bridge', address: '172.17.0.2', prefixLength: 16, gateway: '172.17.0.1', mac: '02:42:ac:11:00:02', names: [] }],
};

/** Plays the service worker of a preview. */
export function connectPreview() {
  const { port1, port2 } = new MessageChannel();
  const messages: FromMachine[] = [];
  port1.onmessage = ({ data }) => messages.push(data);
  return {
    channel: port2,
    send: (message: ToMachine) => port1.postMessage(message),
    next: async () => {
      await until(() => messages.length, 'The machine does not answer the preview');
      return messages.shift()!;
    },
    close: () => port1.close(),
  };
}

export const request = (target: string): PreviewRequest => ({
  type: 'request',
  id: 1,
  port: 8080,
  method: 'GET',
  target,
  headers: [],
  body: null,
  client: 'page',
  mode: 'cors',
  destination: '',
  referrer: 'http://8080.cauldron.localhost:2739/',
  sender: null,
  isWanted: false,
  languages: ['en'],
  cookies: [],
});

/** Waits until a program in the container waits on this TCP port. */
export async function opens({ machine, spec }: Container, port: number, seconds?: number): Promise<void> {
  const isOpen = async () => (await machine.listening(spec.id)).some((open) => open.protocol === 'tcp' && open.port === port);
  await until(isOpen, `Nobody opens port ${port}`, seconds);
}

async function readAll(readable: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  const reader = readable.getReader();
  let text = '';
  for (let part; (part = await reader.read()).value; ) text += decoder.decode(part.value, { stream: true });
  return text;
}

export const networkCases: Record<string, Case> = {
  'containers talk to each other in their network': {
    image: 'alpine',
    async run(sandbox) {
      const [db, web, stranger] = await Promise.all([
        sandbox.container('alpine', { networks: [inNetwork(1, 2, 'db', 'database')] }),
        sandbox.container('alpine', { networks: [inNetwork(1, 3, 'web')] }),
        sandbox.container('alpine', { networks: [inNetwork(2, 2, 'stranger')] }),
      ]);
      const server = await db.start(['nc', '-l', '-p', '5432'], { input: true });
      await opens(db, 5432);
      // Neither the name nor the address leads there from another network.
      await stranger.start(['cat'], { input: true });
      const { code, stderr } = await (await stranger.exec(['nc', 'database', '5432'])).result();
      expectEqual([code, stderr], [1, "nc: bad address 'database'\n"]);
      expectEqual((await (await stranger.exec(['nc', '172.18.0.2', '5432'])).result()).code, 1, 'Whether there is a way');

      const { next } = await sandbox.machine.live();
      const client = await web.start(['nc', 'database', '5432'], { input: true });
      await client.type('a question\n');
      await server.shows('a question\n');
      await server.type('an answer\n');
      await client.shows('an answer\n');
      const find = async () => (await sandbox.machine.live(next)).connections.find(({ server }) => server.port === 5432)!;
      const summary = ({ client, server, sent, received, closed, error }: ConnectionInfo) =>
        [client.container === web.spec.id, client.address, client.pid, server.container === db.spec.id, server.address, server.pid,
          sent, received, closed !== null, error];
      expectEqual(summary(await find()), [true, '172.18.0.3', 1, true, '172.18.0.2', 1, 11, 10, false, null]);
      const { networks: [{ network, sent, received }] } = await sandbox.machine.usage(web.spec.id);
      expect(network === 'network1' && sent.bytes >= 11 && received.bytes >= 10, 'The traffic is not counted');

      await client.handle.signal(SIGKILL);
      await client.result();
      await server.handle.endInput();
      expectEqual((await server.result()).code, 0, 'The exit code of the server');
      expectEqual(summary(await find()), [true, '172.18.0.3', 1, true, '172.18.0.2', 1, 11, 10, true, null]);
    },
  },

  'a container joins another network while it runs': {
    image: 'alpine',
    async run(sandbox) {
      const server = await sandbox.container('alpine', { networks: [inNetwork(1, 2, 'server')] });
      const guest = await sandbox.container('alpine', { networks: [inNetwork(2, 2)] });
      await server.start(['cat'], { input: true });
      await guest.start(['cat'], { input: true });
      const reach = async (...args: string[]) => {
        const listener = await server.exec(['nc', '-l', '-p', '80'], { input: true });
        await opens(server, 80);
        const client = await guest.exec(['nc', ...args], { input: true });
        await client.type('hello');
        await client.handle.endInput();
        await listener.shows('hello');
        await listener.handle.endInput();
        expectEqual((await client.result()).code, 0);
      };
      await sandbox.machine.joinNetwork(server.spec.id, inNetwork(2, 9, 'server'));
      await reach('server', '80');
      const links = async () => (await (await server.exec(['ip', '-o', 'addr'])).result()).stdout.match(/eth\d +inet \S+/g);
      expectEqual(await links(), ['eth0    inet 172.18.0.2/16', 'eth1    inet 172.19.0.9/16']);
      await sandbox.machine.leaveNetwork(server.spec.id, 'network2');
      expectEqual(await links(), ['eth0    inet 172.18.0.2/16']);
      await sandbox.machine.joinNetwork(guest.spec.id, inNetwork(1, 7));
      await reach('server', '80');
    },
  },

  'containers share one network': {
    image: 'alpine',
    async run(sandbox) {
      const { machine } = sandbox;
      const db = await sandbox.container('alpine', { networks: [inNetwork(3, 2, 'db')] });
      const app = await sandbox.container('alpine', { networkOf: db.spec.id });
      const web = await sandbox.container('alpine', { networks: [inNetwork(3, 3, 'web')] });
      const output = async (container: Container, ...args: string[]) => (await (await container.exec(args)).result()).stdout;
      const links = async (container: Container) => (await output(container, 'ip', '-o', 'addr')).match(/eth\d +inet \S+/g);
      const talk = async (from: Container, name: string, to: Container, port: string) => {
        const server = await to.exec(['nc', '-l', '-p', port], { input: true });
        await opens(to, Number(port));
        const client = await from.exec(['nc', name, port], { input: true });
        await client.type('hello');
        await client.handle.endInput();
        await server.shows('hello');
        await server.handle.endInput();
        expectEqual((await client.result()).code, 0, `The way to ${name}:${port}`);
      };

      const message = await app.start(['true']).then(() => 'started', (error) => error.message);
      expectEqual(message, `cannot join network of a non running container: ${db.spec.id}`);
      const main = await db.start(['cat'], { input: true });
      await app.start(['cat'], { input: true });
      await web.start(['cat'], { input: true });
      expectEqual(await output(app, 'readlink', '/proc/self/ns/net'), await output(db, 'readlink', '/proc/self/ns/net'));
      expectEqual(await links(app), ['eth0    inet 172.20.0.2/16']);

      // They have one localhost, and others reach both at the same address.
      const { next } = await machine.live();
      await talk(app, '127.0.0.1', db, '5432');
      const { connections } = await machine.live(next);
      const [connection] = connections.filter(({ server }) => server.port === 5432);
      expectEqual([connection?.client.container, connection?.server.container], [app.spec.id, db.spec.id]);
      await talk(web, 'db', app, '3000');
      await talk(app, 'web', web, '80');

      // Only one of them can have a port, and everybody knows which one.
      const server = await db.exec(['nc', '-l', '-p', '5432', '-s', '127.0.0.1'], { input: true });
      await opens(db, 5432);
      expectEqual(await machine.listening(app.spec.id), []);
      const { code, stderr } = await (await app.exec(['nc', '-l', '-p', '5432'])).result();
      expectEqual([code, stderr], [1, 'nc: bind: Address in use\n']);
      const { readable, writable } = await machine.connect(app.spec.id, 5432, { loopback: true });
      await server.handle.endInput();
      expectEqual(await readAll(readable), '');
      await writable.close();
      await server.result();

      // What Cauldron itself listens on is for one of them only, also at the shared address.
      const own = await machine.listen(db.spec.id, { port: 0 });
      for (const address of ['127.0.0.1', '172.20.0.2']) {
        const { code } = await (await app.exec(['nc', address, String(own.port)])).result();
        expectEqual(code, 1, `Whether another container gets to ${address}`);
      }
      const guest = await db.exec(['nc', '127.0.0.1', String(own.port)], { input: true });
      const visitor = (await own.next())!;
      await guest.type('hello');
      await guest.handle.endInput();
      expectEqual(await readAll(visitor.readable), 'hello');
      await visitor.writable.close();
      expectEqual((await guest.result()).code, 0, 'The way of the own container');
      own.close();

      const refused = await machine.joinNetwork(app.spec.id, inNetwork(4, 2)).then(() => null, (error) => error.message);
      expectEqual(refused, `${app.spec.id} has the network of another container`);
      await machine.joinNetwork(db.spec.id, inNetwork(4, 2));
      expectEqual(await links(app), ['eth0    inet 172.20.0.2/16', 'eth1    inet 172.21.0.2/16']);

      // Without the other one, only localhost is left. When it starts again, everything is back.
      await main.handle.endInput();
      await main.result();
      await until(async () => (await links(app)) === null, 'The app still has a network');
      await talk(app, '127.0.0.1', app, '3000');
      const again = await db.start(['cat'], { input: true });
      expectEqual(await links(app), ['eth0    inet 172.20.0.2/16']);
      await talk(web, 'db', app, '3000');

      // It can go, and its number can get another container.
      await again.handle.endInput();
      await again.result();
      await db.remove();
      const other = await sandbox.container('alpine', { networks: [inNetwork(3, 2, 'db')] });
      await other.start(['cat'], { input: true });
      expectEqual(await links(app), null);
      await talk(app, 'localhost', app, '3000');
      await talk(web, 'db', other, '3000');
    },
  },

  'JavaScript talks to a server in a container': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', { networks: [inNetwork(1, 2)] });
      const server = await container.start(['nc', '-l', '-p', '8080', '-s', '127.0.0.1'], { input: true });
      await opens(container, 8080);
      const { machine } = sandbox;
      const code = await machine.connect(container.spec.id, 8080).then(() => 'connected', (error) => error.code);
      expectEqual(code, 'ECONNREFUSED', 'The way to a server that only listens on 127.0.0.1');
      const { readable, writable } = await machine.connect(container.spec.id, 8080, { loopback: true });
      const answer = readAll(readable);
      const writer = writable.getWriter();
      await writer.write(encode('GET / HTTP/1.0\r\n'));
      await server.shows('GET / HTTP/1.0\r\n');
      await server.type('HTTP/1.0 200 OK\r\n');
      await server.handle.endInput();
      await writer.close();
      expectEqual(await answer, 'HTTP/1.0 200 OK\r\n');
      expectEqual((await server.result()).code, 0);
      expectEqual(await machine.listening(container.spec.id), []);
    },
  },

  'a program talks to a socket of JavaScript': {
    async run(sandbox) {
      const container = await sandbox.container();
      const { machine } = sandbox;
      const program = { content: await sandbox.read('programs/sockets.wasm'), mode: 0o755 };
      await machine.addFiles(container.spec.id, [['/bin/sockets', program]]);
      const file = await machine.openSocket(container.spec.id, '/run/http.sock', async ({ readable, writable, program }) => {
        const reader = readable.getReader();
        const [request] = new TextDecoder().decode((await reader.read()).value).split('\r\n');
        const writer = writable.getWriter();
        await writer.write(encode(`${request}, from ${program.uid}:${program.gid}\n`));
        await writer.close();
      });
      expectEqual(await container.run(['sockets', 'ask', '/run/http.sock']),
        { code: 0, stdout: 'GET /_ping HTTP/1.1, from 0:0\n', stderr: '' });
      file.close();
      expectEqual((await container.run(['sockets', 'ask', '/run/http.sock'])).code, 1);
    },
  },

  'a socket takes the place of an empty file, as a mount of Docker does': {
    async run(sandbox) {
      const container = await sandbox.container();
      const { machine } = sandbox;
      const { id } = container.spec;
      const program = { content: await sandbox.read('programs/sockets.wasm'), mode: 0o755 };
      await machine.addFiles(id, [['/bin/sockets', program], ['/run/empty.sock', { content: encode(''), mode: 0o644 }], ['/run/full.sock', { content: encode('mine'), mode: 0o644 }]]);
      const problem = (path: string) => machine.openSocket(id, path, ({ writable }) => void writable.close()).then(() => null, ({ code }) => code);
      expectEqual(await problem('/run/empty.sock'), null);
      expectEqual((await container.run(['sockets', 'ask', '/run/empty.sock'])).code, 0);
      expectEqual(await problem('/run/full.sock'), 'EADDRINUSE');
    },
  },

  'nobody in the container can remove a socket of the engine, as with a mount of Docker': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine');
      const { machine } = sandbox;
      const { id } = container.spec;
      const program = { content: await sandbox.read('programs/sockets.wasm'), mode: 0o755 };
      await machine.addFiles(id, [['/bin/sockets', program]]);
      // The engine opens its sockets when everything else is mounted, right before the first program.
      const main = await container.start(['cat'], { input: true });
      const run = async (...command: string[]) => (await container.exec(command)).result();
      const path = '/run/engine.sock';
      const open = () => machine.openSocket(id, path, ({ writable }) => void writable.close());
      const ask = async () => (await run('sockets', 'ask', path)).code;
      const file = await open();
      for (const command of [['rm', '-f', path], ['mv', path, '/run/old.sock']]) {
        const { code, stderr } = await run(...command);
        expectEqual([code !== 0, /busy/i.test(stderr)], [true, true], command.join(' '));
      }
      expectEqual(await ask(), 0);
      // The engine can take it away, or open it again.
      file.close();
      expectEqual(await ask(), 1);
      expectEqual((await run('ls', '/run')).stdout.includes('engine.sock'), false);
      await open();
      await open();
      expectEqual(await ask(), 0);
      await main.handle.endInput();
      await main.result();
    },
  },

  'programs come to a server outside, until their container is gone': {
    async run(sandbox) {
      const container = await sandbox.container();
      const { machine } = sandbox;
      const program = { content: await sandbox.read('programs/sockets.wasm'), mode: 0o755 };
      await machine.addFiles(container.spec.id, [['/bin/sockets', program]]);
      const options = { mode: 0o600, uid: 0, gid: 0 };
      // The main program stays, so that the others do not end with it.
      const main = await container.start(['cat'], { input: true });
      const ask = async (path: string) => (await container.exec(['sockets', 'ask', path])).result();
      const server = await machine.listen(container.spec.id, { path: '/run/a.sock', ...options });
      const other = await machine.listen(container.spec.id, { path: '/run/b.sock', ...options });
      // The second one comes before anybody waits for it.
      const answers = [ask('/run/a.sock'), ask('/run/a.sock')];
      for (const answer of ['one\n', 'two\n']) {
        const { readable, writable } = (await server.next())!;
        const reader = readable.getReader();
        await reader.read();
        const writer = writable.getWriter();
        await writer.write(encode(answer));
        await writer.close();
      }
      expectEqual((await Promise.all(answers)).map(({ stdout }) => stdout).toSorted(), ['one\n', 'two\n']);

      // Nobody takes this one, and it ends with the server.
      const left = ask('/run/a.sock');
      await new Promise((resolve) => setTimeout(resolve, 200));
      server.close();
      expectEqual((await left).stdout.includes('Connection reset by peer'), true);
      expectEqual([await server.next(), await server.next()], [null, null]);
      expectEqual((await ask('/run/a.sock')).code, 1);

      const last = other.next();
      await main.handle.endInput();
      await main.result();
      await machine.remove(container.spec.id);
      expectEqual(await last, null);
    },
  },

  'programs come to a port of a server outside': {
    image: 'alpine',
    async run(sandbox) {
      // Somebody works in it, so whatever its programs listen on is open for everybody. This is not.
      const container = await sandbox.container('alpine', { ...ONLINE, openPorts: true });
      const { machine, news } = sandbox;
      const { id } = container.spec;
      const main = await container.start(['cat'], { input: true });
      const ask = async (port: number, text: string) => (await container.exec(['sh', '-c', `echo ${text} | nc 127.0.0.1 ${port}`])).result();
      /** Answers one program with what it has said. */
      const answer = async (server: SocketServer) => {
        const { readable, writable } = (await server.next())!;
        await readable.pipeTo(writable);
      };

      const [one, two] = [await machine.listen(id, { port: 0 }), await machine.listen(id, { port: 0 })];
      expectEqual([one.port! > 0, two.port! > 0, one.port !== two.port], [true, true, true]);
      for (const [server, text] of [[one, 'first'], [two, 'second'], [one, 'third']] as const) {
        const [{ stdout }] = await Promise.all([ask(server.port!, text), answer(server)]);
        expectEqual(stdout, `${text}\n`);
      }
      // Everybody who can reach the container's own servers can reach this one.
      const { readable, writable } = await machine.connect(id, one.port!, { loopback: true });
      const [heard] = await Promise.all([readAll(readable), answer(one), new Blob(['from here']).stream().pipeTo(writable)]);
      expectEqual(heard, 'from here');

      const problem = (port: number) => machine.listen(id, { port }).then(() => '', ({ code }) => code);
      expectEqual(await problem(one.port!), 'EADDRINUSE');
      const own = await container.exec(['nc', '-l', '-p', '4000', '-s', '127.0.0.1'], { input: true });
      while (!(await machine.listening(id)).length) await new Promise((resolve) => setTimeout(resolve, 20));
      expectEqual(await problem(4000), 'EADDRINUSE');
      const taken = await (await container.exec(['nc', '-l', '-p', String(one.port), '-s', '127.0.0.1'])).result();
      expectEqual([taken.code, taken.stderr.includes('Address in use') || taken.stderr.includes('Address already in use')], [1, true]);
      expectEqual((await machine.listening(id)).map(({ port }) => port), [4000]);
      await until(() => news.open.length, 'The port does not open');
      expectEqual(news.open.map(({ port }) => port), [4000]);

      // The port is free again.
      const port = one.port!;
      one.close();
      expectEqual((await ask(port, 'late')).code, 1);
      const again = await machine.listen(id, { port });
      expectEqual(again.port, port);
      const last = again.next();
      await own.handle.endInput();
      await main.handle.endInput();
      await main.result();
      await machine.remove(id);
      expectEqual([await last, await two.next()], [null, null]);
    },
  },

  'a published port answers in a preview': {
    image: 'alpine',
    async run(sandbox) {
      const port = anyPort();
      const container = await sandbox.container('alpine', { ...ONLINE, ports: [{ protocol: 'tcp', containerPort: 80, hostAddress: '0.0.0.0', hostPort: port }] });
      const preview = connectPreview();
      try {
        await sandbox.machine.servePreview(preview.channel, { port, home: 'http://cauldron.localhost:2739' });
        expectEqual(await preview.next(), { type: 'ports', ports: [] });
        const server = await container.start(['nc', '-l', '-p', '80'], { input: true });
        expectEqual(await preview.next(), { type: 'ports', ports: [port] });
        expectEqual(sandbox.news.open.map(({ hostPort }) => hostPort), [port]);

        preview.send({ type: 'wait', id: 7, port });
        expectEqual(await preview.next(), { type: 'ready', id: 7, isReady: true });
        // That was a connection of its own, and nc only takes one.
        await server.handle.signal(9);
        await server.result();
        const second = await container.start(['nc', '-l', '-p', '80'], { input: true });
        await until(async () => (await sandbox.machine.listening(container.spec.id)).length, 'nc does not listen');
        preview.send({ ...request('/hello?you'), port });
        await second.shows(`GET /hello?you HTTP/1.1\r\nHost: localhost:${port}\r\n`);
        await second.type('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello');
        let answer: FromMachine;
        do answer = await preview.next();
        while (answer.type === 'ports');
        expect(answer.type === 'answer' && answer.status === 200, JSON.stringify(answer));
        const data = await preview.next();
        expectEqual(data.type === 'data' && new TextDecoder().decode(data.data), 'hello');
        expectEqual((await preview.next()).type, 'end');
        await second.handle.signal(9);
        await second.result();
        await until(() => sandbox.news.open.length === 0, 'The port is still published');
      } finally {
        preview.close();
      }
    },
  },

  'where somebody works, all ports are open, and localhost has what other containers publish': {
    image: 'alpine',
    async run(sandbox) {
      const published = anyPort();
      const shop = await sandbox.container('alpine', {
        networks: [inNetwork(1, 2)],
        ports: [{ protocol: 'tcp', containerPort: 80, hostAddress: '', hostPort: published }],
      });
      const work = await sandbox.container('alpine', { networks: [inNetwork(2, 2)], openPorts: true });
      const other = await sandbox.container('alpine', { networks: [inNetwork(2, 3)] });
      const terminal = await sandbox.container('alpine', { networks: [inNetwork(2, 4)], seesPorts: true });
      const names = new Map([[shop, 'shop'], [work, 'work'], [other, 'other'], [terminal, 'terminal']].map(([container, name]) => [(container as Container).spec.id, name]));
      const seen = () => sandbox.news.open.map(({ container, port, openedBy }) => `${names.get(container)} ${port}: ${openedBy}`).sort();
      await shop.start(['sh', '-c', 'echo hello | nc -l -p 80']);
      await opens(shop, 80);
      for (const container of [work, other, terminal]) await container.start(['sleep', '1000']);

      /** What a visitor of localhost gets. Without an answer, that is only how `nc` has ended. */
      const ask = async (container: Container, port: number, host = '127.0.0.1') => {
        const { code, stdout } = await (await container.exec(['sh', '-c', `echo hi | nc ${host} ${port}`])).result();
        return stdout || code;
      };
      expectEqual(await ask(work, anyPort()), 1, 'Nobody has this port');
      expectEqual(await ask(other, published), 1, 'In a usual container');
      expectEqual(await ask(work, published), 'hello\n', 'Where somebody works');
      await until(() => seen().length === 0, 'The port of a container that has ended is still open');

      // Cauldron's own terminal has the same localhost, but what somebody starts there stays there.
      const again = await sandbox.container('alpine', {
        networks: [inNetwork(1, 3)],
        ports: [{ protocol: 'tcp', containerPort: 80, hostAddress: '', hostPort: published }],
      });
      await again.start(['sh', '-c', 'echo again | nc -l -p 80']);
      await opens(again, 80);
      const served = await terminal.exec(['sh', '-c', 'echo secret | nc -l -p 8000']);
      // `localhost` is ::1 for many programs, and some try nothing else. But what is in the container comes first.
      const first = await terminal.exec(['nc', '-l', '-p', String(published), '-s', '127.0.0.1']);
      await until(async () => (await terminal.exec(['sh', '-c', 'netstat -lnt | grep -q 127.0.0.1:'])).result().then(({ code }) => code === 0), 'Nobody listens in the terminal');
      expectEqual(await ask(terminal, published, '::1'), 1, 'The own program is only on 127.0.0.1');
      expectEqual(await ask(terminal, published), 0, 'The own program there');
      expectEqual((await first.result()).stdout, 'hi\n');
      expectEqual(await ask(other, published, '::1'), 1, 'In a usual container, with ::1');
      expectEqual(await ask(terminal, published, '::1'), 'again\n', 'In the terminal of Cauldron');
      expectEqual(sandbox.news.open.filter(({ container }) => container === terminal.spec.id), [], 'A port of the terminal has opened');
      expectEqual(await ask(terminal, 8000), 'secret\n', 'The own program');
      await served.result();
      await until(() => seen().length === 0, 'The port of the second one is still open');

      // Tools wait like this for a login that comes back from the browser.
      const wait = ['nc', '-l', '-p', '1455', '-s', '127.0.0.1'];
      const tool = await work.exec(wait);
      await until(() => seen().length, 'The port does not open');
      expectEqual(seen(), ['work 1455: program']);
      expectEqual(await ask(work, 1455), 0, 'The own program');
      expectEqual((await tool.result()).stdout, 'hi\n');
      await until(() => seen().length === 0, 'The port is still open');

      // The same in a usual container, if somebody asks for it.
      expectEqual(await sandbox.machine.openPort(other.spec.id, 1455), 1455);
      await other.exec(wait);
      await until(() => seen().length, 'The port does not open');
      expectEqual(seen(), ['other 1455: request']);
      expectEqual(await ask(work, 1455), 0, 'The way from where somebody works');
      await until(() => seen().length === 0, 'The port is still open');
      const code = await sandbox.machine.openPort('nobody', 1455).then(() => 'opened', (error) => error.kind);
      expectEqual(code, 'notFound');
    },
  },

  'an app that may not reach something fails at once, and the user learns why': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', ONLINE);
      const start = performance.now();
      const { code, stderr } = await container.run(['wget', '-qO-', 'http://10.9.8.7:8443/']);
      const ms = performance.now() - start;
      expect(code === 1 && /unreachable|No route to host/.test(stderr), stderr);
      expect(ms < 3000, `It took ${ms} ms`);
      const refusal = await until(() => sandbox.news.refusals[0], 'Nobody learns about it');
      expectEqual(refusal.message, 'This app tried to reach 10.9.8.7 on port 8443, which is a private address.');
      expectEqual(refusal.container, container.spec.id);
      expectEqual(refusal.reason, isPage ? 'bridgeOff' : 'blocked');
    },
  },

  'tools find Scry where it is the only way out': {
    image: 'alpine',
    async run(sandbox) {
      const container = await sandbox.container('alpine', ONLINE);
      const { stdout } = await container.run(['env']);
      expectEqual(/^npm_config_registry=(.*)$/m.exec(stdout)?.[1], isPage ? 'http://scry/https/registry.npmjs.org/' : undefined);
      // Scry refuses this address itself, so the test needs no network.
      const { stderr } = await container.run(['wget', '-qO-', 'http://scry/https/127.0.0.1/']);
      expect(isPage ? stderr.includes('403') : stderr.includes('bad address'), stderr);
    },
  },
};
