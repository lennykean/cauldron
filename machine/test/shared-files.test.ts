// Mounts of single files by their names, and mounts whose files belong to whoever looks. Cauldron's own
// files come into containers like this: node --test test/shared-files.test.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { startOnDisk } from '../cli/disk.ts';
import { imagesFolder } from '../cli/images.ts';
import type { Bytes, Mount } from '../src/types.ts';
import { Container } from './sandbox.ts';
import { spec, volume } from './storage/rig.ts';

const archive = join(imagesFolder() ?? '', 'alpine.tar');
const hasEmulator = existsSync(new URL('../../cpu/dist/emulator.wasm', import.meta.url));
const skip = !(hasEmulator && existsSync(archive)) && 'needs the emulator and alpine';

const shared = (target: string, subpath: string, options = {}): Mount =>
  volume('.host', target, { subpath, copy: false, fakeOwner: true, ...options });
const file = (target: string, subpath: string, options = {}): Mount => shared(target, subpath, { file: true, ...options });

const text = (stream: Bytes): Promise<string> => new Response(stream as BodyInit).text();

/** Starts containers, and returns functions that run a script in them and return everything it writes. */
async function prepare(t: TestContext) {
  const machine = await startOnDisk({ onLog: (line) => t.diagnostic(line) });
  t.after(() => machine.stop());
  const start = async (id: string, mounts: Mount[]) => {
    const container = new Container(machine, { ...spec(id.repeat(64), '', mounts), shmSize: 1 << 20 });
    await machine.createFrom(container.spec, archive);
    await container.start(['sh', '-c', 'while :; do sleep 100; done']);
    return Object.assign(
      async (script: string, user = '') => (await container.exec(['sh', '-c', `exec 2>&1; ${script}`], { user })).result().then(({ stdout }) => stdout),
      { place: { container: container.spec.id } },
    );
  };
  // Somebody has to create the folder. The engine does it for Cauldron's own files.
  const host = await start('c', [volume('.host', '/host', { copy: false })]);
  await host('mkdir -m 700 /host/root /host/root/.ssh; echo key > /host/root/.ssh/id; chmod 600 /host/root/.ssh/id');
  return { machine, start, host };
}

test('a mounted name shows whatever file has it now', { skip, timeout: 60_000 }, async (t) => {
  const { machine, start, host } = await prepare(t);
  const mounts = [file('/root/.npmrc', 'root/.npmrc'), file('/root/.config/tool', 'root/tool')];
  const [a, b] = [await start('a', mounts), await start('b', mounts)];

  // There is none yet.
  assert.equal(await a('ls -A /root /root/.config; cat /root/.npmrc'),
    "/root:\n.config\n\n/root/.config:\ncat: can't open '/root/.npmrc': No such file or directory\n");
  assert.deepEqual((await machine.listFiles(a.place, '/root')).map(({ name }) => name), ['.config']);
  assert.equal(await machine.stat(a.place, '/root/.npmrc'), null);

  // Whoever writes it, writes it for all.
  assert.equal(await a('echo one > /root/.npmrc; ls -A /root'), '.config\n.npmrc\n');
  assert.equal(await b('cat /root/.npmrc'), 'one\n');
  assert.equal(await host('cat /host/root/.npmrc; ls -A /host/root'), 'one\n.npmrc\n.ssh\n');

  // Most programs write another file and give it the name.
  const replace = (name: string, content: string) => `echo ${content} > ${name}.new; chmod 600 ${name}.new; mv ${name}.new ${name}`;
  assert.equal(await a(`${replace('/root/.npmrc', 'two')}; ls -A /root; stat -c %a /root/.npmrc`), '.config\n.npmrc\n600\n');
  assert.equal(await b('cat /root/.npmrc; sed -i s/two/three/ /root/.npmrc; ls -A /root'), 'two\n.config\n.npmrc\n');
  assert.equal(await host('cat /host/root/.npmrc; ls -A /host/root'), 'three\n.npmrc\n.ssh\n');
  await host(replace('/host/root/.npmrc', 'four'));
  assert.equal(await a('cat /root/.npmrc'), 'four\n');

  // The editor goes the same way.
  await machine.writeFile(b.place, '/root/.npmrc', new Blob(['five\n']).stream() as Bytes, { uid: 0, gid: 0 });
  assert.equal(await a('cat /root/.npmrc'), 'five\n');
  assert.match(await text(await machine.readFiles(a.place, '/root/.npmrc', 'x')), /five\n/);

  // Whoever follows the files of a container is told the folders where the container has these names.
  const news = (await machine.followFiles(a.place)).getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await news.read()).value)).paths.sort();
  assert.deepEqual(await next(), []);
  await host('echo six > /host/root/.npmrc; echo more > /host/root/.ssh/more; rm /host/root/.ssh/more');
  assert.deepEqual(await next(), ['/root', '/root/.config']);
  await news.cancel();

  // It can also go away.
  assert.equal(await a('mv /root/.npmrc /root/old; ls -A /root'), '.config\nold\n');
  assert.equal(await b('ls -A /root; rm /root/.npmrc'), ".config\nrm: can't remove '/root/.npmrc': No such file or directory\n");
  assert.equal(await a('mv /root/old /root/.npmrc; rm /root/.npmrc; ls -A /root'), '.config\n');
  assert.equal(await host('ls -A /host/root'), '.ssh\n');
});

test('a mounted name leads to nothing else', { skip, timeout: 60_000 }, async (t) => {
  const { machine, start, host } = await prepare(t);
  const a = await start('a', [file('/root/name', 'root/name'), file('/root/fixed', 'root/fixed', { readOnly: true })]);
  assert.equal(await a('mkdir /root/name; ln -s /etc /root/name; ls -A /root'),
    "mkdir: can't create directory '/root/name': Operation not permitted\nln: /root/name: Operation not permitted\n");
  await a('echo mine > /root/name');
  assert.equal(await a('cd /root/name; cat /root/name/../.ssh/id'),
    "sh: cd: line 0: can't cd to /root/name: Not a directory\ncat: can't open '/root/name/../.ssh/id': Not a directory\n");
  // Whatever somebody else puts there.
  await host('rm /host/root/name; ln -s .ssh/id /host/root/name');
  assert.equal(await a('cat /root/name'), "cat: can't open '/root/name': Symbolic link loop\n");
  await host('rm /host/root/name; mkdir /host/root/name');
  assert.equal(await a('cat /root/name'), "cat: can't open '/root/name': Permission denied\n");
  assert.deepEqual(await machine.listFiles(a.place, '/root'), []);
  await assert.rejects(start('b', [file('/root/name', 'root/one'), file('/root/name', 'root/two')]), /busy/);
  assert.equal(await host('ls -A /host/root'), '.ssh\nname\n');
  assert.equal(await a('echo x > /root/fixed; echo x > /root/new; mv /root/new /root/fixed; ls -A /root/fixed'),
    "sh: line 0: can't create /root/fixed: Read-only file system\nmv: can't rename '/root/new': Read-only file system\nls: /root/fixed: No such file or directory\n");
});

test('the files of a mount can belong to whoever looks', { skip, timeout: 60_000 }, async (t) => {
  const { start, host } = await prepare(t);
  // The user of an image has a home, but nothing in it yet.
  const a = await start('a', [shared('/home/keys', 'root/.ssh'), file('/home/guest/.config/tool/settings', 'root/settings')]);
  const owners = 'stat -c "%u:%g %a %n" /home/keys /home/keys/*';
  assert.equal(await a(owners, '1000:1000'), '1000:1000 700 /home/keys\n1000:1000 600 /home/keys/id\n');
  assert.equal(await a(owners, '7'), '7:0 700 /home/keys\n7:0 600 /home/keys/id\n');
  assert.equal(await a(`cat /home/keys/id; echo new > /home/keys/new; chmod 600 /home/keys/new; chown 1000:1000 /home/keys/new; ${owners}`, '1000:1000'),
    'key\n1000:1000 700 /home/keys\n1000:1000 600 /home/keys/id\n1000:1000 600 /home/keys/new\n');
  assert.equal(await a('chown 0 /home/keys/new', '1000:1000'), 'chown: /home/keys/new: Operation not permitted\n');
  assert.equal(await a('chown 7:7 /home/keys/new; cat /home/keys/new; stat -c %u /home/keys/new'), 'new\n0\n');
  assert.equal(await host('stat -c "%u:%g %a" /host/root/.ssh/new'), '7:7 600\n');
});

const RAW = { copy: false, fakeOwner: false };
const FAKE = { copy: false, fakeOwner: true };

test('files already given to another user belong to whoever looks, and modes stay intact', { skip, timeout: 60_000 }, async (t) => {
  const { start } = await prepare(t);
  // Simulates a project volume from an earlier version whose files were chowned to 1000:1000.
  const raw = await start('a', [volume('project', '/work', RAW)]);
  await raw('echo old > /work/old; echo key > /work/id_ed25519; chmod 600 /work/id_ed25519; echo loose > /work/loose; chmod 644 /work/loose; chown -R 1000:1000 /work');
  assert.equal(await raw('stat -c "%u:%g %a" /work/old /work/id_ed25519 /work/loose'), '1000:1000 644\n1000:1000 600\n1000:1000 644\n');

  const work = await start('b', [volume('project', '/work', FAKE)]);
  // Root, user 1000, and user 1001 all see themselves as owner while mode bits stay unchanged.
  assert.equal(await work('stat -c "%u:%g %a" /work/old /work/id_ed25519 /work/loose'), '0:0 644\n0:0 600\n0:0 644\n');
  assert.equal(await work('stat -c "%u:%g %a" /work/old /work/id_ed25519 /work/loose', '1000:1000'), '1000:1000 644\n1000:1000 600\n1000:1000 644\n');
  assert.equal(await work('stat -c "%u:%g %a" /work/old /work/id_ed25519 /work/loose', '1001:1001'), '1001:1001 644\n1001:1001 600\n1001:1001 644\n');
  // Each user can write and edit what the other created, and chown -R in a setup command leaves root owning its view.
  assert.equal(await work('echo by-node > /work/from-node && echo more >> /work/old && cat /work/old', '1000:1000'), 'old\nmore\n');
  assert.equal(await work('echo by-root >> /work/from-node && chown -R 1000:1000 /work && stat -c "%u:%g" /work /work/from-node && cat /work/from-node'), '0:0\n0:0\nby-node\nby-root\n');
  assert.equal(await work('echo by-1001 >> /work/from-node && cat /work/from-node', '1001:1001'), 'by-node\nby-root\nby-1001\n');
});

test('stat owner and mode bits match what the kernel allows for every user', { skip, timeout: 120_000 }, async (t) => {
  const { start } = await prepare(t);
  const raw = await start('a', [volume('project', '/work', RAW)]);
  const modes = ['600', '644', '664', '444', '400', '200', '755', '060', '006', '000'];
  await raw(`for o in 0 1000 33; do for m in ${modes.join(' ')}; do echo x > /work/$o-$m; chown $o:$o /work/$o-$m; chmod $m /work/$o-$m; done; done; chown 1000:1000 /work`);
  const work = await start('b', [volume('project', '/work', FAKE)]);
  for (const user of ['1000:1000', '1001:1001', '33:33']) {
    const answer = await work(`cd /work; for f in *-*; do m=$(stat -c %a $f); o=$(stat -c %u $f); r=n; w=n; cat $f >/dev/null 2>&1 && r=y; (echo y >> $f) 2>/dev/null && w=y; echo "$f $o $m $r$w"; done`, user);
    const lines = answer.trim().split('\n');
    assert.equal(lines.length, 3 * modes.length, answer);
    for (const line of lines) {
      const [, owner, mode, got] = line.split(' ') as [string, string, string, string];
      const own = Number.parseInt(mode.padStart(3, '0')[0]!, 8);
      assert.equal(owner, user.split(':')[0], line);
      assert.equal(got, `${own & 4 ? 'y' : 'n'}${own & 2 ? 'y' : 'n'}`, line);
    }
  }
});

test('tools that keep owners store them on disk while everyone can still work', { skip, timeout: 120_000 }, async (t) => {
  const { start } = await prepare(t);
  const raw = await start('a', [volume('project', '/work', RAW)]);
  const work = await start('b', [volume('project', '/work', FAKE)]);
  const made = await work('mkdir -p /tmp/src/d; echo a > /tmp/src/d/a; chown -R 33:33 /tmp/src; chmod 640 /tmp/src/d/a; tar -C /tmp/src -cf /tmp/src.tar .; mkdir /work/t /work/c; tar -C /work/t -xpf /tmp/src.tar; echo tar $?; cp -a /tmp/src/. /work/c/; echo cp $?; stat -c "%u:%g %a" /work/t/d/a /work/c/d/a');
  assert.equal(made, 'tar 0\ncp 0\n0:0 640\n0:0 640\n');
  // Real owners from tar and cp -a are stored on disk.
  assert.equal(await raw('stat -c "%u:%g %a" /work/t/d/a /work/c/d/a'), '33:33 640\n33:33 640\n');
  const other = await work('cd /work; echo b >> t/d/a; echo write $?; chmod 600 t/d/a; echo chmod $?; touch -d "2020-01-01" t/d/a; echo touch $?; mv c/d/a c/d/b; echo mv $?; rm -r t; echo rm $?; mkdir s; chmod 1777 s; echo x > s/x', '1000:1000');
  assert.equal(other, 'write 0\nchmod 0\ntouch 0\nmv 0\nrm 0\n');
  assert.equal(await work('rm /work/s/x; echo $?', '1001:1001'), '0\n');
  assert.equal(await work('chown 33 /work/c/d/b 2>&1; echo $?', '1000:1000'), 'chown: /work/c/d/b: Operation not permitted\n1\n');
});

test('files made in the new version keep their real owner for an older version without fakeOwner', { skip, timeout: 60_000 }, async (t) => {
  const { start } = await prepare(t);
  const old = await start('a', [volume('project', '/work', RAW)]);
  await old('echo one > /work/before; chown -R 1000:1000 /work');
  const now = await start('b', [volume('project', '/work', FAKE)]);
  await now('cd /work; mkdir src; echo two > src/new; echo changed >> before; echo k > secret; chmod 600 secret', '1000:1000');
  assert.equal(
    await old('cd /work; stat -c "%u:%g %a %n" . before src src/new secret', '1000:1000'),
    '1000:1000 755 .\n1000:1000 644 before\n1000:1000 755 src\n1000:1000 644 src/new\n1000:1000 600 secret\n',
  );
  const back = await old('cd /work; for f in before src/new secret; do (echo more >> $f) 2>/dev/null && echo "$f ok" || echo "$f REFUSED"; done; touch src/x && echo "touch ok"; cat secret', '1000:1000');
  assert.equal(back, 'before ok\nsrc/new ok\nsecret ok\ntouch ok\nk\nmore\n');
});
