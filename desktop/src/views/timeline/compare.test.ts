import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContainerSummary } from '@cauldron/api-client';
import { compare, type Comparison } from './compare.ts';

const container = (name: string, Status: string, { project, id = name, Image = 'app' }: { project?: string; id?: string; Image?: string } = {}) =>
  ({ Id: id, Names: [`/${name}`], Image, State: Status.startsWith('Up') ? 'running' : Status.startsWith('Exited') ? 'exited' : 'created', Status, Labels: project ? { 'com.docker.compose.project': project } : {} }) as unknown as ContainerSummary;

const tell = ({ groups }: Comparison) => groups.flatMap(({ project, pairs }) => pairs.map(({ name, then, now, isDifferent }) => `${isDifferent ? '* ' : ''}${project ?? '-'}/${name}: ${then?.words ?? '-'} > ${now?.words ?? '-'}`));

test('what would come back, what would be gone, and what is the same', () => {
  const then = { containers: [container('cache', 'Up 3 hours'), container('notes-db-1', 'Up 3 hours (healthy)', { project: 'notes' }), container('notes-app-1', 'Up 3 hours', { project: 'notes' })], volumes: ['data', 'old'] };
  const now = { containers: [container('shell', 'Up 2 minutes'), container('notes-db-1', 'Up 3 hours', { project: 'notes' }), container('notes-app-1', 'Exited (1) 4 minutes ago', { project: 'notes' })], volumes: [{ Name: 'data' }, { Name: 'new' }] };
  const comparison = compare(then, now);
  assert.deepEqual(tell(comparison), ['* notes/app-1: Running > Exited (1)', 'notes/db-1: Running > Running', '* -/shell: - > Running', '* -/cache: Running > -']);
  assert.deepEqual([comparison.containers, comparison.different, comparison.effect], [4, 3, '1 container would come back, 1 would run again, 1 would be gone']);
  assert.deepEqual(comparison.volumes, [{ name: 'old', then: true }, { name: 'new', then: false }]);
});

test('what is in a file does not come back, because it was perhaps never here', () => {
  const then = { containers: [container('cache', 'Up 3 hours')], volumes: [] };
  assert.equal(compare({ ...then, cause: 'file' }, { containers: [container('web', 'Up 1 minute')], volumes: [] }).effect, '1 container would be added, 1 would be gone');
});

test('a container that was made again is not the same one', () => {
  const one = (id: string, Image?: string) => [container('web', 'Up 1 minute', { id, Image })];
  assert.deepEqual(tell(compare({ containers: one('a'), volumes: [] }, { containers: one('b'), volumes: [] })), ['* -/web: Running > Recreated']);
  assert.deepEqual(tell(compare({ containers: one('a', 'web:1'), volumes: [] }, { containers: one('b', 'web:2'), volumes: [] })), ['* -/web: Running > Recreated from web:2']);
});

test('a program that was stopped has exited, whatever its code', () => {
  assert.deepEqual(tell(compare({ containers: [container('web', 'Exited (0) 1 minute ago')], volumes: [] }, { containers: [container('web', 'Exited (0) 2 hours ago')], volumes: [] })), ['-/web: Exited > Exited']);
});
