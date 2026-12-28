// What counts as new, for breakpoints that were there first.

import { deepEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { MachineProcess } from '@cauldron/api-client';
import { Newcomers } from '../src/running/newcomers.ts';

const process = (pid: number, started: number, state = 'running') => ({ container: 'api', pid, started, state }) as MachineProcess;
const pids = (processes: MachineProcess[]) => processes.map(({ pid }) => pid);

test('tells of each new process once, when it has run for a second', () => {
  const newcomers = new Newcomers();
  deepEqual(pids(newcomers.in({ time: 5000, processes: [process(1, 0)] })), []);
  deepEqual(pids(newcomers.in({ time: 6000, processes: [process(1, 0), process(2, 5500)] })), []);
  deepEqual(pids(newcomers.in({ time: 7000, processes: [process(1, 0), process(2, 5500)] })), [2]);
  deepEqual(pids(newcomers.in({ time: 8000, processes: [process(1, 0), process(2, 5500)] })), []);
});

test('knows another process with the same number', () => {
  const newcomers = new Newcomers();
  newcomers.in({ time: 5000, processes: [process(2, 0)] });
  newcomers.in({ time: 6000, processes: [] });
  deepEqual(pids(newcomers.in({ time: 8000, processes: [process(2, 6500), process(3, 6500, 'zombie')] })), [2]);
});
