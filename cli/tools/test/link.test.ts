// The link between the editor and a container, from both sides: once on this PC, and once in a
// container of our kernel.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Connection, EditorLink, type LinkError, type Streams } from '../editor-link.ts';
import { ourKernel, type Place, type Started, thisPc } from './places.ts';

const MB = 1 << 20;
const text = (data: Uint8Array) => Buffer.from(data).toString();
const all = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const sh = (script: string) => ['sh', '-c', script];
/** Waits for something that comes on its own. */
const until = async <T>(look: () => T | Promise<T>): Promise<NonNullable<T>> => {
  for (let left = 200; ; left--) {
    const result = await look();
    if (result) return result;
    assert.ok(left, 'this takes too long');
    await sleep(25);
  }
};

for (const [name, open] of [['on this PC', thisPc], ['in our kernel', () => ourKernel()]] as const) {
  describe(name, { timeout: 120_000 }, () => {
    let place: Place;
    let started: Started;
    let link: EditorLink;
    let socket: string;
    /** What came from the container, in the pieces in which it arrived. */
    const pieces: Uint8Array[] = [];

    const openLink = async (path: string): Promise<{ started: Started; link: EditorLink }> => {
      const started = await place.tool('editor-link', [path], { INHERITED: 'yes' });
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform: (piece, controller) => (pieces.push(piece), controller.enqueue(piece)),
      });
      return { started, link: await EditorLink.open({ readable: started.readable.pipeThrough(counter), writable: started.writable }) };
    };
    /** Calls a command in the container, as somebody does in a terminal. */
    const call = async (name: string, args: string[], input = '', environment: Record<string, string> = {}) => {
      const command = await place.tool(name, args, { CAULDRON_EDITOR: socket, ...environment });
      // It can end before it has taken its input.
      const writer = command.writable.getWriter();
      writer.write(Buffer.from(input)).then(() => writer.close()).catch(() => {});
      const [output, errors, { exit }] = await Promise.all([all(command.readable), all(command.errors), command.ended]);
      return { output: text(output), errors: text(errors), exit };
    };

    before(async () => {
      place = await open();
      socket = `${place.folder}/editor.sock`;
      ({ started, link } = await openLink(socket));
    });
    after(async () => {
      link?.close();
      await place?.close();
    });

    test('runs programs', async () => {
      assert.ok(link.pid > 0);
      const result = await link.run(sh('echo out; echo err >&2; pwd; echo $INHERITED $MORE; exit 3'), {
        folder: '/usr',
        environment: { MORE: 'also' },
      });
      assert.deepEqual({ ...result, output: text(result.output), errors: text(result.errors) }, {
        output: 'out\n/usr\nyes also\n', errors: 'err\n', exit: 3, signal: null,
      });
      assert.equal(text((await link.run(sh('cat; echo $INHERITED.'), { environment: { INHERITED: null } })).output), '.\n');
    });

    test('says why a program cannot start', async () => {
      const problem = (command: string[], folder?: string) => assert.rejects(link.run(command, folder ? { folder } : {}));
      const check = (command: string[], folder: string | undefined, code: string, path: string) =>
        assert.rejects(link.run(command, folder ? { folder } : {}), (error: LinkError) => {
          assert.deepEqual([error.name, error.code, error.path], ['LinkError', code, path]);
          return true;
        });
      await check(['no-such-program'], undefined, 'ENOENT', 'no-such-program');
      await check(['/etc/passwd'], undefined, 'EACCES', '/etc/passwd');
      await check(['sh'], '/no/folder', 'ENOENT', '/no/folder');
      await check(['sh'], '/etc/passwd', 'ENOTDIR', '/etc/passwd');
      await problem([]);
    });

    test('sends a short answer in one piece', async () => {
      let whole = 0;
      for (let i = 0; i < 20; i++) {
        pieces.length = 0;
        await link.run(['echo', 'hello']);
        if (pieces.length === 1) whole++;
      }
      // Another program on a busy PC can come in between.
      assert.ok(whole >= 10, `only ${whole} of 20`);
    });

    test('passes input on', async () => {
      const data = new Uint8Array(5 * MB).map((_, i) => (i * 7919) >> 5);
      assert.equal(digest((await link.run(['cat'], { input: data })).output), digest(data));
      assert.equal(text((await link.run(['cat'], { input: 'grüße' })).output), 'grüße');
      // It ends without reading, or while there is still a lot to read.
      assert.equal((await link.run(['true'], { input: data })).exit, 0);
      assert.equal((await link.run(['head', '-c', '3'], { input: data })).output.length, 3);
    });

    test('streams in both directions', async () => {
      const cat = link.start(['cat']);
      const writer = cat.writable.getWriter();
      const reader = cat.readable.getReader();
      for (const word of ['one', 'two']) {
        await writer.write(Buffer.from(word));
        assert.equal(text((await reader.read()).value!), word);
      }
      await writer.close();
      assert.equal((await reader.read()).done, true);
      assert.deepEqual(await cat.ended, { exit: 0, signal: null });
    });

    test('nobody stops the others', async () => {
      const unread = link.start(sh('yes | head -c 10000000'));
      const deaf = link.start(['sleep', '100']);
      const writing = deaf.writable.getWriter().write(new Uint8Array(3 * MB)).catch((error: LinkError) => error.code);
      const others = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        link.run(sh(`yes ${i} | head -c 3000000; echo ${i} >&2`))));
      assert.deepEqual(others.map(({ output }) => output.length), Array(10).fill(3_000_000));
      assert.deepEqual(others.map(({ errors }) => text(errors)), Array.from({ length: 10 }, (_, i) => `${i}\n`));
      // Whoever comes late still gets everything.
      assert.equal((await all(unread.readable)).length, 10_000_000);
      deaf.kill('SIGKILL');
      assert.deepEqual(await deaf.ended, { exit: null, signal: 'SIGKILL' });
      assert.equal(await writing, 'EPIPE');
    });

    test('ends programs, with everything that they have started', async () => {
      const running = link.start(sh('sleep 1000 & echo $!; wait'));
      const reader = running.readable.getReader();
      const child = text((await reader.read()).value!).trim();
      running.kill();
      assert.deepEqual(await running.ended, { exit: null, signal: 'SIGTERM' });
      await until(async () => (await link.run(sh(`kill -0 ${child}`))).exit !== 0);

      const cleaning = link.start(sh('trap "echo cleaned; exit 5" INT; echo ready; while :; do sleep 0.1; done'));
      const output = cleaning.readable.getReader();
      await output.read();
      cleaning.kill('SIGINT');
      assert.equal(text((await output.read()).value!), 'cleaned\n');
      assert.deepEqual(await cleaning.ended, { exit: 5, signal: null });

      const controller = new AbortController();
      const aborted = link.run(['sleep', '1000'], { signal: controller.signal });
      setTimeout(() => controller.abort(), 100);
      await assert.rejects(aborted, { name: 'AbortError' });
    });

    test('does not wait for what a program leaves behind', async () => {
      const start = Date.now();
      const { output } = await link.run(sh('sleep 20 & echo done'));
      assert.equal(text(output), 'done\n');
      assert.ok(Date.now() - start < 5000);
    });

    test('connects to what listens in the container', async () => {
      // The link itself listens, so everything here goes through it twice.
      const received = Promise.withResolvers<Uint8Array>();
      const listener = await link.listen({
        onConnection: async ({ readable, writable }) => {
          received.resolve(await all(readable));
          const writer = writable.getWriter();
          await writer.write(Buffer.from('answer'));
          await writer.close();
        },
      });
      const data = new Uint8Array(3 * MB).map((_, i) => (i * 104729) >> 7);
      const { readable, writable, closed } = link.connect({ port: listener.port });
      const writer = writable.getWriter();
      await writer.write(data);
      await writer.close();
      assert.equal(digest(await received.promise), digest(data));
      assert.equal(text(await all(readable)), 'answer');
      await closed;

      await assert.rejects(link.listen({ port: listener.port, onConnection() {} }), { code: 'EADDRINUSE' });
      listener.close();
      await listener.closed;
      const refused = link.connect({ port: listener.port });
      await assert.rejects(all(refused.readable), { code: 'ECONNREFUSED' });
      await assert.rejects(all(link.connect({ socket: '/no/socket' }).readable), { code: 'ENOENT', path: '/no/socket' });

      const silent = link.connect({ socket });
      silent.close();
      await silent.closed;
    });

    test('listens for several at once', async () => {
      const say = (word: string) => async ({ writable }: Connection) => {
        const writer = writable.getWriter();
        await writer.write(Buffer.from(word));
        await writer.close();
      };
      const listeners = await Promise.all(['one', 'two'].map((word) => link.listen({ onConnection: say(word) })));
      assert.notEqual(listeners[0]!.port, listeners[1]!.port);
      const words = listeners.map(async ({ port }) => text(await all(link.connect({ port }).readable)));
      assert.deepEqual(await Promise.all(words), ['one', 'two']);
      for (const listener of listeners) listener.close();
    });

    test('commands ask the editor', async () => {
      link.handle('code', async (command) => {
        command.output(`${command.name} ${command.arguments.join(' ')} in ${command.folder}\n`);
        command.output(`${JSON.stringify(command.environment)}\n`);
        command.errors('a warning\n');
        return 4;
      });
      const folder = text((await link.run(['pwd'])).output).trim();
      const { output, errors, exit } = await call('code', ['--goto', 'a file.ts:3'], '', { CAULDRON_SESSION: '7', SECRET: 'no' });
      assert.deepEqual(output.split('\n'), [
        `code --goto a file.ts:3 in ${folder}`,
        JSON.stringify({ CAULDRON_EDITOR: socket, CAULDRON_SESSION: '7' }),
        '',
      ]);
      assert.deepEqual({ errors, exit }, { errors: 'a warning\n', exit: 4 });
      assert.deepEqual(await call('askpass', ['Password: ']), { output: '', errors: 'askpass: the editor does not know this command\n', exit: 127 });
      const stop = link.handle('askpass', () => {
        throw new Error('nobody has typed anything');
      });
      assert.deepEqual(await call('askpass', []), { output: '', errors: 'askpass: nobody has typed anything\n', exit: 1 });
      stop();
      assert.equal((await call('askpass', [])).exit, 127);
    });

    test('commands without an editor say so', async () => {
      assert.deepEqual(await call('code', ['x'], '', { CAULDRON_EDITOR: '' }), {
        output: '', errors: 'code: this terminal does not belong to an editor\n', exit: 1,
      });
      assert.deepEqual(await call('code', ['x'], '', { CAULDRON_EDITOR: '/no/socket' }), {
        output: '', errors: 'code: the editor of this terminal does not answer\n', exit: 1,
      });
    });

    test('commands pass their input on', async () => {
      link.handle('code', async ({ input, output }) => (output(digest(await all(input))), 0));
      const input = 'line\n'.repeat(300_000);
      assert.equal((await call('code', ['-'], input)).output, digest(Buffer.from(input)));
      assert.equal((await call('code', ['file'], input)).output, digest(Buffer.from('')));
      link.handle('hook', async ({ input, arguments: args, output }) => (output(`${args} ${text(await all(input))}`), 0));
      assert.equal((await call('tell-editor', ['--input', 'hook', 'Stop'], '{"a":1}')).output, 'Stop {"a":1}');
      assert.equal((await call('tell-editor', [])).exit, 2);
      assert.equal((await call('tell-editor', ['--no-such-option', 'hook'])).exit, 2);
    });

    test('hooks do not fail without an editor', async () => {
      const nothing = { output: '', errors: '', exit: 0 };
      assert.deepEqual(await call('tell-editor', ['--quiet', '--input', 'hook'], '{}', { CAULDRON_EDITOR: '' }), nothing);
      assert.deepEqual(await call('tell-editor', ['--input', '--quiet', 'hook'], '{}', { CAULDRON_EDITOR: '/no/socket' }), nothing);
    });

    test('the editor learns when nobody waits any more', async () => {
      const { promise, resolve } = Promise.withResolvers<AbortSignal>();
      link.handle('code', ({ signal }) => (resolve(signal), new Promise(() => {})));
      const waiting = await place.tool('code', ['--wait', 'x'], { CAULDRON_EDITOR: socket });
      const signal = await promise;
      assert.equal(signal.aborted, false);
      waiting.kill('SIGINT');
      await until(() => signal.aborted);
      assert.deepEqual(await waiting.ended, { exit: null, signal: 'SIGINT' });
    });

    test('takes over the socket of one that has ended, but not of another one', async () => {
      const second = await place.tool('editor-link', [socket]);
      await assert.rejects(EditorLink.open(second as Streams));
      assert.match(text(await all(second.errors)), /in use/);
      assert.equal((await second.ended).exit, 1);

      const path = `${place.folder}/old.sock`;
      const old = await openLink(path);
      await old.link.run(['kill', '-9', `${old.link.pid}`]).catch(() => {});
      await old.link.closed;
      const next = await openLink(path);
      assert.equal((await next.link.run(['true'])).exit, 0);
      next.link.close();
      await next.link.closed;
      assert.equal((await next.started.ended).exit, 0);
      assert.notEqual((await link.run(['ls', path])).exit, 0);
    });

    test('init waits until the container is stopped', async () => {
      const init = await place.tool('init', []);
      assert.equal(await Promise.race([init.ended, sleep(300, 'it waits')]), 'it waits');
      init.kill('SIGTERM');
      assert.deepEqual(await init.ended, { exit: 0, signal: null });
    });

    test('ends with the editor, and ends its programs', async () => {
      const running = link.start(['sleep', '1000']);
      const failed = assert.rejects(running.ended, { code: 'ECONNRESET' });
      link.close();
      await link.closed;
      await failed;
      assert.equal((await started.ended).exit, 0);
      await assert.rejects(link.run(['true']), { code: 'ECONNRESET' });
    });
  });
}
