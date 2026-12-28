// Pausing the editor for a checkpoint must leave an active program or terminal command alone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { EditorLink } from '../editor-link.ts';
import { ourKernel, thisPc, type Place } from './places.ts';

for (const [name, open] of [['on this PC', thisPc], ['in our kernel', () => ourKernel()]] as const) {
  test(`only an idle editor link exits for a checkpoint ${name}`, { timeout: 60_000 }, async (t) => {
    const place: Place = await open();
    let cleanup: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await cleanup?.();
      } finally {
        await place.close();
      }
    });
    const socket = `${place.folder}/editor.sock`;
    const target = name === 'in our kernel' ? '/dev/shm/editor.sock' : `${place.folder}/target.sock`;
    const arrived = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    let delayed = false;
    const start = async () => {
      const program = await place.tool('editor-link', [socket, target]);
      const readable = program.readable.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        async transform(data, stream) {
          if (delayed) {
            arrived.resolve();
            await deliver.promise;
          }
          stream.enqueue(data);
        },
      }));
      const link = await EditorLink.open({ readable, writable: program.writable });
      cleanup = async () => {
        deliver.resolve();
        link.close();
        await Promise.all([link.closed, program.ended]);
      };
      return { program, link };
    };
    const { link, program } = await start();
    const competitor = await place.tool('editor-link', [socket, `${target}.other`]);
    assert.equal((await competitor.ended).exit, 1, 'another window cannot replace a live socket');
    assert.match(await new Response(competitor.errors).text(), /Address .*in use/);
    const original = await link.run(['ls', '-i', socket]);
    assert.equal(original.exit, 0);
    const child = link.start(['cat']);
    const sent = child.writable.getWriter();
    const output = child.readable.getReader();
    await sent.write(Buffer.from('first'));
    assert.equal(Buffer.from((await output.read()).value!).toString(), 'first');
    assert.equal(await link.closeIfIdle(), false, 'a live child prevents parking');
    await sent.write(Buffer.from('second'));
    assert.equal(Buffer.from((await output.read()).value!).toString(), 'second');
    await sent.close();
    assert.equal((await child.ended).exit, 0);

    const waiting = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<number>();
    link.handle('code', () => {
      waiting.resolve();
      return reply.promise;
    });
    // Occupy the guest before the editor has received the first frame of the command.
    delayed = true;
    const command = await place.tool('code', ['--wait', 'one'], { CAULDRON_EDITOR: socket });
    await arrived.promise;
    const parking = link.closeIfIdle();
    delayed = false;
    deliver.resolve();
    assert.equal(await parking, false, 'the guest rejects a stale idle check');
    await waiting.promise;
    assert.equal(await link.closeIfIdle(), false, 'a waiting terminal prevents parking');
    reply.resolve(5);
    assert.equal((await command.ended).exit, 5);

    // The final channel close can be in flight when the command has already ended.
    for (let left = 100; !(await link.closeIfIdle()); left--) {
      assert.ok(left, 'the idle helper did not exit');
      await sleep(10);
    }
    assert.equal((await program.ended).exit, 0);
    const next = await start();
    assert.notEqual(next.link.pid, link.pid);
    assert.deepEqual((await next.link.run(['ls', '-i', socket])).output, original.output, 'the public link was never rewritten');
    next.link.handle('code', () => 7);
    const resumed = await place.tool('code', ['two'], { CAULDRON_EDITOR: socket });
    assert.equal((await resumed.ended).exit, 7);
    next.link.close();
    assert.equal((await next.program.ended).exit, 0);
  });
}
