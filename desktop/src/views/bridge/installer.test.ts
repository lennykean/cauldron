import assert from 'node:assert/strict';
import test from 'node:test';
import type { BridgeTarget, Questions } from '../../protocol.ts';
import { bridgeInstaller } from './installer-state.ts';

type Answer = Questions['bridgeInstaller']['answer'];
const targets: BridgeTarget[] = ['macos', 'windows-x64', 'linux-x64', 'linux-arm64'];

test('opening setup and switching platform never download a file', async () => {
  const calls: Questions['bridgeInstaller']['with'][] = [];
  const setup = bridgeInstaller(async request => {
    calls.push(request);
    return { targets, preferred: 'linux-arm64', result: request.download && 'downloaded' };
  });
  await setup.load();
  assert.equal(setup.state.get().target, 'linux-arm64');
  setup.select('windows-x64');
  assert.deepEqual(calls, [{}]);
  assert.equal(await setup.download(), false, 'a Windows installer must not change a Linux command');
  assert.deepEqual(calls, [{}, { download: 'windows-x64' }]);
  assert.equal(setup.state.get().phase, 'requested');
  setup.select('linux-arm64');
  assert.equal(setup.state.get().phase, 'ready');
  assert.equal(await setup.download(), true, 'use the installed path after a local download request');
  assert.deepEqual(calls.at(-1), { download: 'linux-arm64' });
});

test('an unknown or unavailable platform needs an explicit choice', async () => {
  for (const preferred of [undefined, 'macos'] as const) {
    let downloads = 0;
    const setup = bridgeInstaller(async ({ download }) => {
      if (download) downloads++;
      return { targets: ['linux-x64'], preferred, result: download && 'downloaded' };
    });
    await setup.load();
    setup.select('macos');
    assert.equal(setup.state.get().target, undefined);
    assert.equal(await setup.download(), false);
    assert.equal(downloads, 0);
    setup.select('linux-x64');
    assert.equal(await setup.download(), false);
    assert.equal(downloads, 1);
  }
});

test('missing installer lists can be retried without a download', async () => {
  const answers: (Answer | undefined)[] = [undefined, { targets: [] }, { targets, preferred: 'macos' }];
  const setup = bridgeInstaller(async () => answers.shift());
  for (let i = 0; i < 2; i++) {
    await setup.load();
    assert.equal(setup.state.get().phase, 'unavailable');
    assert.equal(await setup.download(), false);
  }
  await setup.load();
  assert.equal(setup.state.get().target, 'macos');
  assert.equal(setup.state.get().phase, 'ready');
});

test('an in-flight request locks platform and ignores a second click or load', async () => {
  let calls = 0;
  const pending = Promise.withResolvers<Answer>();
  const setup = bridgeInstaller(async ({ download }) => {
    calls++;
    return download ? pending.promise : { targets, preferred: 'windows-x64' };
  });
  await setup.load();
  const download = setup.download();
  assert.equal(setup.state.get().phase, 'requesting');
  setup.select('macos');
  await setup.download();
  await setup.load();
  assert.equal(calls, 2);
  assert.equal(setup.state.get().target, 'windows-x64');
  pending.resolve({ targets, result: 'downloaded' });
  assert.equal(await download, true);
});

test('download failures keep the selected platform and clear on retry', async () => {
  let tries = 0;
  const setup = bridgeInstaller(async ({ download }) => {
    if (!download) return { targets, preferred: 'linux-x64' };
    if (++tries === 1) throw new Error('request failed');
    if (tries === 2) return undefined;
    if (tries === 3) return { targets: [], result: 'failed' };
    return { targets, result: 'downloaded' };
  });
  await setup.load();
  for (let i = 0; i < 3; i++) {
    assert.equal(await setup.download(), false);
    assert.equal(setup.state.get().phase, 'failed');
    assert.equal(setup.state.get().target, 'linux-x64');
    assert.deepEqual(setup.state.get().targets, targets);
  }
  assert.equal(await setup.download(), true);
  assert.equal(setup.state.get().phase, 'requested');
});
