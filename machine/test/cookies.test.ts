import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CookieJar, readCookie, writeCookie } from '../src/cookies.ts';

const NOW = Date.UTC(2026, 0, 1);
const DAY = 24 * 3600 * 1000;
const read = (header: string, target = '/shop/cart?x=/y/z') => readCookie(header, target, NOW);
const plain = { path: '/shop', expires: null, httpOnly: false, secure: false, sameSite: 'lax' };

test('reads cookies as browsers do', () => {
  const cases: [header: string, expected: object | null][] = [
    ['id=7', { ...plain, name: 'id', value: '7' }],
    [' id = 7 ; path = / ; HTTPONLY', { ...plain, name: 'id', value: '7', path: '/', httpOnly: true }],
    ['id=a=b==; Secure; SameSite=None', { ...plain, name: 'id', value: 'a=b==', secure: true, sameSite: 'none' }],
    ['id="a b"; SameSite=Strict; Unknown=1', { ...plain, name: 'id', value: '"a b"', sameSite: 'strict' }],
    ['justtext', { ...plain, name: '', value: 'justtext' }],
    ['id=; Path=relative', { ...plain, name: 'id', value: '' }],
    ['id=7; Path=/a; Path=/b', { ...plain, name: 'id', value: '7', path: '/b' }],
    ['id=7; Domain=localhost', { ...plain, name: 'id', value: '7' }],
    ['id=7; Domain=.localhost', { ...plain, name: 'id', value: '7' }],
    ['id=7; Domain=example.com', null],
    ['id=7; SameSite=None', null],
    ['', null],
    ['=', null],
    ['id=a\nb', null],
    [`id=${'x'.repeat(4095)}`, null],
    ['__Secure-id=7', null],
    ['__Secure-id=7; Secure', { ...plain, name: '__Secure-id', value: '7', secure: true }],
    ['__Host-id=7; Secure', null],
    ['__Host-id=7; Secure; Path=/', { ...plain, name: '__Host-id', value: '7', path: '/', secure: true }],
  ];
  for (const [header, expected] of cases) assert.deepEqual(read(header), expected, header);
  assert.equal(read('id=7', '/')?.path, '/');
  assert.equal(read('id=7', '/page')?.path, '/');
  assert.equal(read('id=7', '/a/b/')?.path, '/a/b');
});

test('knows how long a cookie lasts', () => {
  const cases: [attributes: string, expires: number | null][] = [
    ['Max-Age=60', NOW + 60_000],
    ['Max-Age=0', 0],
    ['Max-Age=-1', 0],
    ['Max-Age=soon', null],
    ['Expires=Fri, 02 Jan 2026 00:00:00 GMT', NOW + DAY],
    ['Expires=Fri, 02-Jan-2026 00:00:00 GMT', NOW + DAY],
    ['Expires=Fri, 02-Jan-26 00:00:00 GMT', NOW + DAY],
    ['Expires=Thu, 01 Jan 1970 00:00:00 GMT', 0],
    ['Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60', NOW + 60_000],
    ['Expires=never', null],
    ['Max-Age=99999999999', NOW + 400 * DAY],
    ['Expires=Fri, 31 Dec 9999 23:59:59 GMT', NOW + 400 * DAY],
  ];
  for (const [attributes, expires] of cases) assert.equal(read(`id=7; ${attributes}`)?.expires, expires, attributes);
});

test('writes a cookie that means the same', () => {
  for (const header of ['id=7', 'id=a=b; Path=/x; Secure; SameSite=None; Max-Age=60', 'text; SameSite=Strict', 'id=; Max-Age=0']) {
    const cookie = read(header)!;
    assert.deepEqual(read(writeCookie(cookie)), { ...cookie, httpOnly: false });
  }
});

test('finds the cookies for a request', () => {
  const jar = new CookieJar();
  const set = (header: string, target = '/') => jar.set(readCookie(header, target, NOW)!, NOW);
  const find = (target: string, now = NOW) => jar.find(target, now).map(({ name, value }) => `${name}=${value}`).join('; ');
  set('a=1; Path=/');
  set('b=2; Path=/shop');
  set('c=3; Path=/; Max-Age=60');
  assert.equal(find('/'), 'a=1; c=3');
  assert.equal(find('/shop'), 'b=2; a=1; c=3');
  assert.equal(find('/shop?x'), 'b=2; a=1; c=3');
  assert.equal(find('/shop/cart'), 'b=2; a=1; c=3');
  assert.equal(find('/shopping'), 'a=1; c=3');
  assert.equal(find('/', NOW + 61_000), 'a=1');
  // A new value keeps its place. The same name with another path is another cookie.
  set('b=4; Path=/');
  set('a=5; Path=/');
  assert.equal(find('/shop'), 'b=2; a=5; b=4');
  set('a=; Path=/; Max-Age=0');
  assert.equal(find('/'), 'b=4');
});

test('does not keep more than a browser', () => {
  const jar = new CookieJar();
  for (let i = 0; i < 500; i++) jar.set(readCookie(`c${i}=1; Path=/`, '/', NOW)!, NOW);
  const found = jar.find('/', NOW);
  assert.equal(found.length, 180);
  assert.equal(found[0]!.name, 'c320');
});
