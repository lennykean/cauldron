import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterClosing, isNews, offInShort, offSinceClosing, offWords, stayingOff } from './after-closing.ts';

const container = (name: string, more: Partial<ContainerSummary> = {}) => ({ Id: name, Names: [`/${name}`], State: 'running', Labels: {}, ...more }) as ContainerSummary;
const policy = (Name: string) => ({ HostConfig: { RestartPolicy: { Name } } }) as ContainerDetails;

test('knows which containers stay off the next time', () => {
  const all = [container('clicked'), container('typed'), container('always'), container('api', { Labels: { 'cauldron.project': 'shop' } }), container('old', { State: 'exited' })];
  const details = new Map([['clicked', policy('no')], ['typed', policy('no')], ['always', policy('unless-stopped')], ['api', policy('')], ['old', policy('')]]);
  assert.deepEqual(stayingOff(all, details, ['clicked']).map(({ Id }) => Id), ['typed']);
  // Nobody knows yet, so it says nothing wrong.
  assert.deepEqual(stayingOff(all, new Map(), []), []);
});

test('the session limit depends on the host, independently of Suspend and Resume', () => {
  assert.deepEqual(afterClosing('http://localhost:1', [], 'Brave'), { text: 'Tab session', whole: 'Until the engine tab closes', clipped: 'Tab session · Until the engine tab closes' });
  assert.deepEqual(afterClosing(null, [], 'Brave'), { text: 'Background session', whole: 'Until Brave exits', clipped: 'Background session · Until Brave exits' });
  assert.deepEqual(afterClosing(null, [], 'The browser'), { text: 'Background session', whole: 'Until the browser exits', clipped: 'Background session · Until the browser exits' });
});

test('the line names containers without a policy and keeps the session limit in the tooltip', () => {
  const off = ['web', 'api', 'db', 'cache'].map((name) => container(name));
  assert.deepEqual(afterClosing('', off.slice(0, 1), 'Brave'), {
    text: 'web · No restart policy',
    whole: 'Until the engine tab closes',
    clipped: 'web · No restart policy · Until the engine tab closes',
  });
  assert.deepEqual(afterClosing(null, off.slice(0, 2), 'Brave'), {
    text: 'web and api · No restart policy',
    whole: 'Until Brave exits',
    clipped: 'web and api · No restart policy · Until Brave exits',
  });
  assert.equal(afterClosing('', off.slice(0, 3), 'Brave').text, 'web, api and 1 more · No restart policy');
});

test('the tooltip adds only the omitted names unless the status is clipped', () => {
  const off = ['web', 'api', 'db', 'cache'].map((name) => container(name));
  assert.deepEqual(afterClosing('', off, 'Brave'), {
    text: 'web, api and 2 more · No restart policy',
    whole: 'Other containers · db, cache · Until the engine tab closes',
    clipped: 'web, api, db, cache · No restart policy · Until the engine tab closes',
  });
});

test('comes back once for whoever has put it away', () => {
  const off = [container('typed')];
  assert.deepEqual([isNews(undefined, []), isNews('usual', []), isNews('usual', off), isNews('exceptions', off), isNews('exceptions', [])], [true, false, true, false, false]);
});

test('knows what is off only because Cauldron has closed', () => {
  const ended = { State: 'exited', EndedBy: 'engine' } as const;
  const all = [container('typed', ended), container('stopped', { ...ended, EndedBy: 'user' }), container('kept', ended), container('soon', ended), container('api', { ...ended, Labels: { 'cauldron.project': 'shop' } }), container('begins', { ...ended, Doing: 'starting' })];
  const details = new Map(all.map(({ Id }) => [Id, policy(Id === 'kept' ? 'unless-stopped' : 'no')]));
  const off = offSinceClosing(all, details, ['soon']);
  assert.deepEqual(off.map(({ Id }) => Id), ['typed']);
  assert.equal(offInShort(off), 'typed didn’t restart');
  assert.equal(offInShort(all), 'typed, stopped and 4 more didn’t restart');
  assert.match(offWords(off), /^typed didn’t restart when Cauldron opened again: no restart policy, .* The data is still there\.$/);
});
