import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Machine, MachineProcess } from '@cauldron/api-client';
import { PROGRAM } from '../door/door.ts';
import { BusyPrograms, nameOfCommand, shortCommand } from '../src/busy-programs.ts';

const DOOR = 129;
const process = (pid: number, parent: number, command: string, cpu: number, more: Partial<MachineProcess> = {}): MachineProcess =>
  ({ container: 'dev', pid, parent, command, cpu, name: '', user: 'root', state: 'running', threads: 1, started: 0, memory: 0, listening: [], ...more });
const door = process(DOOR, 0, PROGRAM, 0);

/** Looks every four seconds. `at` gets the time in seconds, and says what runs then. */
function look(seconds: number, at: (time: number) => MachineProcess[]) {
  const programs = new BusyPrograms('dev');
  const seen = [];
  for (let time = 0; time <= seconds; time += 4) seen.push(programs.next({ time: time * 1000, processes: at(time) } as Machine));
  return seen;
}

test('a build of an extension is there after half a minute, with all that it has started', () => {
  const seen = look(36, (time) => [door, process(160, DOOR, '/usr/local/go/bin/go install gopls', time * 100), process(200, 160, 'compile', time * 2900)]);
  assert.deepEqual(seen.map(({ length }) => length), [0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
  const [{ command, time, cores, processes }] = seen.at(-1) as [(typeof seen)[number][number]];
  assert.deepEqual({ command, time, cores, pids: processes.map(({ pid }) => pid) }, { command: '/usr/local/go/bin/go install gopls', time: 36_000, cores: 3, pids: [160, 200] });
});

test('what waits, what somebody else has started, and other containers are not there', () => {
  const quiet = (time: number) => [
    door,
    process(160, DOOR, 'server', time * 100),
    process(170, 1, 'npm test', time * 1000),
    process(180, DOOR, 'elsewhere', time * 1000, { container: 'db' }),
  ];
  assert.deepEqual(look(60, quiet).flat(), []);
});

test('it goes away some time after its last work, and is there again after more', () => {
  const work = (time: number) => Math.min(time, 36) + Math.max(0, time - 60);
  const seen = look(100, (time) => [door, process(160, DOOR, 'server', work(time) * 1000)]);
  assert.deepEqual(seen.flatMap(({ length }, index) => (length ? [index * 4] : [])), [32, 36, 40, 44, 92, 96, 100]);
});

test('another process with the same number begins from nothing', () => {
  const seen = look(40, (time) => [door, process(160, DOOR, 'one', time * 1000, { started: time < 20 ? 0 : 20_000 })]);
  assert.deepEqual(seen.flat(), []);
});

test('commands are short', () => {
  assert.equal(shortCommand('/usr/local/go/bin/go install -v golang.org/x/tools/gopls@latest', 80), 'go install -v golang.org/x/tools/gopls@latest');
  assert.equal(shortCommand('/usr/local/go/bin/go install -v golang.org/x/tools/gopls@latest', 12), 'go install …');
  assert.equal(nameOfCommand('/usr/local/go/bin/go install -trimpath golang.org/x/tools/gopls@latest', 40), 'go install gopls@latest');
  assert.equal(nameOfCommand('make -C /srv/app/ all', 40), 'make app all');
});
