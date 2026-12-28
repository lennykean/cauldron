// What is mounted in containers, also while their programs run: node --test test/mounts.test.ts
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { readTar } from '../src/tar.ts';
import type { Mount } from '../src/types.ts';
import { archive, idOf, outputOf, prepare } from './storage/containers.ts';
import { volume } from './storage/rig.ts';

const ID = idOf(1);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** A container whose main program waits, and a volume with files that somebody wants in there. */
async function start(t: TestContext) {
  const { machine, image, containerOf } = await prepare(t);
  await machine.writeFiles({ volume: 'home' }, '/', archive([
    { path: 'logins/key', content: 'secret\n' }, { path: 'logins/deep/one', content: '1\n' }, { path: 'settings', content: 'blue\n' },
  ]), { keepKind: false });
  await machine.create(containerOf(1, []));
  const wait = (mounts: Mount[] = []) => {
    const spec = containerOf(1, ['/programs/cat'], true);
    return machine.start({ ...spec, mounts: [...spec.mounts, ...mounts] });
  };
  const run = async (script: string) =>
    outputOf(await machine.exec(ID, containerOf(1, ['/programs/launch', '-c', script]).program));
  const main = await wait();
  const names = async (path: string) => (await machine.listFiles({ container: ID }, path)).map(({ name }) => name).toSorted();
  return { machine, image, containerOf, main, wait, run, names };
}

const home = (target: string, subpath: string | null, readOnly = false): Mount =>
  volume('home', target, { subpath, readOnly, copy: false });

test('mounts volumes in a container that runs', { timeout: 60_000 }, async (t) => {
  const { machine, containerOf, main, wait, run, names } = await start(t);
  const shell = await machine.exec(ID, containerOf(1, ['/programs/launch'], true).program);
  /** Types a line, and returns what comes until the next prompt. */
  const type = async (line: string): Promise<string> => {
    await shell.input(new TextEncoder().encode(`${line}\n`));
    let text = '';
    while (!text.endsWith('$ ')) text += decode((await shell.output())!.data);
    return text;
  };
  assert.equal(decode((await shell.output())!.data), '$ ');

  // Its place does not exist yet.
  await machine.mount(ID, home('/root/logins', 'logins'));
  assert.equal(await run('/programs/cat < /root/logins/key'), 'secret\n');
  await run('/programs/echo new > /root/logins/new');
  assert.deepEqual(await names('/root/logins'), ['deep', 'key', 'new'], 'for docker cp and the editor');
  assert.equal(await machine.stat({ volume: 'home' }, '/logins/new').then((file) => file?.size), 4);
  // A single file, in the place of one from the image.
  await machine.mount(ID, home('/etc/name', 'settings', true));
  assert.equal(await run('/programs/cat < /etc/name'), 'blue\n');
  assert.match(await run('/programs/echo red > /etc/name'), /Read-only file system/);
  // A name, which a program can give to another file, as programs do when they save.
  await machine.mount(ID, { ...home('/root/theme', 'settings'), file: true } as Mount);
  await machine.mount(ID, { ...home('/root/later', 'yet'), file: true } as Mount);
  assert.equal(await run('/programs/cat < /root/theme'), 'blue\n');
  await run('/programs/echo now > /root/later');
  assert.equal(await machine.stat({ volume: 'home' }, '/yet').then((file) => file?.size), 4);
  await machine.unmount(ID, '/root/theme');
  await machine.unmount(ID, '/root/later');
  assert.equal(await machine.stat({ container: ID }, '/root/theme').then((file) => file?.size), 0, 'the place stays');
  // Inside of something that was mounted while it ran.
  await machine.mount(ID, { type: 'tmpfs', target: '/root/logins/deep', readOnly: false, size: null, mode: null, uid: null, gid: null });
  assert.equal(await run('/programs/echo 2 > /root/logins/deep/two; /programs/cat < /root/logins/deep/two'), '2\n');
  assert.equal(await machine.stat({ volume: 'home' }, '/logins/deep/two'), null);

  await assert.rejects(machine.mount(ID, home('/root/logins/', null)), { message: 'Duplicate mount point: /root/logins/' });
  await assert.rejects(machine.mount(ID, home('/other', 'nothing')), /cannot access path .*nothing: no such file or directory/);
  await assert.rejects(machine.unmount(ID, '/other'), { kind: 'notFound', message: 'Nothing is mounted at /other' });
  await assert.rejects(machine.unmount(ID, '/root/logins'), { message: 'Something else is mounted in /root/logins' });

  // Whoever is still in there can go on.
  await type('cd /root/logins');
  await machine.unmount(ID, '/root/logins/deep');
  assert.deepEqual(await names('/root/logins/deep'), ['one']);
  await machine.unmount(ID, '/etc/name');
  assert.equal(await run('/programs/cat < /etc/name'), 'above');
  await machine.unmount(ID, '/root/logins');
  assert.deepEqual(await names('/root/logins'), []);
  assert.equal(await type('/programs/cat < key'), 'secret\n$ ');
  assert.match(await run('/programs/cat < /root/logins/key'), /not found/);
  await shell.endInput();
  await outputOf(shell);

  // The next start only mounts what the engine says.
  await machine.mount(ID, home('/root/logins', 'logins'));
  await main.endInput();
  await outputOf(main);
  const second = await wait();
  assert.deepEqual(await names('/root/logins'), []);
  await second.endInput();
  await outputOf(second);
  const third = await wait([home('/root', null)]);
  assert.equal(await run('/programs/cat < /root/settings'), 'blue\n');
  assert.deepEqual(await names('/root'), ['logins', 'settings', 'yet']);
  await third.endInput();
  await outputOf(third);

  // Nothing runs in it now, but somebody may look at its files.
  await machine.mount(ID, home('/more', null));
  assert.deepEqual(await names('/more'), ['logins', 'settings', 'yet']);
  await machine.unmount(ID, '/more');
  assert.deepEqual(await names('/more'), [], 'as in Docker, the place stays');

  // Nobody uses the volume any more.
  await machine.unmount(ID, '/root');
  await machine.removeVolume('home');
  await machine.remove(ID);
});

test('the file service refuses saves to disposable copies of engine files', async (t) => {
  const { machine, containerOf } = await prepare(t);
  const container = { container: ID };
  const spec = containerOf(1, ['/programs/launch', '-c', '/programs/echo guest > /etc/hosts; /programs/cat < /etc/hosts']);
  spec.files.push({ path: '/etc/hosts', text: 'original' });
  await machine.create(spec);
  assert.equal(await outputOf(await machine.start(spec)), 'guest\n');
  const outcomes = [];
  for (const size of [16, 9 << 20]) {
    const data = new Blob([new Uint8Array(size)]).stream();
    const status = await machine.writeFile(container, '/etc/hosts', data, { uid: 0, gid: 0 })
      .then(() => 'saved', (error) => error.kind);
    const archive = await machine.readFiles(container, '/etc/hosts', 'hosts');
    const [file] = readTar(await new Response(archive as BodyInit).bytes());
    outcomes.push([status, decode(file.content)]);
  }
  assert.deepEqual(outcomes, [['readOnly', 'original'], ['readOnly', 'original']]);
});

test('mounts images', { timeout: 60_000 }, async (t) => {
  const { machine, image, containerOf, main, run, names } = await start(t);
  const tools = (target: string, subpath: string | null = null): Mount => ({ type: 'image', image, target, subpath });
  // What the container changes is not in the image.
  await run('/programs/echo mine > /etc/name');
  await machine.mount(ID, tools('/tools'));
  await machine.mount(ID, tools('/two', 'data/deep/two'));
  assert.equal(await run('/programs/cat < /tools/etc/name; /programs/cat < /two; /programs/cat < /etc/name'), 'above2mine\n');
  assert.deepEqual(await names('/tools/data'), ['deep', 'one']);
  assert.match(await run('/programs/echo changed > /tools/etc/name'), /Read-only file system/);
  await assert.rejects(machine.writeFile({ container: ID }, '/tools/etc/name', new Blob(['x']).stream(), { uid: 0, gid: 0 }), { kind: 'readOnly' });
  await assert.rejects(machine.mount(ID, tools('/three', 'nothing')), /cannot access path .*nothing: no such file or directory/);

  // Another container has it from the beginning.
  const other = { ...containerOf(2, ['/programs/launch', '-c', '/programs/cat < /tools/data/one']), mounts: [...containerOf(2, []).mounts, tools('/tools')] };
  await machine.create(other);
  assert.equal(await outputOf(await machine.start(other)), '1');
  await machine.unmount(ID, '/tools');
  assert.deepEqual(await names('/tools'), []);
  assert.equal(await outputOf(await machine.start(other)), '1');
  assert.equal(await run('/programs/cat < /two'), '2');
  assert.deepEqual(decode(await machine.readFiles({ container: ID }, '/two', 'two').then((stream) => new Response(stream).bytes())).slice(512, 514), '2\0');
  await main.endInput();
  await outputOf(main);
  await machine.remove(ID);
  await machine.remove(idOf(2));

  const { containers, kernel } = await machine.statistics();
  assert.equal(containers, 0);
  assert.ok(kernel.heap, 'the kernel is still there');
});
