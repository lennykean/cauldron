// Removing a container while another container still holds one of its files open.
// These cases run in Node (machine.test.ts) and in Chromium (chromium/run.ts).
import type { Case } from './cases.ts';
import { type Container, encode, expect, expectEqual, programOf, type Sandbox, until, volume } from './sandbox.ts';

const ownFiles = async (sandbox: Sandbox, container: Container): Promise<string[]> =>
  (await sandbox.listFiles())
    .filter((name) => name.includes(container.spec.id))
    .map((name) => name.replace(container.spec.id, 'X'));

const waitGone = (sandbox: Sandbox, container: Container): Promise<boolean> =>
  until(async () => (await ownFiles(sandbox, container)).length === 0, `files of ${container.spec.id} to be deleted`, 10);

async function startPair(sandbox: Sandbox, mode: 'take' | 'take-write' = 'take') {
  const mounts = { mounts: [volume('shared', '/shared')] };
  const [giver, taker] = [await sandbox.container(undefined, mounts), await sandbox.container(undefined, mounts)];
  const giving = await giver.start(['/bin/sockets', 'give', '/shared/socket']);
  await giving.shows('ready');
  const handle = await sandbox.machine.start({ ...taker.spec, program: programOf(['/bin/sockets', mode, '/shared/socket'], { input: true }) });
  let text = '';
  const follow = async () => { for (let out; (out = await handle.output()); ) text += new TextDecoder().decode(out.data); };
  let reading = follow();
  await until(() => text.includes('taken'), `taken in ${text}`);
  expectEqual((await giving.result()).code, 0, 'give');
  const show = (what: string) => until(() => text.includes(what), `"${what}" in ${text}`);
  const type = () => handle.input(encode('.'));
  const again = () => { text = ''; reading = reading.catch(() => {}).then(follow); };
  const finish = async () => { await reading; return (await handle.exit()).code; };
  const abandon = () => { reading.catch(() => {}); };
  return { giver, taker, handle, show, type, again, finish, abandon };
}

export const passedFilesCases: Record<string, Case> = {
  'passed files: remove while another container reads': {
    disk: {},
    seconds: 60,
    async run(sandbox) {
      const p = await startPair(sandbox, 'take');
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.json']);
      await p.giver.remove();
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.removed']);
      await p.type();
      await p.show('used');
      await p.type();
      expectEqual(await p.finish(), 0, 'take');
      await waitGone(sandbox, p.giver);
      await p.taker.remove();
    },
  },

  'passed files: remove while another container writes': {
    disk: {},
    seconds: 60,
    async run(sandbox) {
      const p = await startPair(sandbox, 'take-write');
      await p.giver.remove();
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.removed']);
      await p.type();
      await p.show('used');
      await p.type();
      expectEqual(await p.finish(), 0, 'take-write');
      await waitGone(sandbox, p.giver);
      await p.taker.remove();
    },
  },

  'passed files: new container directly after deferred remove': {
    disk: {},
    seconds: 60,
    async run(sandbox) {
      const p = await startPair(sandbox, 'take');
      await p.giver.remove();
      await p.type();
      await p.show('used');
      const stranger = await sandbox.container();
      const guarding = await stranger.start(['/bin/sockets', 'guard'], { input: true });
      await guarding.shows('ready');
      await p.type();
      await p.show('Connection refused');
      expectEqual(await p.finish(), 0, 'take');
      await waitGone(sandbox, p.giver);
      await guarding.type('.');
      expectEqual((await guarding.result()).code, 0, 'guard');
      await stranger.remove();
      await p.taker.remove();
    },
  },

  'passed files: going back to before the removal': {
    disk: {},
    seconds: 90,
    async run(sandbox) {
      const p = await startPair(sandbox, 'take');
      const moment = await sandbox.machine.save();
      await p.giver.remove();
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.removed']);
      await sandbox.machine.restore(moment.id);
      p.abandon();
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.json']);
      const again = await p.giver.start(['/bin/sockets', 'guard'], { input: true });
      await again.shows('ready');
      await again.type('.');
      expectEqual((await again.result()).code, 0, 'restored giver');
      await sandbox.machine.sync();
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.json']);
      await sandbox.machine.forget(moment.id);
    },
  },

  'passed files: going back to after the removal and removing the user': {
    disk: {},
    seconds: 90,
    async run(sandbox) {
      const p = await startPair(sandbox, 'take');
      await p.giver.remove();
      const moment = await sandbox.machine.save();
      await p.type();
      await p.show('used');
      await p.type();
      await p.show('Connection refused');
      await waitGone(sandbox, p.giver);
      await sandbox.machine.restore(moment.id);
      p.abandon();
      // The disk deletes them one after the other, so for a moment only some of them are left.
      await until(async () => {
        const afterRestore = await ownFiles(sandbox, p.giver);
        return afterRestore.length === 0 || JSON.stringify(afterRestore) === JSON.stringify(['container-X.data', 'container-X.index', 'container-X.removed']);
      }, 'only all files or none after restore', 10);
      await sandbox.machine.forget(moment.id);
      await p.taker.remove();
      await waitGone(sandbox, p.giver);
    },
  },

  'passed files: closing the machine while files wait': {
    disk: {},
    seconds: 60,
    async run(sandbox) {
      const keeper = await sandbox.container();
      const kept = await keeper.start(['/bin/sockets', 'guard'], { input: true });
      await kept.shows('ready');
      await kept.type('.');
      expectEqual((await kept.result()).code, 0, 'keeper');

      const p = await startPair(sandbox, 'take');
      await p.giver.remove();
      expectEqual(await ownFiles(sandbox, p.giver), ['container-X.data', 'container-X.index', 'container-X.removed']);

      // Simulate closing the tab while giver's store is still open in taker.
      p.abandon();
      await sandbox.restart();
      expectEqual(await ownFiles(sandbox, p.giver), [], 'tidy removes waiting deleted container');
      expect((await ownFiles(sandbox, keeper)).includes('container-X.index'), 'un-removed container stays intact');
      expect((await ownFiles(sandbox, p.taker)).includes('container-X.index'), 'taker stays intact');
    },
  },
};
