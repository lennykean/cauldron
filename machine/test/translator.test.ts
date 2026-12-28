// The workers that translate code for all containers, with the real translator from cpu/ and real code.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { platform } from '../src/platform-node.ts';
import { Caller } from '../src/rpc.ts';
import type { FileCode, Job, Translated } from '../src/translations.ts';
import type { PacksStart } from '../src/packs-worker.ts';

const isBuilt = existsSync(fileURLToPath(platform.wasmFile('translator')));
const ARM64 = 183;
const START = 0x40_0000;

/** Code in shared memory, as the kernel thread gives it. */
function assemble(...instructions: number[]): Uint8Array {
  const code = new Uint8Array(new SharedArrayBuffer(4 * instructions.length));
  new Uint32Array(code.buffer).set(instructions);
  return code;
}

test('translates code that is not in a program', { skip: !isBuilt && 'needs cpu/dist/translator.wasm' }, async (t) => {
  const worker = platform.startWorker('packs-worker');
  t.after(() => worker.terminate());
  worker.post({ base: platform.base } satisfies PacksStart);
  const caller = new Caller(worker);
  worker.onError((error) => caller.fail(error));
  const file: FileCode = { machine: ARM64, identity: '1,2,3,4', path: '/bin/it', start: START, length: 4096, offset: 0, memoryMode: 0 };
  const translate = (job: Partial<Job>) => caller.call<Translated | null>('translate', {
    file, always: 0, targets: Uint32Array.of(START), code: new Uint8Array(),
    seen: Uint32Array.of(START, START + 12, START + 16), ...job,
  });

  // add x0, x0, #1; subs x1, x1, #1; b.ne START; ret; and a function behind it: mov x0, #7; ret
  const code = assemble(0x91000400, 0xf1000421, 0x54ffffc1, 0xd65f03c0, 0xd28000e0, 0xd65f03c0);
  const both = (await translate({ code, targets: Uint32Array.of(START, START + 16) }))!;
  assert.deepEqual([...both.regions], [START, START + 16]);
  assert.ok(both.module instanceof WebAssembly.Module);
  assert.ok(both.bytes > 100);
  // What is behind the branch is a part of the first region, and only gets its own if somebody insists.
  const inside = Uint32Array.of(START, START + 12);
  assert.deepEqual([...(await translate({ code, targets: inside }))!.regions], [START]);
  assert.deepEqual([...(await translate({ code, targets: inside, always: 2 }))!.regions], [...inside]);
  // cbz x0, START + 8; ret; mov x0, #7; ret. A region ends where no program has been.
  const branch = assemble(0xb4000040, 0xd65f03c0, 0xd28000e0, 0xd65f03c0);
  const targets = Uint32Array.of(START, START + 8);
  assert.deepEqual([...(await translate({ code: branch, targets, seen: targets }))!.regions], [START]);
  assert.deepEqual([...(await translate({ code: branch, targets, seen: Uint32Array.of(START) }))!.regions], [...targets]);
  assert.equal(await translate({ code, targets: Uint32Array.of(START + 4096) }), null, 'there is no code');
  // The translator can go, and comes back.
  await caller.call('rest');
  assert.deepEqual([...(await translate({ code, targets: inside }))!.regions], [START]);
});
