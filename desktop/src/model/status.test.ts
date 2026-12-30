import type { ContainerDetails } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stateWords, statusOf } from './status.ts';

const NOW = Date.parse('2026-12-23T15:00:00Z');
const state = (more: Partial<ContainerDetails['State']>) => ({ StartedAt: '2026-12-23T13:00:00Z', FinishedAt: '2026-12-23T14:57:00Z', ExitCode: 0, OOMKilled: false, Error: '', ...more }) as ContainerDetails['State'];

test('a row says what its container does, and since when', () => {
  assert.equal(stateWords('running', state({}), NOW), 'running for 2 h');
  assert.equal(stateWords('healthy', state({}), NOW), 'healthy for 2 h');
  assert.equal(stateWords('unhealthy', state({}), NOW), 'unhealthy for 2 h');
  assert.equal(stateWords('checked', state({ StartedAt: '2026-12-23T14:59:48Z' }), NOW), 'checking health');
  assert.equal(stateWords('created', state({}), NOW), 'created');
  // The details come a moment later than the list.
  assert.equal(stateWords('running', undefined, NOW), 'running');
  assert.equal(stateWords('running', state({ StartedAt: '0001-01-01T00:00:00Z' }), NOW), 'running');
  assert.equal(stateWords('healthy', state({ StartedAt: '' }), NOW), 'healthy');
});

test('only a program that has ended by itself can have failed', () => {
  const lost = { State: 'exited', Status: 'Exited (255) 3 minutes ago' } as const;
  assert.equal(statusOf({ ...lost, EndedBy: 'engine' }), 'exited');
  assert.equal(statusOf(lost), 'failed');
});

test('while somebody removes it, a container is not one that has ended', () => {
  const status = statusOf({ State: 'removing', Status: 'Removal In Progress' });
  assert.equal(status, 'removing');
  assert.equal(stateWords(status, state({}), NOW), 'removing');
});

test('what somebody has asked for goes before what is still so', () => {
  assert.equal(statusOf({ State: 'running', Status: 'Up 3 minutes (healthy)', Doing: 'stopping' }), 'stopping');
  assert.equal(statusOf({ State: 'exited', Status: 'Exited (1) 3 minutes ago', Doing: 'starting' }), 'starting');
  assert.equal(stateWords('restarting', state({}), NOW), 'restarting');
  // Each attempt of the restart policy is also a start.
  assert.equal(statusOf({ State: 'restarting', Status: 'Restarting (1) 1 second ago', Doing: 'starting' }), 'again');
});

test('a container that has ended says why', () => {
  assert.equal(stateWords('exited', state({}), NOW), 'ended 3 min ago');
  assert.equal(stateWords('exited', state({ ExitCode: 143 }), NOW), 'stopped 3 min ago');
  assert.equal(stateWords('exited', state({ EndedBy: 'user' }), NOW), 'stopped 3 min ago');
  assert.equal(stateWords('failed', state({ ExitCode: 1 }), NOW), 'ended with code 1, 3 min ago');
  assert.equal(stateWords('failed', state({ ExitCode: 139 }), NOW), 'ended by SIGSEGV, 3 min ago');
  assert.equal(stateWords('exited', state({ ExitCode: 137, OOMKilled: true }), NOW), 'out of memory, 3 min ago');
  assert.equal(stateWords('exited', state({ ExitCode: 0, OOMKilled: true }), NOW), 'ended 3 min ago');
  assert.equal(stateWords('exited', state({ ExitCode: 137, OOMKilled: true, EndedBy: 'user' }), NOW), 'stopped 3 min ago');
  assert.equal(stateWords('failed', state({ ExitCode: 127, Error: 'There is no program node' }), NOW), 'There is no program node');
});
