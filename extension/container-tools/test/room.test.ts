// When the browser gives the page little more space.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSize, deletionWarning, diskLimit, diskLimitGB, isDeletionNear, isInDanger, isOwnLimit, noticeFor, readSize, roomOf, savedAgain, warningFor } from '../src/room-words.ts';

const GB = 1e9;
const withFree = (free: number) => ({ used: 9.2 * GB, free });

test('little room is said once, and not again and again at the border', () => {
  assert.equal(roomOf(withFree(30 * GB), 'enough'), 'enough');
  assert.equal(roomOf(withFree(1.9 * GB), 'enough'), 'little');
  assert.equal(roomOf(withFree(2.1 * GB), 'little'), 'little');
  assert.equal(roomOf(withFree(2.1 * GB), 'enough'), 'enough');
  assert.equal(roomOf(withFree(2.6 * GB), 'little'), 'enough');
  assert.equal(roomOf(withFree(0.4 * GB), 'enough'), 'almostNone');
  assert.equal(roomOf(withFree(0.6 * GB), 'almostNone'), 'little');
});

test('people hear of a full disk before the browser deletes everything, and only once', () => {
  const less = (lessThan: number | null) => ({ lessThan: lessThan && lessThan * GB, deletesBelow: 2 * GB });
  assert.deepEqual([null, 4, 3, 2].map((free) => isDeletionNear(less(free), false)), [false, false, true, true]);
  assert.deepEqual([null, 4].map((free) => isDeletionNear(less(free), true)), [false, true]);
  assert.match(deletionWarning(less(3)), /^Less than 3 GB free on this computer: below 2 GB, the browser can delete everything .* Bookmark/);
  assert.match(deletionWarning(less(2)), /^Less than 2 GB free on this computer: at any moment, the browser can delete everything in Cauldron\./);
});

test('of a large disk, 5 % is little, and a small one is not almost full from the beginning', () => {
  const of = (size: number, free: number) => ({ size: size * GB, used: (size - free) * GB, free: free * GB });
  assert.equal(roomOf(of(60, 3.1), 'enough'), 'enough');
  assert.equal(roomOf(of(60, 2.9), 'enough'), 'little');
  assert.equal(roomOf(of(20, 2.1), 'enough'), 'enough');
  assert.equal(roomOf(of(20, 1.9), 'enough'), 'little');
  assert.equal(roomOf(of(4, 1.5), 'enough'), 'enough');
  assert.equal(roomOf(of(4, 0.9), 'enough'), 'little');
  assert.equal(roomOf(of(1, 0.6), 'enough'), 'enough');
});

test('people can make the disk larger, if it is the limit', () => {
  const space = { size: 60 * GB, used: 57.1 * GB, free: 2.9 * GB, isKept: true };
  assert.match(warningFor(space), /^Only 2\.9 GB of 60 GB left on Cauldron’s disk\.$/);
  assert.match(warningFor({ ...space, used: 60 * GB - 3000, free: 3000 }), /^Cauldron’s disk of 60 GB is full: nothing can be saved\.$/);
  assert.match(warningFor({ ...space, used: 20 * GB, free: 1 * GB }), /^Only 1 GB left for Cauldron in this browser/);
});

test('host storage cannot be expanded by raising a Cauldron limit', () => {
  const host = { size: 60 * GB, used: 59 * GB, free: GB, configured: false };
  assert.equal(isOwnLimit(host), false);
  assert.equal(roomOf(host, 'enough'), 'little');
  assert.match(warningFor(host), /in this browser/);
  assert.equal(isOwnLimit({ ...host, configured: true }), true);
  assert.equal(isOwnLimit({ ...host, configured: true, isDiskFull: true }), false);
  assert.equal(isOwnLimit({ ...host, configured: true, most: host.size }), false);
  assert.equal(roomOf({ configured: false, size: 0, used: 0, free: 0 }, 'enough'), 'almostNone');
});

test('capacity is not an explicit disk limit, even if its size matches a previous suggestion', () => {
  const old = { size: 60 * GB, used: 4 * GB, free: 56 * GB };
  const host = { ...old, configured: false };
  assert.equal(diskLimit(undefined), undefined);
  assert.equal(diskLimit(old), old.size);
  assert.equal(diskLimit(host), undefined);
  assert.equal(diskLimit({ ...host, configured: true }), old.size);
  assert.equal(diskLimitGB({ ...old, size: 80.5 * GB }), '80.5');
  assert.equal(diskLimitGB({ ...host, size: 300 * GB, most: 300 * GB }), '60');
  assert.equal(diskLimitGB({ ...host, most: 8.5 * GB }), '8');
  assert.equal(diskLimitGB({ ...host, used: 70.5 * GB }), '71');
  assert.equal(diskLimitGB({ ...host, used: 0, most: 0.7 * GB }), '1');
});

test('a new size is in GB, and not smaller than what is in use', () => {
  assert.equal(readSize('80'), 80 * GB);
  assert.equal(readSize(' 1,5 tb'), 1500 * GB);
  assert.equal(readSize('-3'), undefined);
  const space = { size: 60 * GB, used: 12.3 * GB, free: 47.7 * GB, most: 200 * GB };
  assert.deepEqual(checkSize('80', space), {});
  for (const text of ['', 'much', '0.5', '12 GB', '9'.repeat(320)]) assert.ok(checkSize(text, space).problem, text);
  assert.equal(checkSize('300', space).note, 'Browser quota ≈ 200 GB');
  assert.equal(checkSize('300', { ...space, most: 0 }).note, 'Browser quota ≈ 0 MB');
});

test('a full disk counts, whatever the browser allows', () => {
  const space = { ...withFree(500 * GB), isDiskFull: true };
  assert.equal(roomOf(space, 'enough'), 'almostNone');
  assert.match(warningFor(space), /^This computer’s disk is full: .*9\.2 GB/);
});

test('what is saved only stays if the browser has promised it', () => {
  const space = withFree(1 * GB);
  assert.doesNotMatch(warningFor({ ...space, isKept: true }), /delete everything/);
  for (const isDiskFull of [false, true]) {
    const warning = warningFor({ ...space, isKept: false, isDiskFull });
    assert.match(warning, /can also delete everything .* bookmark/i);
  }
});

test('a private window says that nothing is kept, and not that a bookmark helps', () => {
  const space = { ...withFree(1 * GB), isKept: false, isDiskFull: false };
  assert.equal(noticeFor({ ...space, place: 'disk' }), undefined);
  assert.equal(noticeFor(space), undefined);
  assert.match(noticeFor({ ...space, place: 'memory' })!.text, /gone when this private window closes/);
  assert.match(noticeFor({ ...space, place: 'unsure' })!.text, /limited to 1 GB.*report/);
  assert.equal(noticeFor({ ...space, place: 'unsure', isDiskFull: true }), undefined);
  for (const isDiskFull of [false, true]) {
    const warning = warningFor({ ...space, place: 'memory', isDiskFull });
    assert.match(warning, /private window/);
    assert.doesNotMatch(warning, /bookmark|computer’s disk/i);
  }
});

test('the words have the real numbers', () => {
  assert.match(warningFor(withFree(1.42 * GB)), /^Only 1\.4 GB left for Cauldron in this browser, 9\.2 GB in use\./);
  assert.match(warningFor(withFree(320e6)), /^Only 320 MB/);
});

test('a bookmark is worth the words if there is something to lose, and if it helps', () => {
  const space = { ...withFree(30 * GB), isKept: false };
  assert.ok(isInDanger(space));
  assert.ok(!isInDanger({ ...space, isKept: true }));
  assert.ok(!isInDanger({ ...space, place: 'memory' }));
  assert.ok(!isInDanger({ ...space, used: 0.1 * GB }));
  assert.ok(!isInDanger({ ...space, deletion: { at: 1, saved: null } }));
  assert.ok(isInDanger({ ...space, deletion: { at: 1, saved: [] } }));
  // A real Docker does not say anything about it.
  assert.ok(!isInDanger(withFree(30 * GB)));
});

test('deleted files are more important than where they were', () => {
  const space = { ...withFree(9 * GB), isKept: false };
  for (const place of ['disk', 'unsure'] as const) {
    const notice = noticeFor({ ...space, place, deletion: { at: 1, saved: null } })!;
    assert.match(notice.label, /do not close/);
    assert.match(notice.text, /nothing is saved any more/);
  }
  assert.equal(noticeFor({ ...space, deletion: { at: 1, saved: [] } }), undefined);
});

test('what is saved again has the names that people know', () => {
  const text = savedAgain(['container-ab', 'volume-+my+data', 'volume-other', `volume-${'a'.repeat(64)}`, `volume-${'b'.repeat(64)}`]);
  assert.match(text, /deleted everything in Cauldron except the volumes MyData and other, 2 volumes without a name, and 1 container\. Bookmark/);
  assert.match(savedAgain([]), /deleted everything in Cauldron\./);
});
