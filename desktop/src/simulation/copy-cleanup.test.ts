// A transfer can fail after something has been written to the temporary name.
// The simulated machine lets a second writer move its only copy there.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startKit } from './test-kit.ts';

const text = (value: string) => new TextEncoder().encode(value);
const source = { volume: 'source' }, target = { volume: 'target' };

for (const change of ['before verification', 'failed write', 'lost reply', 'after comparison', 'cannot restore', 'before install']) {
  test('cleaning up an incomplete copy, ' + change, async t => {
    const kit = await startKit(t);
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
    await files.write(source, '/input', text('keep'));
    await files.write(target, '/previous', text('old'));
    await files.write(target, '/separate', text('incoming'));

    let stage = '';
    const write = runtime.writeFiles.bind(runtime);
    runtime.writeFiles = async (...args) => {
      await write(...args);
      const entry = (await files.list(target, '/')).find(item => item.name.startsWith('.cauldron-'));
      assert.ok(entry);
      stage = '/' + entry.name;
      if (change === 'before verification' || change === 'failed write') await files.move(target, '/separate', stage);
      if (change !== 'before verification' && change !== 'before install') throw new Error('No reply from writer');
    };
    const stat = runtime.stat.bind(runtime);
    let stageStatCount = 0;
    runtime.stat = async (place, path) => {
      const info = await stat(place, path);
      if (stage && path === stage && (change === 'after comparison' || change === 'cannot restore') && ++stageStatCount === 1) {
        await files.move(target, '/separate', stage);
      }
      return info;
    };
    const read = runtime.readFiles.bind(runtime);
    let previousReads = 0;
    runtime.readFiles = async (place, path, name) => {
      if (change === 'before install' && path === '/previous' && ++previousReads === 2) {
        // Right before install compares /previous, both /previous and the staged copy change.
        await files.write(target, '/previous', text('newer'));
        await files.move(target, '/separate', stage);
      }
      const archive = await read(place, path, name);
      if (change === 'cannot restore' && path.startsWith('/.cauldron-') && path !== stage) {
        // A third file is at the earlier name when retire's comparison fails.
        await files.write(target, stage, text('later'));
      }
      return archive;
    };
    let message = '';
    try {
      await files.copy(source, '/input', target, '/previous', { overwrite: true });
    } catch (error) {
      message = String(error);
    }
    // Reading the results must not start another write.
    runtime.readFiles = read;
    runtime.stat = stat;
    runtime.writeFiles = write;
    assert.ok(stage);
    const expected = change === 'before verification'
      ? /Incomplete copy/
      : change === 'before install'
        ? /\/previous changed/
        : /No reply from writer/;
    assert.match(message, expected);
    assert.ok((message.match(/Check \//g) ?? []).length <= 1, 'at most one Check sentence: ' + message);
    assert.deepEqual(await files.read(source, '/input'), text('keep'));
    assert.deepEqual(await files.read(target, '/previous'), text(change === 'before install' ? 'newer' : 'old'));
    const names = (await files.list(target, '/')).map(item => '/' + item.name).sort();
    const values = await Promise.all(names.map(async name => new TextDecoder().decode(await files.read(target, name))));
    t.diagnostic(JSON.stringify({ message, names, values }));
    if (change === 'lost reply') {
      assert.deepEqual(names, ['/previous', '/separate']);
    } else {
      const recovery = names[values.indexOf('incoming')];
      assert.ok(recovery && recovery !== '/separate', 'where did the new file go?');
      assert.ok(message.includes(recovery), 'the person needs the actual remaining name');
      if (change === 'cannot restore') {
        assert.deepEqual(await files.read(target, stage), text('later'));
        assert.ok(message.includes(stage), 'the person also needs the path of the third file');
      }
    }
  });
}

for (const lost of [512, 1024, 0]) {
  test(lost ? 'a copy cannot rely on an archive missing its last ' + lost + ' bytes' : 'a read can fail just after the end blocks', async t => {
    const kit = await startKit(t);
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
    // The tail of the last file could itself be two blocks of zeros.
    await files.write(source, '/input', new Uint8Array(1024));
    await files.write(target, '/previous', text('old'));
    const read = runtime.readFiles.bind(runtime);
    runtime.readFiles = async (place, path, name) => {
      const bytes = await read(place, path, name);
      if (path !== '/input') return bytes;
      const tar = await new Response(bytes as BodyInit).blob();
      if (lost) return tar.slice(0, -lost).stream();
      return tar.stream().pipeThrough(new TransformStream({
        flush() {
          throw new Error('The archive could not be read to the end');
        },
      }));
    };
    await assert.rejects(files.copy(source, '/input', target, '/previous', { overwrite: true }), /archive/i);
    runtime.readFiles = read;
    assert.deepEqual(await files.read(source, '/input'), new Uint8Array(1024));
    assert.deepEqual(await files.read(target, '/previous'), text('old'));
    assert.deepEqual((await files.list(target, '/')).map(item => '/' + item.name), ['/previous']);
  });
}

test('an ordinary read failure mid-folder leaves no temporary folder behind', async t => {
  const kit = await startKit(t);
  const { files } = kit.cauldron;
  const { runtime } = kit.machine;
  for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
  await files.createFolder(source, '/tree');
  await files.write(source, '/tree/one', text('first'));
  await files.write(source, '/tree/two', text('second'));
  await files.write(target, '/previous', text('old'));

  const read = runtime.readFiles.bind(runtime);
  runtime.readFiles = async (place, path, name) => {
    const stream = await read(place, path, name);
    if (path !== '/tree') return stream;
    const raw = new Uint8Array(await new Response(stream as BodyInit).arrayBuffer());
    return new ReadableStream({
      start(controller) {
        controller.enqueue(raw.subarray(0, 1024));
        controller.error(new Error('Read broke off mid-folder'));
      },
    });
  };
  let message = '';
  try {
    await files.copy(source, '/tree', target, '/previous', { overwrite: true });
  } catch (error) {
    message = String(error);
  }
  runtime.readFiles = read;
  assert.match(message, /Read broke off mid-folder/);
  assert.doesNotMatch(message, /Check \//, 'clean rollback must not mention a leftover staged path');
  assert.deepEqual((await files.list(target, '/')).map(item => '/' + item.name), ['/previous']);
  assert.deepEqual(await files.read(target, '/previous'), text('old'));
});

test('a full disk names the leftover temporary folder if a second writer wrote there, and names the copied file when cleaned up', async t => {
  for (const withWriter of [true, false]) {
    const kit = await startKit(t);
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
    await files.createFolder(source, '/tree');
    await files.write(source, '/tree/data.bin', text('payload'));
    await files.write(target, '/previous', text('old'));

    let stage = '';
    const write = runtime.writeFiles.bind(runtime);
    runtime.writeFiles = async (place, path, archive, options) => {
      if (options?.rollback) {
        // Read only the first chunk (mid-stream ENOSPC before archive ends, so `sent` stays None).
        const reader = archive.getReader();
        const { value } = await reader.read();
        await reader.cancel();
        assert.ok(value);
        const name = new TextDecoder().decode(value.subarray(0, 100)).split('\0')[0]!.replace(/^\.\//, '').split('/')[0];
        assert.ok(name?.startsWith('.cauldron-'), `expected staged entry in header, got ${name}`);
        stage = '/' + name;
        if (withWriter) {
          await files.createFolder(target, stage);
          await files.write(target, `${stage}/separate`, text('incoming'));
        }
        throw new Error(`write ${stage}/data.bin: no space left on device`);
      }
      return write(place, path, archive, options);
    };
    let message = '';
    try {
      await files.copy(source, '/tree', target, '/previous', { overwrite: true });
    } catch (error) {
      message = String(error);
    }
    runtime.writeFiles = write;
    assert.ok(stage);
    assert.match(message, /no space left on device/);
    if (withWriter) {
      assert.ok(message.includes(`Check ${stage} too`), `expected Check sentence in: ${message}`);
      assert.deepEqual(await files.read(target, `${stage}/separate`), text('incoming'));
    } else {
      assert.doesNotMatch(message, /\.cauldron-/, `cleaned copy must not name temp path: ${message}`);
      assert.ok(message.includes('/tree/data.bin'), `expected copied file name in: ${message}`);
      assert.doesNotMatch(message, /Check \//);
    }
  }
});

test('a read error right after replacing an entry names both the kept file and the destination', async t => {
  for (const kind of ['rename', 'copy', 'stream'] as const) {
    const kit = await startKit(t);
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
    await files.write(source, '/input', text('new'));
    await files.write(target, '/input', text('new'));
    await files.write(target, '/previous', text('old'));

    let exchangedFrom = '';
    const move = runtime.moveFile.bind(runtime);
    runtime.moveFile = async (place, from, to, how) => {
      await move(place, from, to, how);
      if (how === 'exchange') exchangedFrom = from;
    };
    const read = runtime.readFiles.bind(runtime);
    runtime.readFiles = async (place, path, name) => {
      if (exchangedFrom && path === exchangedFrom) {
        if (kind === 'stream') {
          return new ReadableStream({
            pull(controller) {
              controller.error(new Error('stream I/O error reading displaced entry'));
            },
          });
        }
        throw new Error('I/O error reading displaced entry');
      }
      return read(place, path, name);
    };

    let status = 0;
    let message = '';
    try {
      if (kind === 'rename') {
        await files.move(target, '/input', '/previous', { overwrite: true });
      } else {
        await files.copy(source, '/input', target, '/previous', { overwrite: true });
      }
    } catch (error: any) {
      status = error?.status ?? 0;
      message = String(error);
    } finally {
      runtime.moveFile = move;
      runtime.readFiles = read;
    }

    assert.ok(exchangedFrom, `${kind}: expected exchange to happen`);
    assert.equal(status, 409, `${kind}: expected 409 conflict, got ${status} (${message})`);
    assert.match(message, /I\/O error reading displaced entry/, `${kind}: cause must be preserved in: ${message}`);
    assert.ok(message.includes(`Check ${exchangedFrom} and /previous`), `${kind}: both paths must be named in: ${message}`);
    assert.deepEqual(await files.read(target, exchangedFrom), text('old'));
    assert.deepEqual(await files.read(target, '/previous'), text('new'));
  }
});

test('a target created by another writer before install returns 409 and leaves no temporary sibling', async t => {
  for (const kind of ['copy', 'cross-move', 'same-move', 'container-move'] as const) {
    const kit = await startKit(t);
    const { files } = kit.cauldron;
    const { runtime } = kit.machine;
    for (const { volume: Name } of [source, target]) await kit.docker.volumes.create({ Name });
    await files.write(source, '/input', text('keep'));
    await files.write(target, '/input', text('keep'));

    let dstPlace: { volume: string } | { container: string } = target;
    let srcPlace: { volume: string } | { container: string } = kind === 'same-move' ? target : source;
    if (kind === 'container-move') {
      for await (const _ of await kit.docker.images.pull('nginx:alpine'));
      const { Id: srcId } = await kit.docker.containers.create({ Image: 'nginx:alpine', name: 'src-c' });
      const { Id: dstId } = await kit.docker.containers.create({ Image: 'nginx:alpine', name: 'dst-c' });
      srcPlace = { container: srcId };
      dstPlace = { container: dstId };
      await files.write(srcPlace, '/tmp/input', text('keep'));
    }
    const fromPath = kind === 'container-move' ? '/tmp/input' : '/input';
    const toPath = kind === 'container-move' ? '/tmp/dest' : '/dest';
    const toDir = kind === 'container-move' ? '/tmp' : '/';

    let raced = false;
    const move = runtime.moveFile.bind(runtime);
    runtime.moveFile = async (place, from, to, how) => {
      if (!raced && how === 'refuse' && to === toPath) {
        raced = true;
        await files.write(dstPlace, toPath, text('other'));
      }
      return move(place, from, to, how);
    };
    const edit = runtime.editFiles.bind(runtime);
    runtime.editFiles = async (place, path, action) => {
      if (!raced && typeof action === 'object' && 'moveTo' in action && action.moveTo === toPath) {
        raced = true;
        await files.write(dstPlace, toPath, text('other'));
      }
      return edit(place, path, action);
    };

    let status = 0;
    let message = '';
    try {
      if (kind === 'same-move') {
        await files.move(target, fromPath, toPath, { overwrite: false });
      } else {
        await files.copy(srcPlace, fromPath, dstPlace, toPath, {
          overwrite: false,
          move: kind === 'cross-move' || kind === 'container-move',
        });
      }
    } catch (error: any) {
      status = error?.status ?? 0;
      message = String(error);
    } finally {
      runtime.moveFile = move;
      runtime.editFiles = edit;
    }

    assert.ok(raced, `${kind}: expected race before install`);
    assert.equal(status, 409, `${kind}: expected 409 conflict, got ${status} (${message})`);
    assert.deepEqual(await files.read(srcPlace, fromPath), text('keep'));
    assert.deepEqual(await files.read(dstPlace, toPath), text('other'));
    const names = (await files.list(dstPlace, toDir)).map(item => item.name);
    assert.ok(!names.some(name => name.startsWith('.cauldron-')), `${kind}: temporary sibling left behind: ${names.join(', ')}`);
  }
});
