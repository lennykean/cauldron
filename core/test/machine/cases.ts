// What containers have to do with the real machine and real images. The same cases run in Node and in
// Chrome, one after the other, with one engine.

import {
  type ApiError,
  CauldronClient,
  type Connection,
  type CreateContainerOptions,
  type DockerClient,
  MessageConnection,
  messagePortChannel,
  type OpenPort,
} from '../../../extension/api-client/src/index.ts';
import { jsonLines } from '../../../extension/api-client/src/streams.ts';
import type { Refusal } from '../../../machine/src/machine.ts';
import type { Cauldron } from '../../web/cauldron.ts';

const Image = 'alpine';

/** `seq` prints 23 MB for them. The log of a container keeps at most 16. */
const LINES = 3_000_000;
const COUNT = ['seq', String(LINES)];

/** What the page around the engine has, and what the engine has told it. */
export interface Page {
  cauldron: Cauldron;
  /** What `docker` sends its requests over. */
  connection: Connection;
  /** The ports that containers publish now. */
  published: number[];
  refusals: Refusal[];
}

export interface Case {
  name: string;
  /**
   * `restart` stops everything at once, and returns a client of the next one. With `sync`, everything
   * is saved first, as when somebody leaves the page.
   */
  run(docker: DockerClient, restart: (options?: { sync: boolean }) => Promise<DockerClient>, page: Page): Promise<void>;
}

export const cases: Case[] = [
  {
    name: 'pulls an image',
    async run(docker) {
      for await (const _ of await docker.images.pull(Image));
      const { Os, RootFS } = await docker.images.inspect(Image);
      equal([Os, RootFS?.Layers?.length], ['linux', 1]);
    },
  },
  {
    name: 'runs a program',
    async run(docker) {
      equal(await run(docker, ['echo', 'hi']), { code: 0, stdout: 'hi\n', stderr: '' });
    },
  },
  {
    name: 'returns the exit code and both kinds of output',
    async run(docker) {
      const script = 'echo out; echo err >&2; exit 7';
      equal(await run(docker, ['sh', '-c', script]), { code: 7, stdout: 'out\n', stderr: 'err\n' });
    },
  },
  {
    name: 'says which program is missing',
    async run(docker) {
      const { Id } = await docker.containers.create({ Image, Cmd: ['nothing'] });
      const problem = await docker.containers.start(Id).then(() => 'none', (error: Error) => error.message);
      equal(/executable file not found in \$PATH/.test(problem), true);
      await docker.containers.remove(Id);
    },
  },
  {
    name: 'passes input to a program',
    async run(docker) {
      const { Id } = await docker.containers.create({ Image, Cmd: ['cat'], OpenStdin: true, StdinOnce: true, AttachStdin: true });
      const session = await docker.containers.attach(Id);
      await docker.containers.start(Id);
      await write(session.input, 'one\ntwo\n');
      equal(text(await collect(session.output)), 'one\ntwo\n');
      equal((await docker.containers.wait(Id)).StatusCode, 0);
      await docker.containers.remove(Id);
    },
  },
  {
    name: 'gives a shell a terminal',
    async run(docker) {
      const { Id } = await docker.containers.create({ Image, Cmd: ['sh'], Tty: true, OpenStdin: true, StdinOnce: true, AttachStdin: true });
      const session = await docker.containers.attach(Id);
      await docker.containers.start(Id);
      await docker.containers.resize(Id, { width: 100, height: 30 });
      // As with Docker, the end of the input would end the connection, but not the shell.
      await session.input.getWriter().write(new TextEncoder().encode('echo $((6*7))\nexit 3\n'));
      const output = text(await collect(session.output));
      equal(output.includes('\r\n42\r\n'), true, output);
      equal((await docker.containers.wait(Id)).StatusCode, 3);
      await docker.containers.remove(Id);
    },
  },
  {
    // As in Docker, a program waits until its client has read what it prints. The log keeps less than this.
    name: 'loses nothing of much output when the client is slow',
    async run(docker) {
      for (const Tty of [true, false]) {
        // With `--rm`, the client still reads when the container is gone.
        const { Id } = await docker.containers.create({ Image, Cmd: COUNT, Tty, HostConfig: { AutoRemove: true } });
        const { output } = await docker.containers.attach(Id, { stdin: false });
        await docker.containers.start(Id);
        await checkLines(output, Tty);
      }
    },
  },
  {
    name: 'loses nothing of much output of a second program either',
    async run(docker, _restart, { cauldron }) {
      const { port } = await cauldron.connect();
      const { terminals } = new CauldronClient(new MessageConnection(messagePortChannel(port)));
      const { Id } = await docker.containers.create({ Image, Cmd: ['sleep', '100'] });
      await docker.containers.start(Id);
      for (const Tty of [true, false]) {
        const { Id: exec } = await docker.exec.create(Id, { Cmd: COUNT, Tty, AttachStdout: true });
        await checkLines((await docker.exec.start(exec)).output, Tty);
      }
      const id = await terminals.create({ container: Id, exec: { Cmd: COUNT } });
      // Others can use a terminal too, so nobody waits longer than a second for a client.
      await checkLines((await terminals.attach(id)).output.pipeThrough(asPieces()), true, 500);
      await docker.containers.remove(Id, { force: true });
    },
  },
  {
    name: 'runs a second program in a container, and stops both',
    async run(docker) {
      const { Id } = await docker.containers.create({ Image, Cmd: ['sleep', '1000'], Env: ['COLOR=red'] });
      await docker.containers.start(Id);
      const { Id: exec } = await docker.exec.create(Id, { Cmd: ['sh', '-c', 'echo $COLOR'], AttachStdout: true });
      const { output } = await docker.exec.start(exec);
      equal(text(await collect(output)), 'red\n');
      await docker.containers.stop(Id, { timeout: 0 });
      equal((await docker.containers.inspect(Id)).State.ExitCode, 137);
      await docker.containers.remove(Id);
    },
  },
  {
    // A project with an open terminal has to go away as well when somebody removes it.
    name: 'removes a container in which a second program still writes to its files',
    async run(docker) {
      for (let round = 0; round < 10; round++) {
        const { Id } = await docker.containers.create({ Image, Cmd: ['sleep', '1000'], HostConfig: { Binds: ['removed:/data'] } });
        await docker.containers.start(Id);
        const script = 'cd /data; exec 3>>open; (while :; do echo more >&3; echo more >>/tmp/more; done) & exec 4</etc/passwd; echo ready; read line';
        const { Id: exec } = await docker.exec.create(Id, { Cmd: ['sh', '-c', script], Tty: true, AttachStdin: true, AttachStdout: true });
        const { output } = await docker.exec.start(exec, { tty: true });
        const reader = output.getReader();
        await reader.read();
        await docker.containers.remove(Id, { force: true });
        await docker.volumes.remove('removed');
        await reader.cancel();
      }
    },
  },
  {
    name: 'connects containers by name',
    async run(docker) {
      const { Id: network } = await docker.networks.create({ Name: 'cases' });
      const HostConfig = { NetworkMode: 'cases' };
      const { Id: server } = await docker.containers.create({ name: 'server', Image, Cmd: ['nc', '-l', '-p', '80'], HostConfig });
      await docker.containers.start(server);
      // The server may need a moment until it listens.
      const Cmd = ['sh', '-c', 'until nc server 80; do sleep 0.1; done'];
      const { Id: client } = await docker.containers.create({
        Image, Cmd, HostConfig, OpenStdin: true, StdinOnce: true, AttachStdin: true,
      });
      const session = await docker.containers.attach(client);
      await docker.containers.start(client);
      await write(session.input, 'through the network\n');
      await docker.containers.wait(server);
      equal(text(await collect(await docker.containers.logs(server))), 'through the network\n');
      for (const id of [server, client]) await docker.containers.remove(id, { force: true });
      await docker.networks.remove(network);
    },
  },
  {
    // What a debugger does: the port is only open for programs in the same container.
    name: 'connects to a port in a container, and sends signals to programs of exec',
    async run(docker, _restart, { cauldron }) {
      const { port, disconnect } = await cauldron.connect();
      const more = new CauldronClient(new MessageConnection(messagePortChannel(port)));
      const { Id } = await docker.containers.create({ Image, Cmd: ['sleep', '100'] });
      const { Id: exec } = await docker.containers.start(Id).then(() => docker.exec.create(Id, { Cmd: ['nc', '-lk', '-p', '9229', '-s', '127.0.0.1', '-e', 'cat'], AttachStdout: true }));
      const problem = (promise: Promise<unknown>) => promise.then(() => 'none', (error: ApiError) => `${error.status} ${error.code}`);
      equal(await problem(more.connect(Id, 9229)), '502 ECONNREFUSED');
      equal(await problem(more.kill(exec)), '409 undefined');
      const { output } = await docker.exec.start(exec);
      const waitsUntil = async () => {
        for (;;) {
          const connection = await more.connect(Id, 9229).catch(() => undefined);
          if (connection) return connection;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      for (const word of ['one', 'two']) {
        const { readable, writable } = await waitsUntil();
        await write(writable, word);
        equal(await new Response(readable as ReadableStream<Uint8Array<ArrayBuffer>>).text(), word);
      }
      await more.kill(exec);
      await collect(output);
      equal((await docker.exec.inspect(exec)).ExitCode, 143);
      equal(await problem(more.connect(Id, 9229)), '502 ECONNREFUSED');
      await docker.containers.remove(Id, { force: true });
      equal(await problem(more.connect(Id, 9229)), '404 undefined');
      disconnect();
    },
  },
  {
    // The other way round, as when a debugger waits for the programs that it debugs.
    name: 'programs connect to a client that listens in their container',
    async run(docker, _restart, { cauldron }) {
      const { port, disconnect } = await cauldron.connect();
      const more = new CauldronClient(new MessageConnection(messagePortChannel(port)));
      // It has a program that can use a Unix socket.
      for await (const _ of await docker.images.pull('node:24-alpine'));
      const { Id } = await docker.containers.create({ Image: 'node:24-alpine', User: 'node', Cmd: ['sleep', '100'] });
      await docker.containers.start(Id);
      const SAY = "const socket = require('net').connect('/tmp/editor.sock', () => socket.end('x'.repeat(1 << 20))); socket.on('error', ({ code }) => console.log(code)).pipe(process.stdout)";
      const say = async (User?: string) => {
        const { Id: exec } = await docker.exec.create(Id, { Cmd: ['node', '-e', SAY], User, AttachStdout: true });
        return text(await collect((await docker.exec.start(exec)).output)).trim();
      };
      const connections = (await more.listen(Id, { path: '/tmp/editor.sock' })).connections.getReader();
      const answers = [say(), say('root')];
      for (const _ of answers) {
        const { readable, writable } = (await connections.read()).value!;
        // The program has ended its side long before this one has said everything.
        const length = (await new Response(readable as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer()).byteLength;
        await write(writable, String(length).padStart(1 << 20, '.'));
      }
      equal((await Promise.all(answers)).map((answer) => [answer.length, answer.slice(-8)]), [[1 << 20, '.1048576'], [1 << 20, '.1048576']]);
      equal(await say('1234'), 'EACCES');

      await connections.cancel();
      equal(await say(), 'ENOENT');

      const { port: free, connections: visitors } = await more.listen(Id, { port: 0 });
      equal(await more.listen(Id, { port: free! }).catch(({ status, code }) => [status, code]), [409, 'EADDRINUSE']);
      const { Id: exec } = await docker.exec.create(Id, { Cmd: ['node', '-e', `require('net').connect(${free}, '127.0.0.1').end('hello').pipe(process.stdout)`], AttachStdout: true });
      const heard = docker.exec.start(exec).then(async ({ output }) => text(await collect(output)));
      const { readable, writable } = (await visitors.getReader().read()).value!;
      await readable.pipeTo(writable);
      equal((await heard).trim(), 'hello');

      const last = (await more.listen(Id, { path: '/tmp/editor.sock' })).connections.getReader();
      await docker.containers.remove(Id, { force: true });
      equal((await last.read()).done, true);
      disconnect();
    },
  },
  {
    name: 'tells where links lead',
    async run(docker, _restart, { cauldron }) {
      const { port, disconnect } = await cauldron.connect();
      const { files } = new CauldronClient(new MessageConnection(messagePortChannel(port)));
      const { Id: container } = await docker.containers.create({ Image, Cmd: ['sh', '-c', 'mkdir -p /srv/packages/web/src; echo hi > /srv/packages/web/src/a.txt; ln -s packages/web /srv/web; ln -s src/a.txt /srv/packages/web/b.txt; ln -s /srv/web /top; ln -s loop /loop'] });
      await docker.containers.start(container);
      await docker.containers.wait(container);
      const real = async (path: string) => {
        const { type, name, path: there } = await files.stat({ container }, path, { follow: true });
        return [type, name, there];
      };
      equal(await real('/top/b.txt'), ['file', 'a.txt', '/srv/packages/web/src/a.txt']);
      equal(await real('/top/../srv'), ['directory', 'srv', '/srv']);
      const { type, target, targetType, path } = await files.stat({ container }, '/top');
      equal([type, target, targetType, path], ['symlink', '/srv/web', 'directory', undefined]);
      equal(await files.stat({ container }, '/loop', { follow: true }).catch(({ status }) => status), 400);
      equal((await files.stat({ container }, '/loop')).targetType, null);
      equal(await files.stat({ container }, '/top/c.txt', { follow: true }).catch(({ status }) => status), 404);
      await docker.containers.remove(container);
      disconnect();
    },
  },
  {
    name: 'finds containers with the name of their network, and by their address',
    async run(docker) {
      const { Id: network } = await docker.networks.create({ Name: 'cases' });
      const HostConfig = { NetworkMode: 'cases' };
      const { Id } = await docker.containers.create({ name: 'db', Image, Cmd: ['sleep', '100'], HostConfig });
      await docker.containers.start(Id);
      const address = (await docker.containers.inspect(Id)).NetworkSettings.Networks.cases!.IPAddress;
      const { stdout } = await run(docker, ['sh', '-c', `for it in db db.cases ${address}; do getent hosts $it; done`], { HostConfig });
      equal(stdout.trim().split('\n').map((line) => line.split(/\s+/).slice(0, 2)), [[address, 'db'], [address, 'db.cases'], [address, 'db.cases']]);
      await docker.containers.remove(Id, { force: true });
      await docker.networks.remove(network);
    },
  },
  {
    // Compose files often have this line, to reach something that runs on the developer's PC.
    name: 'leads host-gateway to what other containers publish',
    async run(docker) {
      const { Id: network } = await docker.networks.create({ Name: 'cases' });
      const PortBindings = { '80/tcp': [{ HostPort: '48082' }] };
      const { Id: server } = await docker.containers.create({ Image, Cmd: ['nc', '-l', '-p', '80'], HostConfig: { PortBindings } });
      await docker.containers.start(server);
      // It is in another network, so there is no other way.
      const HostConfig = { NetworkMode: 'cases', ExtraHosts: ['pc:host-gateway'] };
      const script = 'until echo through the PC | nc pc 48082; do sleep 0.1; done';
      equal(await run(docker, ['sh', '-c', script], { HostConfig }), { code: 0, stdout: '', stderr: '' });
      await docker.containers.wait(server);
      equal(text(await collect(await docker.containers.logs(server))), 'through the PC\n');
      await docker.containers.remove(server);
      await docker.networks.remove(network);
    },
  },
  {
    name: 'gives a container the socket of the engine',
    async run(docker) {
      const HostConfig = { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] };
      const { code } = await run(docker, ['test', '-S', '/var/run/docker.sock'], { HostConfig });
      equal(code, 0);
    },
  },
  {
    name: 'gives an empty volume what the image has there, and shares it',
    async run(docker) {
      const HostConfig = { Binds: ['shared:/etc/apk'] };
      const one = await run(docker, ['sh', '-c', 'cat /etc/apk/arch; echo one > /etc/apk/new'], { HostConfig });
      equal([one.code, one.stdout !== '', one.stderr], [0, true, '']);
      const two = await run(docker, ['cat', '/volume/arch', '/volume/new'], { HostConfig: { Binds: ['shared:/volume:ro'] } });
      equal(two, { code: 0, stdout: `${one.stdout}one\n`, stderr: '' });
      const three = await run(docker, ['touch', '/volume/more'], { HostConfig: { Binds: ['shared:/volume:ro'] } });
      equal(three, { code: 1, stdout: '', stderr: 'touch: /volume/more: Read-only file system\n' });
      await docker.volumes.remove('shared');
    },
  },
  {
    name: 'keeps a volume after its containers are gone, and over a restart',
    async run(docker, restart) {
      // `docker run --rm -v lasting:/data alpine …`
      const HostConfig = { Binds: ['lasting:/data'], AutoRemove: true };
      const runAndRemove = async (client: DockerClient, Cmd: string[]) => {
        const { Id } = await client.containers.create({ Image, Cmd, HostConfig, AttachStdout: true });
        const { output } = await client.containers.attach(Id);
        const removed = client.containers.wait(Id, { condition: 'removed' });
        await client.containers.start(Id);
        const result = text(await collect(output));
        await removed;
        return result;
      };
      await runAndRemove(docker, ['sh', '-c', 'echo kept > /data/file']);
      equal(await runAndRemove(docker, ['cat', '/data/file']), 'kept\n');
      const next = await restart();
      equal(await runAndRemove(next, ['cat', '/data/file']), 'kept\n');
      await next.volumes.remove('lasting');
    },
  },
  {
    name: 'says in which folders of a volume something changes',
    async run(docker, _, page) {
      await docker.volumes.create({ Name: 'followed' });
      const { status, body } = await page.connection.request({ method: 'GET', path: '/cauldron/v1/files/changes?volume=followed' });
      equal(status, 200);
      const lines = jsonLines<{ paths: string[] | null }>(body).getReader();
      equal((await lines.read()).value, { paths: [] });

      const seen = new Set<string>();
      const isSeen = async (folder: string) => {
        while (!seen.has(folder)) (await lines.read()).value!.paths!.forEach((path) => seen.add(path));
      };
      const script = 'mkdir -p /data/a/b; echo 1 > /data/a/b/file; echo ready; read; echo 2 >> /data/a/b/file';
      const options = { Image, Cmd: ['sh', '-c', script], HostConfig: { Binds: ['followed:/data'] }, OpenStdin: true, StdinOnce: true };
      const { Id } = await docker.containers.create({ ...options, AttachStdin: true, AttachStdout: true });
      const { input, output } = await docker.containers.attach(Id);
      await docker.containers.start(Id);
      equal(new TextDecoder().decode((await output.getReader().read()).value!.data), 'ready\n');
      for (const folder of ['/', '/a', '/a/b']) await isSeen(folder);
      // Now only the contents of a file.
      await new Promise((resolve) => setTimeout(resolve, 500));
      seen.clear();
      await write(input, '\n');
      await isSeen('/a/b');
      equal((await docker.containers.wait(Id)).StatusCode, 0);

      await docker.containers.remove(Id);
      await docker.volumes.remove('followed');
      while (!(await lines.read()).done);
    },
  },
  {
    name: 'shares files of the host, and keeps them over a restart',
    async run(docker, restart) {
      const HostConfig = { Binds: ['/root/.aws:/root/.aws', '/root/.npmrc:/home/npmrc:file'] };
      const script = 'ls /root/.aws; echo secret > /root/.aws/credentials; echo token > /home/npmrc; stat -c %a /root/.aws';
      equal(await run(docker, ['sh', '-c', script], { HostConfig }), { code: 0, stdout: '755\n', stderr: '' });
      const next = await restart({ sync: true });
      const all = { HostConfig: { Binds: ['/root:/host:ro', '/root/.aws/credentials:/file'] } };
      const read = 'cat /host/.aws/credentials /host/.npmrc /file; ls -a /host; touch /host/new';
      equal(await run(next, ['sh', '-c', read], all), {
        code: 1,
        stdout: 'secret\ntoken\nsecret\n.\n..\n.aws\n.config\n.npmrc\n',
        stderr: 'touch: /host/new: Read-only file system\n',
      });
      equal(await next.volumes.list(), []);
    },
  },
  {
    name: 'keeps the files of containers and volumes over a restart',
    async run(docker, restart) {
      const script = 'cat /root/lines /data/lines; echo container >> /root/lines; echo volume >> /data/lines; exit 5';
      const { Id } = await docker.containers.create({ Image, Cmd: ['sh', '-c', script], HostConfig: { Binds: ['kept:/data'] } });
      await docker.containers.start(Id);
      equal((await docker.containers.wait(Id)).StatusCode, 5);
      const next = await restart();
      equal((await next.containers.inspect(Id)).State.ExitCode, 5);
      await next.containers.start(Id);
      await next.containers.wait(Id);
      const output = await collect(await next.containers.logs(Id));
      equal(text(output.filter(({ stream }) => stream === 'stdout')), 'container\nvolume\n');
      await next.containers.remove(Id);
      await next.volumes.remove('kept');
    },
  },
  {
    name: 'keeps what a container has written that still runs when the page is gone',
    async run(docker, restart) {
      const { Id } = await docker.containers.create({ Image, Cmd: ['sh', '-c', 'cat /root/file; echo safe > /root/file; echo ready; sleep 1000'] });
      const isReady = async (client: DockerClient, expected: string) => {
        await client.containers.start(Id);
        let output = '';
        for await (const { stream, data } of await client.containers.logs(Id, { follow: true })) {
          if (stream === 'stdout') output += text([{ data }]);
          if (output === expected) return;
        }
        throw new Error(`It ended after: ${output}`);
      };
      await isReady(docker, 'ready\n');
      const next = await restart({ sync: true });
      const { State } = await next.containers.inspect(Id);
      equal([State.Status, State.ExitCode], ['exited', 255]);
      await isReady(next, 'ready\nsafe\nready\n');
      await next.containers.remove(Id, { force: true });
    },
  },
  {
    name: 'runs programs that start others, and waits for them',
    async run(docker) {
      const script = 'ls / | wc -l; (sleep 0.1; echo late) & wait; echo "waited $(id -un)"';
      equal(await run(docker, ['sh', '-c', script]), { code: 0, stdout: '17\nlate\nwaited root\n', stderr: '' });
    },
  },
  {
    name: 'shows a published port in a preview',
    async run(docker, _, page) {
      const { port1, port2 } = new MessageChannel();
      const messages: { type: string; ports?: number[]; isReady?: boolean }[] = [];
      port1.onmessage = ({ data }) => messages.push(data);
      const PortBindings = { '80/tcp': [{ HostPort: '48081' }] };
      const { Id } = await docker.containers.create({ Image, Cmd: ['nc', '-l', '-p', '80'], HostConfig: { PortBindings } });
      await docker.containers.start(Id);
      await eventually('the page to learn it', () => page.published.length > 0);
      equal(page.published, [48081]);

      // This is what the service worker of a preview does.
      await page.cauldron.servePreview(port2, { port: 48081, home: 'http://cauldron.localhost' });
      port1.postMessage({ type: 'wait', id: 1, port: 48081 });
      await eventually('the answer', () => messages.length > 1);
      // nc ends after its first visitor, and then the port is closed again.
      equal(messages.slice(0, 2).map(({ type, ports, isReady }) => [type, ports ?? isReady]), [['ports', [48081]], ['ready', true]]);

      await docker.containers.remove(Id, { force: true });
      await eventually('the port to close', () => page.published.length === 0);
      port1.close();
    },
  },
  {
    name: 'opens what listens in a container that somebody works in, and single ports of others',
    async run(docker, _, page) {
      const { port } = await page.cauldron.connect();
      const { network } = new CauldronClient(new MessageConnection(messagePortChannel(port)));
      const listen = ['nc', '-l', '-p', '1455', '-s', '127.0.0.1'];
      const start = async (options: Partial<CreateContainerOptions>) => {
        const { Id } = await docker.containers.create({ Image, Cmd: listen, ...options });
        await docker.containers.start(Id);
        return Id;
      };
      const [work, other] = [await start({ HostConfig: { OpenPorts: true } }), await start({})];
      const seen = async (count: number) => {
        const { ports } = await waitFor(await network.follow(), ({ ports }) => ports.length === count);
        const name = ({ container }: OpenPort) => (container === work ? 'work' : 'other');
        return ports.map((port) => `${name(port)} ${port.port} at ${port.hostPort} by ${port.openedBy}`);
      };
      equal(await seen(1), ['work 1455 at 1455 by program']);
      equal((await docker.containers.inspect(work)).HostConfig!.OpenPorts, true);
      equal(await network.openPort(other, 1455), 1456);
      equal(await seen(2), ['work 1455 at 1455 by program', 'other 1455 at 1456 by request']);
      await network.closePort(other, 1455);
      equal(await seen(1), ['work 1455 at 1455 by program']);
      for (const id of [work, other]) await docker.containers.remove(id, { force: true });
      equal(await seen(0), []);
    },
  },
  {
    name: 'tells the page what a container could not reach',
    async run(docker, _, page) {
      const { code } = await run(docker, ['wget', '-qO-', 'http://10.9.8.7:8443/']);
      equal(code, 1);
      await eventually('the page to learn it', () => page.refusals.length > 0);
      equal(page.refusals[0]!.message, 'This app tried to reach 10.9.8.7 on port 8443, which is a private address.');
    },
  },
];

/** The first one that fits. */
async function waitFor<T>(states: ReadableStream<T>, isRight: (state: T) => boolean): Promise<T> {
  for await (const state of states) if (isRight(state)) return state;
  throw new Error('The stream has ended');
}

async function eventually(what: string, isTrue: () => boolean): Promise<void> {
  for (let tries = 0; !isTrue(); tries++) {
    if (tries > 1000) throw new Error(`Waited in vain for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Runs a program in a new container, until it ends. */
async function run(docker: DockerClient, Cmd: string[], options: Partial<CreateContainerOptions> = {}) {
  const { Id } = await docker.containers.create({ Image, Cmd, ...options });
  try {
    await docker.containers.start(Id);
    const { StatusCode: code } = await docker.containers.wait(Id);
    const output = await collect(await docker.containers.logs(Id));
    const of = (stream: string) => text(output.filter((piece) => piece.stream === stream));
    return { code, stdout: of('stdout'), stderr: of('stderr') };
  } finally {
    await docker.containers.remove(Id, { force: true });
  }
}

async function write(input: WritableStream<Uint8Array>, text: string): Promise<void> {
  const writer = input.getWriter();
  await writer.write(new TextEncoder().encode(text));
  await writer.close();
}

async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
}

function text(pieces: { data: Uint8Array }[]): string {
  const decoder = new TextDecoder();
  return pieces.map(({ data }) => decoder.decode(data, { stream: true })).join('') + decoder.decode();
}

/** Reads what `seq LINES` prints, and begins with it after so many milliseconds. Not one byte may be missing. */
async function checkLines(output: ReadableStream<{ data: Uint8Array }>, hasTerminal: boolean, pause = 4000): Promise<void> {
  const end = hasTerminal ? '\r\n' : '\n';
  await new Promise((resolve) => setTimeout(resolve, pause));
  let seen = text(await collect(output));
  // A shared terminal begins with a picture of its screen.
  seen = seen.slice(Math.max(seen.indexOf(`1${end}2${end}`), 0));
  let at = 0;
  for (let line = 1; line <= LINES; line++) {
    const wanted = `${line}${end}`;
    if (!seen.startsWith(wanted, at)) throw new Error(`Line ${line} of ${LINES} is not there, but ${JSON.stringify(seen.slice(at, at + 40))}`);
    at += wanted.length;
  }
  equal(seen.length - at, 0, seen.slice(at, at + 200));
}

const asPieces = () => new TransformStream<Uint8Array, { data: Uint8Array }>({ transform: (data, to) => to.enqueue({ data }) });

function equal(actual: unknown, expected: unknown, details = ''): void {
  const [is, should] = [actual, expected].map((value) => JSON.stringify(value));
  if (is !== should) throw new Error(`It is ${is}, but should be ${should}${details && `:\n${details}`}`);
}
