import type { MachineProcess } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bubbles, containerRadius, phasesOf } from './bubbles.ts';

const MB = 2 ** 20;
const process = (pid: number, memory: number, parent = 0): MachineProcess => ({ container: 'web', pid, parent, name: 'nginx', command: 'nginx', user: 'root', state: 'sleeping', threads: 1, started: 0, cpu: 0, memory, listening: [] });
const shown = (processes: MachineProcess[]) => new Map(processes.map((each) => [String(each.pid), { process: each, cpu: 0 }]));

function settle(bubbles: Bubbles, radius: number): number {
  for (let frame = 1; frame < 2000; frame++) if (!bubbles.step(frame * 16, 16, radius)) return frame;
  throw new Error('It never comes to rest');
}

for (const processes of [[process(1, 8 * MB)], [process(1, 6 * MB), ...[2, 3, 4, 5].map((pid) => process(pid, 9 * MB, 1))], Array.from({ length: 40 }, (_, i) => process(i + 1, (3 + ((i * 17) % 90)) * MB))]) {
  test(`${processes.length} bubbles find their place in the ring, and then stand still`, () => {
    const bubbles = new Bubbles();
    const radius = containerRadius(processes, 0);
    bubbles.show(shown(processes), 0);
    assert.ok(settle(bubbles, radius) < 200);
    const all = [...bubbles.all.values()];
    for (const bubble of all) assert.ok(Math.hypot(bubble.x, bubble.y) + bubble.radius < radius, 'inside');
    const overlap = Math.max(0, ...all.flatMap((a, i) => all.slice(i + 1).map((b) => a.radius + b.radius - Math.hypot(a.x - b.x, a.y - b.y))));
    assert.ok(overlap < 1, `they overlap by ${overlap}`);
  });
}

test('the bubble of a process that has ended bursts', () => {
  const bubbles = new Bubbles();
  bubbles.show(shown([process(1, 8 * MB), process(2, 8 * MB, 1)]), 0);
  settle(bubbles, 40);
  bubbles.show(shown([process(1, 8 * MB)]), 100);
  assert.deepEqual([[...bubbles.all.keys()], bubbles.bursts.length], [['1'], 1]);
  assert.deepEqual(phasesOf(bubbles.bursts[0]!, 100), { up: 1, burst: 0 });
  assert.ok(phasesOf(bubbles.bursts[0]!, 200).burst > 0.5);
  settle(bubbles, 40);
  assert.equal(bubbles.bursts.length, 0);
});

test('processes that were over at once come up next to the one that started them', () => {
  const bubbles = new Bubbles();
  bubbles.show(shown([process(1, 8 * MB)]), 0);
  settle(bubbles, 30);
  bubbles.flash([{ parent: 1, start: 1000 }, { parent: 1, start: 1100 }]);
  const [first, second] = bubbles.bursts;
  assert.deepEqual([phasesOf(first!, 1000).up, phasesOf(first!, 1200).up], [0, 1]);
  assert.ok(Math.hypot(first!.x - second!.x, first!.y - second!.y) > 10, 'not on top of each other');
  assert.ok(bubbles.step(1200, 16, 30));
  for (const { x, y, radius } of bubbles.bursts) assert.ok(Math.hypot(x, y) + radius < 30, 'inside');
  let time = 1200;
  while (bubbles.step(time, 16, 30)) time += 16;
  assert.ok(time < 2000 && bubbles.bursts.length === 0);
  // A script that starts hundreds.
  bubbles.flash(Array.from({ length: 500 }, (_, i) => ({ parent: 1, start: i })));
  assert.ok(bubbles.bursts.length < 40);
});

test('a container keeps its size while memory only changes a little', () => {
  const now = containerRadius([{ memory: 100 * MB }, { memory: 50 * MB }], 0);
  assert.equal(containerRadius([{ memory: 92 * MB }, { memory: 47 * MB }], now), now);
  assert.ok(containerRadius([{ memory: 400 * MB }, { memory: 300 * MB }], now) > now);
});
