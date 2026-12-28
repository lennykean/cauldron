// The files that every command of the comparison starts with. They are in /t.
const text = (content) => ({ content: new TextEncoder().encode(content) });
const lines = (...items) => text(items.map((item) => `${item}\n`).join(''));
/** 3 February 2001, 04:05:06. */
export const TIME = Date.UTC(2001, 1, 3, 4, 5, 6);

const bytes = new Uint8Array(1024).map((_, index) => index);
/** Repeatable noise that does not compress well. */
let state = 1;
const noise = new Uint8Array(200_000).map(() => (state = (state * 1103515245 + 12345) >>> 0) >>> 16);

export const FILES = {
  '/t/words': lines('pear', 'apple', 'fig', 'banana', 'apple', 'cherry', 'Date', 'fig', 'apple', 'elder'),
  '/t/numbers': lines(10, 9, 2, 33, 1, 100, 25, 3.5, -4, 1000),
  '/t/table': lines('name\tcity\tage', 'Ada\tLondon\t36', 'Alan\tManchester\t41', 'Grace\tNew York\t85', 'Linus\tHelsinki\t21'),
  '/t/pairs.csv': lines('one,1,x', 'two,2,y', 'three,3,z', 'two,22,yy'),
  '/t/story': lines(
    'The quick brown fox jumps over the lazy dog.',
    '',
    'It was a bright cold day in April, and the clocks were striking thirteen. The hallway smelt of boiled cabbage.',
    '\tThis line begins with a tab,\tand has another one.',
    'foo bar foo', 'FOO bar', 'end'),
  '/t/story2': lines(
    'The quick brown fox jumped over the lazy dog.',
    '',
    'It was a bright cold day in April, and the clocks were striking thirteen. The hallway smelt of boiled cabbage.',
    'foo bar foo', 'a new line', 'FOO bar', 'end'),
  '/t/utf8': lines('naïve café', '日本語', 'größer', '€ 5'),
  '/t/no-newline': text('one\ntwo'),
  '/t/dos': text('one\r\ntwo\r\n'),
  '/t/empty': text(''),
  '/t/bytes': { content: bytes },
  '/t/noise': { content: noise },
  '/t/spaces  in name': lines('x'),
  '/t/dir': {},
  '/t/dir/a': lines('a'),
  '/t/dir/b.txt': lines('b', 'b'),
  '/t/dir/.hidden': lines('hidden'),
  '/t/dir/sub': { mode: 0o700 },
  '/t/dir/sub/deep.txt': lines('deep'),
  '/t/dir/empty-dir': { mode: 0o1777 },
  '/t/private': { ...lines('secret'), mode: 0o600, uid: 65534, gid: 65534 },
  '/t/script': { ...lines('#!/bin/sh', 'echo hi'), mode: 0o755, uid: 1, gid: 20 },
  '/t/setuid': { ...lines('s'), mode: 0o6755 },
  '/t/link': { link: 'words' },
  '/t/dangling': { link: 'nowhere' },
  '/t/dirlink': { link: 'dir' },
};
for (const file of Object.values(FILES)) file.time ??= TIME;
