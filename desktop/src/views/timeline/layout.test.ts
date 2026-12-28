import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Moment, MomentEvent } from '@cauldron/api-client';
import { findAgain, horizonOf, layout, ROW, TOP, whereabouts, type Layout } from './layout.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
// Today, because the words for another day have its date.
const NOON = new Date().setHours(12, 0, 0, 0);

/** Writes a history down in minutes since noon. */
class Story {
  moments: Moment[] = [];
  current: string | null = null;
  since: MomentEvent[] = [];
  now = NOON;

  at(minute: number): this {
    this.now = NOON + minute * MINUTE;
    return this;
  }
  event(name: string, action: string, exitCode: number | null = null): this {
    this.now++;
    this.since.push({ time: this.now, type: 'container', action, id: name, name, project: null, exitCode, exec: null });
    return this;
  }
  save(id: string, change: Partial<Moment> = {}): this {
    this.moments.push({ id, parent: this.current, time: this.now, cause: 'time', name: null, size: 1, pause: 1, cpu: 0, events: this.since, ...change });
    this.since = [];
    this.current = id;
    return this;
  }
  /** The present stays as `end`, and the machine goes on from `id`. */
  goBack(id: string, end: string): this {
    this.save(end, { cause: 'restore' });
    this.current = id;
    return this;
  }
  /** One each minute. */
  every(from: number, to: number): this {
    for (let minute = from; minute <= to; minute++) this.at(minute).save(`m${minute}`);
    return this;
  }
  layout(most = 60): Layout {
    return layout({ moments: this.moments, current: this.current, since: this.since, now: this.now, most });
  }
}
const story = () => new Story();
const words = ({ rows }: Layout) => rows.map(({ kind, words }) => (kind === 'mark' || kind === 'day' ? `(${words})` : words));

test('the newest is at the top, and each row leads to the moment before it', () => {
  const { rows, bottom } = story().save('a').at(1).event('db', 'start').at(2).save('b', { name: 'Works' }).at(3).save('c').event('db', 'die', 1).at(3.5).save('d').at(4).layout();
  assert.deepEqual(rows.map(({ words, moment }) => [words, moment?.id]), [['db exited with 1', 'c'], ['Works', 'b'], ['db started', 'a']]);
  assert.ok(rows.every(({ y }, i) => i === 0 || y >= rows[i - 1]!.y + ROW));
  assert.ok(rows[0]!.y > TOP && bottom > rows.at(-1)!.y);
});

test('what happened before the first moment leads to the first moment', () => {
  const { rows } = story().event('db', 'start').at(1).save('a').at(2).layout();
  assert.equal(rows[0]!.moment?.id, 'a');
});

test('times and places belong together', () => {
  const { yOf, timeOf, rows, knots, bottom } = story().every(0, 9).event('db', 'start').every(10, 30).layout();
  assert.equal(yOf(NOON + 30 * MINUTE), TOP);
  assert.equal(yOf(NOON - MINUTE), bottom);
  assert.equal(yOf(rows.at(-1)!.time), rows.at(-1)!.y);
  for (let y = TOP; y < bottom; y += 7) assert.ok(Math.abs(yOf(timeOf(y)) - y) < 0.01, String(y));
  assert.ok(knots.every(({ y }, i) => i === 0 || y >= knots[i - 1]!.y));
  assert.equal(knots.length, 31);
});

test('nothing moves only because time goes on', () => {
  const long = story().every(0, 9).event('db', 'start').save('x').at(9.9).save('y');
  const places = [10.51, 10.6, 10.7, 10.8].map((minute) => JSON.stringify(long.at(minute).layout().rows.map(({ y, words }) => [y, words])));
  assert.equal(new Set(places).size, 1);
});

test('marks say how long ago something is, and what time it was where nothing happened for long', () => {
  assert.deepEqual(words(story().event('db', 'start').save('a').every(1, 10).layout()), ['(1 min ago)', '(5 min ago)', 'db started']);
  assert.deepEqual(words(story().event('db', 'start').save('a').at(1).layout()), ['db started']);
  const long = story().event('db', 'start').every(0, 130).at(130.5).event('db', 'die', 1).at(131).layout();
  assert.deepEqual(long.rows.map(({ kind, time }) => (kind === 'mark' ? (time - NOON) / MINUTE : kind)), ['happening', 120, 60, 'happening']);
  const night = story().at(10 * 60).event('db', 'start').save('a').at(13 * 60).event('db', 'die', 1).at(13 * 60 + 1).save('b').layout();
  assert.deepEqual(words(night), ['db exited with 1', '(Yesterday)', 'db started']);
});

test('after going back, the rest stays as a branch beside the thread', () => {
  const past = story().every(0, 3).event('db', 'start').at(4).save('m4').at(5).event('db', 'die', 1).at(6);
  const before = past.layout();
  assert.deepEqual(before.strands.map(({ lane, isTrunk }) => [lane, isTrunk]), [[0, true]]);
  const after = past.goBack('m4', 'end').layout();
  assert.deepEqual(after.strands.map(({ lane, isTrunk, moments }) => [lane, isTrunk, moments.map(({ id }) => id).join()]), [[0, true, 'm0,m1,m2,m3,m4'], [1, false, 'end']]);
  assert.deepEqual(words(after), ['Went back to 12:04', 'db exited with 1', 'db started']);
  const [left, crash] = after.rows;
  assert.equal(left!.moment?.id, 'end');
  assert.equal(crash!.moment?.id, 'm4');
  const [, branch] = after.strands;
  assert.ok(branch!.bottom - branch!.top >= ROW);
  // The branch leaves at the moment that the machine has gone back to.
  assert.equal(branch!.bottom, after.yOf(NOON + 4 * MINUTE));
});

test('two attempts from the same moment are one after the other', () => {
  const twice = story().every(0, 3).at(4).event('job', 'die', 1).goBack('m3', 'first').at(5).save('x').at(6).event('job', 'die', 2).goBack('m3', 'second').at(7).save('y').at(8);
  const { strands, rows } = twice.layout();
  assert.deepEqual(strands.map(({ lane, moments }) => [lane, moments.length]), [[0, 5], [1, 1], [1, 2]]);
  assert.ok(strands[1]!.top > strands[2]!.bottom);
  assert.deepEqual(rows.filter(({ kind }) => kind !== 'mark').map(({ words }) => words), ['Went back to 12:03', 'job exited with 2', 'Went back to 12:03', 'job exited with 1']);
});

test('undoing brings the branch back as the thread', () => {
  const undone = story().every(0, 3).at(4).event('db', 'die', 1).goBack('m1', 'end').at(5).save('x').goBack('end', 'undone').at(6).save('y').layout();
  assert.deepEqual(undone.strands.map(({ lane, moments }) => [lane, moments.map(({ id }) => id).join()]), [[0, 'm0,m1,m2,m3,end,y'], [1, 'x,undone']]);
  // Nobody has left anything at `end` any more.
  assert.deepEqual(words(undone).filter((words) => words.startsWith('Went')), ['Went back to 12:04']);
});

test('branches that are beside each other have their own lanes', () => {
  // Back to 1, then forward to the first branch, and back again to something on it.
  const nested = story().every(0, 5).goBack('m1', 'a').at(6).save('b').at(7).goBack('m3', 'c').at(8).save('d').at(9).layout();
  const lanes = nested.strands.filter(({ isTrunk }) => !isTrunk);
  for (const one of lanes) for (const other of lanes) if (one !== other && one.lane === other.lane) assert.ok(one.bottom < other.top || one.top > other.bottom);
  assert.deepEqual(nested.strands.find(({ isTrunk }) => isTrunk)!.moments.map(({ id }) => id), ['m0', 'm1', 'm2', 'm3', 'd']);
});

test('a moment from a file hangs on its own, and becomes the thread when the machine goes there', () => {
  const file = story().every(0, 3).at(4);
  file.moments.push({ id: 'f', parent: null, time: file.now, cause: 'file', name: null, size: 1, pause: 0, cpu: 0, events: [] });
  const { strands, rows } = file.at(5).layout();
  assert.deepEqual(strands.map(({ lane, from }) => [lane, from]), [[0, undefined], [1, undefined]]);
  assert.deepEqual(rows.map(({ words, moment }) => [words, moment?.id]).filter(([words]) => /file/.test(words!)), [['Opened from a file', 'f']]);
  const there = file.goBack('f', 'end').at(6).save('x').layout();
  assert.deepEqual(there.strands.find(({ isTrunk }) => isTrunk)!.moments.map(({ id }) => id), ['f', 'x']);
});

test('what is old is wound up', () => {
  const long = story();
  for (let i = 0; i < 100; i++) long.at(i).event(`job-${i}`, 'die', 1).at(i + 0.1).save(`m${i}`);
  const { rows, older, knots } = long.layout(20);
  assert.equal(rows.filter(({ kind }) => kind === 'happening').length, 20);
  assert.equal(rows.at(-1)!.words, 'job-80 exited with 1');
  // The moment before the last row can still be seen.
  assert.equal(rows.at(-1)!.moment?.id, 'm79');
  assert.ok(knots.some(({ moment }) => moment.id === 'm79'));
  assert.deepEqual(older, { moments: 79, since: long.moments[0]!.time });
  assert.equal(long.layout(95).older, undefined);
});

test('the line at a moment goes between what comes undone and what stays', () => {
  const busy = story().save('a');
  for (let i = 0; i < 12; i++) busy.at(1 + i / 50).event(`job-${i}`, 'start').save(`m${i}`);
  const all = busy.at(3).layout();
  for (const knot of all.knots) {
    const line = horizonOf(all, knot);
    for (const { y, time, words } of all.rows) assert.ok(time > knot.moment.time ? y + ROW / 2 <= line : y - ROW / 2 >= line, `${words} at ${knot.moment.id}`);
  }
});

test('whoever looks at a moment that the machine removes gets the one before it', () => {
  const past = story().every(0, 5).goBack('m2', 'end').every(6, 8);
  const { knots } = past.layout();
  const held = (id: string) => knots.find(({ moment }) => moment.id === id)!;
  const [onBranch, onThread] = [held('m4'), held('m7')];
  const without = (...ids: string[]) => {
    past.moments = past.moments.filter(({ id }) => !ids.includes(id)).map((moment) => (ids.includes(moment.parent!) ? { ...moment, parent: `m${Number(moment.parent!.slice(1)) - 1}` } : moment));
    return past.layout();
  };
  const thinned = without('m4', 'm7');
  assert.equal(findAgain(thinned, onBranch)!.moment.id, 'm3');
  assert.equal(findAgain(thinned, onThread)!.moment.id, 'm6');
  assert.equal(findAgain(thinned, held('m8'))!.moment.id, 'm8');
  // It was saved just now, and the list comes a little later.
  const { moment } = held('m8');
  assert.equal(findAgain(thinned, { moment: { ...moment, id: 'new', time: moment.time + 1 } }), undefined);
});

test('where a moment is, in words', () => {
  const past = story().every(0, 3).event('db', 'start').every(4, 9).event('db', 'die', 1).every(10, 12);
  const { knots } = past.layout();
  const say = (id: string) => {
    const { strand, moment } = knots.find(({ moment }) => moment.id === id)!;
    return whereabouts(strand, moment);
  };
  assert.deepEqual(['m1', 'm4', 'm5', 'm8', 'm9', 'm12'].map(say), ['before db started', 'after db started', 'after db started', 'before db exited with 1', 'before db exited with 1', 'after db exited with 1']);
});

test('there is a thread even without moments', () => {
  const { strands, rows, knots, bottom } = story().layout();
  assert.deepEqual([strands.length, rows.length, knots.length], [1, 0, 0]);
  assert.ok(bottom > TOP && strands[0]!.bottom === bottom);
});
