// The real web engine with the simulated machine. Pause individual machine calls to let
// another writer act at a specific point during a transfer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startKit, type Kit } from './test-kit.ts';

const text = (value: string) => new TextEncoder().encode(value);
const source = { volume: 'source' }, target = { volume: 'target' };

test('a rename in another volume can finish while a copy waits for its input', async t => {
  const kit = await startKit(t);
  const { files } = kit.cauldron;
  const { runtime } = kit.machine;
  const other = { volume: 'other' };
  for (const { volume: Name } of [source, target, other]) await kit.docker.volumes.create({ Name });
  await files.write(source, '/input', text('input'));
  await files.write(other, '/one', text('one'));
  const reading = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const read = runtime.readFiles.bind(runtime);
  runtime.readFiles = async (place, path, name) => {
    if (path === '/input') {
      reading.resolve();
      await resume.promise;
    }
    return read(place, path, name);
  };
  const copy = files.copy(source, '/input', target, '/copy');
  await reading.promise;
  const stat = t.mock.method(runtime, 'stat'), compare = t.mock.method(runtime, 'compareFiles');
  const move = t.mock.method(runtime, 'moveFile');
  const rename = files.move(other, '/one', '/two');
  try {
    const renamed = await Promise.race([rename.then(() => true), delay(3000, false, { ref: false })]);
    assert.ok(renamed, 'the rename is waiting for an unrelated copy');
    assert.deepEqual([stat.mock.callCount(), compare.mock.callCount(), move.mock.callCount()], [0, 0, 1]);
    await files.copy(other, '/two', other, '/three');
  } finally {
    resume.resolve();
    await Promise.all([copy, rename]);
  }
  assert.deepEqual(await files.read(other, '/three'), text('one'));
  assert.deepEqual(await files.read(target, '/copy'), text('input'));
});

async function transfer(kit: Kit, path: string) {
  const response = await kit.connection.request({ method: 'POST', path: '/cauldron/v1/files/' + path });
  const message = await new Response(response.body as BodyInit).text();
  return { status: response.status, message };
}

test('copying a moving log keeps the bytes read, moving it keeps a later edit too', async t => {
  const kit = await startKit(t);
  const { files } = kit.cauldron;
  const { runtime } = kit.machine;
  for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
  await files.createFolder(source, '/logs');
  await files.write(source, '/logs/today', text('first'));
  await files.write(target, '/previous', text('previous'));
  const write = runtime.writeFiles.bind(runtime);
  let edits = 0;
  runtime.writeFiles = async (...args) => {
    await write(...args);
    await files.write(source, '/logs/today', text('edit ' + ++edits));
  };
  await files.copy(source, '/logs', target, '/snapshot');
  assert.deepEqual(await files.read(target, '/snapshot/today'), text('first'));
  assert.deepEqual(await files.read(source, '/logs/today'), text('edit 1'));
  const moved = await transfer(kit, 'copy?volume=source&path=/logs&toVolume=target&to=/previous&overwrite=1&move=1');
  assert.equal(moved.status, 409, moved.message);
  assert.deepEqual(await files.read(source, '/logs/today'), text('edit 2'));
  assert.deepEqual(await files.read(target, '/previous'), text('previous'));
  assert.deepEqual((await files.list(target, '/')).map(entry => entry.name).sort(), ['previous', 'snapshot']);
});

test('replacing a file leaves a later arrival at the old name alone', async t => {
  const kit = await startKit(t);
  const { files } = kit.cauldron;
  const { runtime } = kit.machine;
  await kit.docker.volumes.create({ Name: source.volume });
  for (const name of ['a', 'b', 'c']) await files.write(source, '/' + name, text(name));
  const read = runtime.readFiles.bind(runtime);
  let exchanged = false;
  runtime.readFiles = async (place, path, name) => {
    const archive = await read(place, path, name);
    if (path === '/a' && !exchanged) {
      // The displaced b was just read at a. Another move brings c there.
      exchanged = true;
      await runtime.moveFile(source, '/c', '/a', 'exchange');
    }
    return archive;
  };
  const moved = await transfer(kit, 'move?volume=source&path=/a&to=/b&overwrite=1');
  assert.ok(exchanged);
  const names = (await files.list(source, '/')).map(entry => entry.name).sort();
  const values = await Promise.all(names.map(async name => new TextDecoder().decode(await files.read(source, '/' + name))));
  t.diagnostic(JSON.stringify({ names, values, moved }));
  assert.deepEqual(names, ['a', 'b', 'c']);
  assert.deepEqual(values, ['c', 'a', 'b']);
  assert.equal(moved.status, 409);
});

for (const change of ['target mounted', 'stage replaced', 'target replaced', 'lost reply', 'source mounted', 'no change']) {
  test('after a clear mount check, ' + change, async t => {
    const kit = await startKit(t, { speed: 20, images: ['alpine'] });
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    const { Id: container } = await kit.docker.containers.create({ name: 'desk', Image: 'alpine', Cmd: ['sleep', '1000'] });
    await kit.docker.containers.start(container);
    await kit.docker.volumes.create({ Name: target.volume });
    const moving = change === 'source mounted' || change === 'no change';
    const from = moving ? { container } : target, to = moving ? target : { container };
    await files.createFolder(from, '/data');
    await files.createFolder(to, '/data');
    await files.write(from, '/data/input', text('new'));
    await files.write(to, '/data/output', text('prior'));

    const edit = runtime.editFiles.bind(runtime);
    runtime.editFiles = async (place, path, action) => {
      if (typeof action === 'object') {
        if ('moveTo' in action && path === '/data/input' && change === 'source mounted') return path;
        if ('exchangeWith' in action && action.exchangeWith === '/data/output') {
          if (change === 'lost reply') {
            await edit(place, path, action);
            throw new Error('Missing exchange result');
          }
          if (change === 'stage replaced') await files.write(to, path, text('arrival'));
          if (change === 'target replaced') await files.write(to, action.exchangeWith, text('arrival'));
          return action.exchangeWith;
        }
      }
      return edit(place, path, action);
    };
    let message = '';
    try {
      await files.copy(from, '/data/input', to, '/data/output', { overwrite: true, move: moving });
    } catch (error) {
      message = String(error);
    }
    const names = (await files.list(to, '/data')).map(entry => entry.name).sort();
    const recovery = names.filter(name => name !== 'output');
    const values = await Promise.all(names.map(async name => new TextDecoder().decode(await files.read(to, '/data/' + name))));
    t.diagnostic(JSON.stringify({ message, names, values }));
    if (change === 'no change') {
      assert.equal(message, '');
      assert.deepEqual(await files.list(from, '/data'), []);
      assert.deepEqual(values, ['new']);
      return;
    }
    assert.deepEqual(await files.read(from, '/data/input'), text('new'));
    if (change === 'target mounted') {
      assert.match(message, /mounted/);
      assert.deepEqual(values, ['prior']);
      return;
    }
    assert.equal(recovery.length, 1);
    assert.ok(message.includes('/data/' + recovery[0]));
    if (change === 'lost reply') {
      assert.match(message, /confirm/);
      assert.match(message, /Missing exchange result/);
    } else assert.match(message, /mounted/);
    if (change === 'stage replaced') assert.deepEqual(values, ['arrival', 'prior']);
    else if (change === 'target replaced') assert.deepEqual(values, ['new', 'arrival']);
    else assert.deepEqual(values, ['prior', 'new']);
  });
}

for (const fault of ['refused rename', 'lost rename reply', 'mount at cleanup', 'failed cleanup']) {
  test('find the displaced file after a ' + fault, async t => {
    const kit = await startKit(t, { speed: 20, images: ['alpine'] });
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    const { Id: container } = await kit.docker.containers.create({ name: 'desk', Image: 'alpine', Cmd: ['sleep', '1000'] });
    await kit.docker.containers.start(container);
    await kit.docker.volumes.create({ Name: source.volume });
    await files.write(source, '/input', text('new'));
    const desk = { container };
    await files.createFolder(desk, '/data');
    await files.write(desk, '/data/output', text('prior'));
    const edit = runtime.editFiles.bind(runtime);
    let staged = '';
    runtime.editFiles = async (place, path, action) => {
      if (typeof action === 'object' && 'exchangeWith' in action) staged = path;
      if (path === staged && typeof action === 'object' && 'moveTo' in action) {
        if (fault === 'refused rename') return path;
        if (fault === 'lost rename reply') {
          await edit(place, path, action);
          throw new Error('No rename reply');
        }
      }
      if (action === 'remove') {
        if (fault === 'mount at cleanup') return path;
        if (fault === 'failed cleanup') throw new Error('Cannot finish cleanup');
      }
      return edit(place, path, action);
    };
    const result = await files.copy(source, '/input', desk, '/data/output', { overwrite: true }).catch(String);
    const others = (await files.list(desk, '/data')).filter(({ name }) => name !== 'output');
    assert.equal(others.length, 1);
    const kept = '/data/' + others[0]!.name;
    assert.deepEqual(await files.read(source, '/input'), text('new'));
    assert.deepEqual(await files.read(desk, '/data/output'), text('new'));
    assert.deepEqual(await files.read(desk, kept), text('prior'));
    t.diagnostic(JSON.stringify({ result, staged, kept }));
    assert.ok(staged && typeof result === 'string' && result.includes(kept));
    if (fault.endsWith('cleanup')) assert.ok(!result.includes(staged));
    if (fault === 'lost rename reply') assert.match(result, /No rename reply/);
    if (fault === 'failed cleanup') assert.match(result, /Cannot finish cleanup/);
  });
}
