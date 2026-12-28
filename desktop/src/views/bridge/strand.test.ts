import type { MachineConnection } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Stage } from '../../model/bridge.ts';
import { MachineRecorder } from '../../model/machine.ts';
import { pointOn, type Curve } from '../map/curves.ts';
import type { Place } from '../map/layout.ts';
import type { Palette } from '../map/palette.ts';
import { Frame } from '../map/renderer.ts';
import { connection, line } from '../map/test-kit.ts';
import { HEIGHT, planOf, sideOf, type Side } from './plan.ts';
import { Strand } from './strand.ts';

const black = [0, 0, 0, 1] as const;
const palette: Palette = {
  silk: black, request: black, reply: [0, 1, 1, 1], bad: [1, 0, 0, 1], pot: black, rim: black, bubble: black, glows: false,
  heat: () => black,
  cloth: { ink: black, request: black, reply: black, opacity: [0.1, 0.02, 0.1] },
};
const SIDES: Side[] = ['internet', 'pc'];
const plan = planOf(2, 760, SIDES, 80);

/** What is drawn of the data: where its first part is, and whether it is an answer. */
function heads({ sparks }: Frame): { at: Place; reply: boolean }[] {
  const all = [];
  for (let i = 0; i < sparks.length; i += 17) {
    const [ax, ay, bx, by, cx, cy, dx, dy, , to, , , green, , , , strength] = sparks.data.subarray(i, i + 17) as unknown as number[];
    const curve: Curve = [{ x: ax!, y: ay! }, { x: bx!, y: by! }, { x: cx!, y: cy! }, { x: dx!, y: dy! }];
    if (strength === 1) all.push({ at: pointOn(curve, to!), reply: green === 1 });
  }
  return all;
}

function setUp(stage: Stage, still = false) {
  const [strand, recorder, frame] = [new Strand(), new MachineRecorder(), new Frame()];
  strand.still = still;
  strand.show(stage, plan, ['web', 'app']);
  const feed = (time: number, connections: MachineConnection[] = []) => {
    recorder.add(line(time, connections));
    strand.feed(recorder.latest.get()!);
  };
  feed(0);
  /** Goes on until nothing moves, and calls back after each frame. Returns how long that took. */
  const run = (from: number, each: (time: number) => void = () => {}, most = 10_000) => {
    let time = from;
    for (; strand.step(time, 16) && time < from + most; time += 16) {
      strand.paint(frame, palette, time);
      each(time);
    }
    strand.paint(frame, palette, time);
    return time - from;
  };
  return { strand, frame, feed, run, show: (stage: Stage) => strand.show(stage, plan, ['web', 'app']) };
}

const carried = (id: number, client: string | null, server: string | null, more: Partial<MachineConnection> = {}) => connection(id, client, server, { through: 'cauldron-bridge', ...more });

test('everything has its place in the picture, however wide it is', () => {
  for (const width of [280, 340, 479, 480, 760]) {
    for (let count = 0; count <= 20; count++) {
      const { pots, radius, near, far, sides, hasNames } = planOf(count, width, [...SIDES, 'network'], 110);
      const what = `${count} containers in ${width} pixels`;
      assert.equal(pots.length, Math.min(count, 15), what);
      for (const { x, y } of pots) assert.ok(x - radius >= (hasNames ? 110 : 0) && x < near.x && y - radius >= 0 && y + radius <= HEIGHT, `${what}: ${x}, ${y}`);
      for (const [i, a] of pots.entries()) for (const b of pots.slice(i + 1)) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 2 * radius, `${what}: two pots in one place`);
      assert.ok(far.x - near.x > 30, `${what}: ${far.x - near.x} pixels for the bridge`);
      for (const { x, y } of sides.values()) assert.ok(x > far.x && x < width && y > 0 && y < HEIGHT, what);
    }
  }
});

test('addresses belong to the PC, to its network or to the internet', () => {
  const addresses = ['192.168.65.254', '192.168.1.10', '10.0.0.1', '172.20.1.1', 'fd00::1', 'fe80::1', '93.184.216.34', '172.32.0.1', '2606:2800::1'];
  assert.deepEqual(addresses.map(sideOf), ['pc', 'network', 'network', 'network', 'network', 'network', 'internet', 'internet', 'internet']);
});

test('the loose end moves as long as the page looks for the bridge, and comes to rest when it is there', () => {
  const { show, run } = setUp('off');
  assert.equal(run(0), 0);
  show('waiting');
  assert.equal(run(0, undefined, 5000), 5008);
  show('on');
  // First it catches, then the page and the bridge greet each other, and the light fades.
  assert.ok(run(10_000) < 8000);
  show('stuck');
  assert.ok(run(30_000) < 4000);
});

test('a visit from the PC runs to the container, and the answer comes back', () => {
  const { feed, run, frame } = setUp('on');
  run(0);
  const visit = { opened: 10_010, sent: 80, sentAt: 10_020, received: 5000, receivedAt: 10_030 };
  feed(10_250, [carried(1, null, 'web', visit)]);
  const ways = { request: [] as Place[], reply: [] as Place[] };
  run(10_250, () => {
    for (const { at, reply } of heads(frame)) ways[reply ? 'reply' : 'request'].push(at);
  });
  const [pc, web] = [plan.sides.get('pc')!, plan.pots[0]!];
  const near = (at: Place | undefined, to: Place) => at && Math.hypot(at.x - to.x, at.y - to.y) < 30;
  assert.ok(near(ways.request[0], pc) && near(ways.request.at(-1), web), JSON.stringify([ways.request[0], ways.request.at(-1)]));
  assert.ok(near(ways.reply[0], web) && near(ways.reply.at(-1), pc), JSON.stringify([ways.reply[0], ways.reply.at(-1)]));
  // It never jumps on its way over three threads.
  for (const way of Object.values(ways)) for (const [i, at] of way.slice(1).entries()) assert.ok(Math.hypot(at.x - way[i]!.x, at.y - way[i]!.y) < 24);
});

test('only what the bridge carries is on it', () => {
  const { feed, run, frame } = setUp('on');
  run(0);
  const data = { opened: 10_010, sent: 80, sentAt: 10_020 };
  feed(10_250, [connection(1, 'web', 'app', data), connection(2, null, 'web', data), connection(3, 'web', null, { ...data, through: 'scry' })]);
  let most = 0;
  run(10_250, () => (most = Math.max(most, frame.sparks.length)));
  assert.equal(most, 0);
  feed(20_000, [carried(4, 'web', null, { ...data, opened: 19_900, sentAt: 19_950 })]);
  run(20_000, () => (most = Math.max(most, frame.sparks.length)));
  assert.ok(most > 0);
});

test('people who do not want to see things move see the light, but nothing that runs', () => {
  const { show, feed, strand, run, frame } = setUp('waiting', true);
  assert.equal(strand.step(0, 16), false);
  show('on');
  assert.equal(strand.step(16, 16), false);
  feed(10_250, [carried(1, 'app', null, { opened: 10_010, sent: 80, sentAt: 10_020 })]);
  let sparks = 0;
  const took = run(10_250, () => (sparks += frame.sparks.length));
  assert.equal(sparks, 0);
  assert.ok(took > 1000);
});
