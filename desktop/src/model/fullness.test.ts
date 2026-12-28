import type { ContainerSummary, MachineProcess } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fullInShort, fullnessOf, fullWords } from './fullness.ts';

const container = (name: string, project?: string) => ({ Id: name, Names: [`/${name}`], Labels: project ? { 'com.docker.compose.project': project } : {} }) as ContainerSummary;
const programs = (count: number, container: string) => Array.from({ length: count }, () => ({ container }) as MachineProcess);
const containers = [container('jenkins'), container('web', 'shop'), container('db', 'shop'), container('small')];
const processes = [...programs(4, 'jenkins'), ...programs(3, 'web'), ...programs(2, 'db'), ...programs(1, 'small')];
const at = (running: number, before = false) => fullnessOf({ programs: { running, most: 100 }, processes }, containers, before);

test('says nothing while there is room, and does not come and go', () => {
  assert.equal(at(79), undefined);
  assert.equal(at(80)!.isFull, false);
  assert.equal(at(75, true)!.isFull, false);
  assert.equal(at(69, true), undefined);
  // A real Docker has no limit.
  assert.equal(fullnessOf({ processes }, containers, false), undefined);
});

test('names who has the most programs, a project as one', () => {
  assert.equal(fullInShort(at(90)!), 'Almost no room for programs, most in shop and jenkins');
  assert.match(fullWords(at(90)!), /room for 100 programs, .* and 90 are there\. The most are in shop 5, jenkins 4 and small 1\./);
});

test('says what helps when the browser gives nothing more, although hardly anything runs', () => {
  const lost = fullnessOf({ programs: { running: 9, most: 100, isLost: true }, processes }, containers, false)!;
  assert.equal(lost.isFull, true);
  assert.equal(fullInShort(lost), 'This tab has no room for programs. Open Cauldron in a new one.');
  assert.doesNotMatch(fullWords(lost), /stop a container/);
});

test('is full as soon as no container can start', () => {
  assert.equal(at(98)!.isFull, false);
  assert.equal(at(99)!.isFull, true);
  assert.match(fullInShort(at(99)!), /^No room for more programs/);
});
