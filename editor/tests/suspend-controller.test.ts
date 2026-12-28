import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Cauldron } from '../../core/web/cauldron.ts';
import { SuspendController } from '../web/suspend-controller.ts';
import type { Message, WindowState } from '../web/windows.ts';

test('a Stop after the standalone warning but before folder ownership requires Start', { timeout: 5000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-resume-'));
  const { port1, port2 } = new MessageChannel();
  const channels: BroadcastChannel[] = [];
  const Native = BroadcastChannel;
  // The settings watcher normally lives as long as the page.
  globalThis.BroadcastChannel = class extends Native {
    constructor(name: string) {
      super(name);
      channels.push(this);
    }
  };
  t.after(() => {
    globalThis.BroadcastChannel = Native;
    for (const channel of channels) channel.close();
    port1.close();
    port2.close();
    rmSync(folder, { recursive: true, force: true });
  });

  writeFileSync(join(folder, 'engine-0'), 'untouched');
  const choices: unknown[] = [];
  const final = Promise.withResolvers<WindowState>();
  port2.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === 'manage') port2.postMessage({ type: 'initialize' } satisfies Message);
    if (data.type !== 'state') return;
    const { state } = data;
    if (state.phase === 'starting' || state.phase === 'resuming') return;
    if (choices.length) return final.resolve(state);
    choices.push(state.filesOnly);
    port2.postMessage({ type: 'resume', actionId: state.actionId! } satisfies Message);
  };
  new SuspendController({ folder, parts: 'machine' }, port1, (options) => {
    choices.push(options.filesOnly);
    writeFileSync(join(folder, 'stopped'), '1');
    return { cauldron: Cauldron.open(options), close() {}, receive() {} };
  });

  assert.equal((await final.promise).phase, 'stopped');
  assert.deepEqual(choices, ['none', 'none']);
  assert.deepEqual(readdirSync(folder).sort(), ['engine-0', 'stopped']);
});
