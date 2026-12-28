import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MomentEvent } from '@cauldron/api-client';
import { chronicle } from './chronicle.ts';

let last = 0;
const event = (second: number, name: string, action: string, more: Partial<MomentEvent> = {}): MomentEvent => {
  const project = /^(notes|shop)-/.exec(name)?.[1] ?? null;
  return { time: second * 1000 + (last++ % 10), type: 'container', action, id: name, name, project, exitCode: null, exec: null, ...more };
};
const tell = (events: MomentEvent[]) => chronicle(events).map(({ words, detail }) => (detail ? `${words} (${detail})` : words));

test('a project starts as one thing, however many containers it has', () => {
  const up = ['db', 'app', 'proxy'].flatMap((service, i) => [event(1, `notes-${service}-1`, 'create'), event(2 + i * 20, `notes-${service}-1`, 'start')]);
  assert.deepEqual(tell(up), ['notes started (db, app and proxy)']);
  const [happening] = chronicle(up);
  assert.deepEqual([Math.floor(happening!.time / 1000), Math.floor(happening!.end / 1000), happening!.kind], [2, 42, 'start']);
  assert.deepEqual(tell([...up, event(300, 'notes-app-1', 'start')]), ['notes started (db, app and proxy)', 'app started (notes)']);
  const many = [1, 2, 3, 4, 5, 6].map((i) => event(i, `shop-worker-${i}`, 'start'));
  assert.deepEqual(tell(many), ['shop started (worker, worker-2, worker-3 and 3 more)']);
});

test('how a container ended', () => {
  assert.deepEqual(tell([event(0, 'web', 'start'), event(60, 'web', 'die', { exitCode: 0 })]), ['web started', 'web exited']);
  assert.deepEqual(tell([event(0, 'web', 'kill'), event(1, 'web', 'die', { exitCode: 143 }), event(1, 'web', 'stop')]), ['web stopped']);
  assert.deepEqual(tell([event(0, 'web', 'oom'), event(0.1, 'web', 'die', { exitCode: 137 })]), ['web ran out of memory']);
  const [failure] = chronicle([event(5, 'notes-db-1', 'die', { exitCode: 1 })]);
  assert.deepEqual([failure!.words, failure!.detail, failure!.kind], ['db exited with 1', 'notes', 'failure']);
});

test('one command is one thing, although Docker sends many events', () => {
  // docker restart
  assert.deepEqual(tell([event(0, 'web', 'kill'), event(10, 'web', 'die', { exitCode: 137 }), event(10, 'web', 'stop'), event(10.1, 'web', 'start'), event(10.1, 'web', 'restart')]), ['web restarted']);
  // docker rm -f
  const removal = [event(0, 'web', 'kill'), event(0.1, 'web', 'die', { exitCode: 137 }), event(0.2, 'web', 'destroy')];
  assert.deepEqual(tell(removal), ['web removed']);
  assert.equal(chronicle(removal)[0]!.time, removal[1]!.time);
  // Also right after it has started. It has not done its work then.
  assert.deepEqual(tell([event(-3, 'web', 'start'), ...removal]), ['web started', 'web removed']);
  // docker run --rm
  assert.deepEqual(tell([event(0, 'job', 'create'), event(0.1, 'job', 'start'), event(4, 'job', 'die', { exitCode: 0 }), event(4.1, 'job', 'destroy')]), ['Ran job']);
  assert.deepEqual(tell([event(0, 'job', 'start'), event(4, 'job', 'die', { exitCode: 2 }), event(4.1, 'job', 'destroy')]), ['job exited with 2']);
  // docker create
  assert.deepEqual(tell([event(0, 'later', 'create')]), ['later created']);
});

test('a failure is not hidden by what comes after it', () => {
  assert.deepEqual(tell([event(0, 'db', 'die', { exitCode: 1 }), event(1, 'db', 'destroy')]), ['db exited with 1', 'db removed']);
});

test('programs that somebody ran in a container', () => {
  const run = (exitCode: number) => [event(0, 'notes-app-1', 'exec_create: npm run migrate', { exec: 'x' }), event(0, 'notes-app-1', 'exec_start: npm run migrate', { exec: 'x' }), event(9, 'notes-app-1', 'exec_die', { exec: 'x', exitCode })];
  assert.deepEqual(tell(run(0)), ['Ran npm run migrate (app in notes)']);
  assert.deepEqual(tell(run(1)), ['npm run migrate exited with 1 (app in notes)']);
  assert.equal(chronicle(run(1))[0]!.kind, 'failure');
  assert.deepEqual(tell([event(0, 'web', 'exec_start: sh', { exec: 'y' })]), ['Ran sh (web)']);
});

test('images and volumes', () => {
  const image = (second: number, name: string, action = 'pull') => event(second, name, action, { type: 'image' });
  assert.deepEqual(tell([image(0, 'postgres:17-alpine'), image(9, 'docker.io/library/node:24'), image(20, '127.0.0.1:5001/library/nginx:alpine')]), ['Pulled postgres, node and 127.0.0.1:5001/library/nginx']);
  assert.deepEqual(tell([event(0, 'notes_data', 'create', { type: 'volume' }), event(1, 'notes_data', 'destroy', { type: 'volume' }), event(2, 'notes_default', 'destroy', { type: 'network' })]), ['Volume notes_data removed']);
});

test('a program that fails again and again is told once', () => {
  const loop = Array.from({ length: 5 }, (_, i) => [event(i * 20, 'notes-app-1', 'start'), event(i * 20 + 3, 'notes-app-1', 'die', { exitCode: 1 })]).flat();
  assert.deepEqual(tell(loop), ['app started (notes)', 'app exited with 1 (5 times) (notes)']);
  const [, failure] = chronicle(loop);
  assert.deepEqual([failure!.time, failure!.end], [loop[1]!.time, loop.at(-1)!.time]);
  // After an hour, it is something new.
  assert.equal(tell([...loop, event(3600, 'notes-app-1', 'start'), event(3603, 'notes-app-1', 'die', { exitCode: 1 })]).length, 4);
});

test('an event that is there twice counts once', () => {
  const start = event(0, 'web', 'start');
  assert.deepEqual(tell([start, { ...start }]), ['web started']);
});

test('the same in a sentence', () => {
  const phrase = (...events: MomentEvent[]) => chronicle(events).map(({ phrase }) => phrase).join('; ');
  assert.equal(phrase(event(0, 'notes-app-1', 'exec_start: npm run migrate', { exec: 'x' }), event(1, 'notes-app-1', 'exec_die', { exec: 'x', exitCode: 1 })), 'npm run migrate');
  assert.equal(phrase(event(0, 'postgres:17', 'pull', { type: 'image' })), 'pulling postgres');
  assert.equal(phrase(event(0, 'data', 'destroy', { type: 'volume' })), 'volume data was removed');
  assert.equal(phrase(event(0, 'web', 'die', { exitCode: 143 }), event(60, 'web', 'destroy')), 'web was stopped; web was removed');
  assert.equal(phrase(event(0, 'web', 'start'), event(60, 'web', 'die', { exitCode: 3 })), 'web started; web exited with 3');
});

test('a program that began before the machine went back, and failed after it', () => {
  assert.deepEqual(tell([event(0, 'notes-app-1', 'exec_die', { exec: 'z', exitCode: 1 })]), ['A program exited with 1 (app in notes)']);
  assert.deepEqual(tell([event(0, 'notes-app-1', 'exec_die', { exec: 'z', exitCode: 0 })]), []);
});
