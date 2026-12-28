import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CauldronClient, Machine, MachineProcess } from '@cauldron/api-client';
import { MachineRecorder } from './machine.ts';
import { Series } from './series.ts';

const START = 1_800_000_000_000;

const process = (container: string, pid: number, cpu: number, more: Partial<MachineProcess> = {}): MachineProcess => ({
  container, pid, parent: 0, name: 'work', command: 'work', user: 'root', state: 'running', threads: 1, started: START - 60_000, cpu, memory: 1000, listening: [], ...more,
});
const containersOf = (processes: MachineProcess[]) => [...Map.groupBy(processes, ({ container }) => container)].map(([id, own]) => ({ id, cpu: own.reduce((sum, { cpu }) => sum + cpu, 0), memory: 1000 * own.length }));
const line = (time: number, processes: MachineProcess[]): Machine => ({ time: START + time, cpus: 4, memory: { used: 5000, total: 9000 }, processes, containers: containersOf(processes), connections: [], events: [], missed: 0 });

test('a broken stream no longer reports the last snapshot as live', async () => {
  const recorder = new MachineRecorder();
  const controller = new AbortController();
  const cauldron = {
    async *followMachine() {
      yield line(0, [process('a', 1, 0)]);
      assert.ok(recorder.latest.get());
      controller.abort();
      throw new Error('Lost engine');
    },
  } as unknown as CauldronClient;
  await recorder.follow(cauldron, controller.signal);
  assert.equal(recorder.latest.get(), undefined);
});

test('speeds are the mean of the last second', () => {
  const recorder = new MachineRecorder();
  // Works for 100 ms of every 250 ms.
  for (let i = 0; i <= 8; i++) recorder.add(line(i * 250, [process('a', 1, 1000 + i * 100), process('b', 1, 7)]));
  const picture = recorder.latest.get()!;
  assert.ok(Math.abs(picture.cpu - 0.4) < 1e-9, String(picture.cpu));
  assert.equal(picture.containers.get('b')!.cpu, 0);
  assert.equal(picture.containers.get('a')!.processes, 1);
});

test('a new process counts from its start, and not from the beginning of time', () => {
  const recorder = new MachineRecorder();
  for (let i = 0; i < 4; i++) recorder.add(line(i * 250, []));
  recorder.add(line(1000, [process('a', 9, 200, { started: START + 750 })]));
  assert.equal(recorder.latest.get()!.cpu, 0.8);
});

test('setting back does not look like negative or endless work', () => {
  const recorder = new MachineRecorder();
  recorder.add(line(0, [process('a', 1, 5000)]));
  recorder.add(line(250, [process('a', 1, 5100)]));
  recorder.add(line(500, [process('a', 1, 200)]));
  assert.equal(recorder.latest.get()!.cpu, 0);
  recorder.add(line(750, [process('a', 1, 325)]));
  assert.equal(recorder.latest.get()!.cpu, 0.5);
});

test('programs that were over before the next line count for their container', () => {
  const recorder = new MachineRecorder();
  for (let i = 0; i <= 4; i++) recorder.add({ ...line(i * 250, [process('a', 1, 10)]), containers: [{ id: 'a', cpu: 10 + i * 125, memory: 700 }] });
  const { containers, processes, cpu } = recorder.latest.get()!;
  assert.deepEqual([...processes.values()], [0]);
  assert.deepEqual(containers.get('a'), { cpu: 0.5, memory: 700, processes: 1 });
  assert.equal(cpu, 0.5);
});

test('a container that starts again is new, and changes nothing for the others', () => {
  const recorder = new MachineRecorder();
  const steady = (i: number) => process('b', 1, 1000 + i * 125);
  for (let i = 0; i <= 4; i++) recorder.add(line(i * 250, [process('a', 1, 5000 + i * 125), steady(i)]));
  recorder.add(line(1250, [process('a', 1, 50, { started: START + 1050 }), steady(5)]));
  const { containers } = recorder.latest.get()!;
  assert.equal(containers.get('b')!.cpu, 0.5);
  assert.equal(containers.get('a')!.cpu, 50 / 250);
});

test('the numbers of a container that is gone stay for an hour', () => {
  const recorder = new MachineRecorder();
  recorder.add(line(0, [process('a', 1, 10)]));
  recorder.add(line(59 * 60_000, []));
  assert.ok(recorder.seriesOf('a'));
  recorder.add(line(61 * 60_000, []));
  assert.equal(recorder.seriesOf('a'), undefined);
});

test('a series remembers the last minute exactly and older times roughly', () => {
  const series = new Series();
  for (let i = 0; i < 4 * 3600; i++) series.add(START + i * 250, i % 4 === 0 ? 1 : 0);
  const end = START + 3600 * 1000;
  assert.deepEqual(series.read(end - 1000, end), { mean: 0.25, max: 1 });
  assert.deepEqual(series.read(end - 750, end - 500), { mean: 0, max: 0 });
  assert.equal(series.read(end - 30 * 60_000, end - 29 * 60_000)!.mean.toFixed(2), '0.25');
  assert.equal(series.read(START - 5000, START - 4000), undefined);
  assert.equal(series.read(end + 5000, end + 6000), undefined);
});
