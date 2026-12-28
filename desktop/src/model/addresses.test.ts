import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAddress, shortAddress } from './addresses.ts';

test('addresses are as short as in a browser', () => {
  assert.equal(shortAddress('http://localhost:8080/'), 'localhost:8080');
  assert.equal(shortAddress('http://localhost:8080/login?to=/#top'), 'localhost:8080/login?to=/#top');
  assert.equal(shortAddress('http://localhost/'), 'localhost');
});

test('people do not have to write whole addresses', () => {
  const read = (text: string) => readAddress(text, 'http://localhost:8080/notes/1?all');
  assert.equal(read(' localhost:3000 '), 'http://localhost:3000/');
  assert.equal(read('3000'), 'http://localhost:3000/');
  assert.equal(read(':3000/a?b#c'), 'http://localhost:3000/a?b#c');
  assert.equal(read('/login'), 'http://localhost:8080/login');
  assert.equal(read('?page=2'), 'http://localhost:8080/notes/1?page=2');
  assert.equal(read('http://127.0.0.1:81/x'), 'http://127.0.0.1:81/x');
  assert.equal(read('https://example.com'), 'https://example.com/');
  assert.equal(read('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
});

test('what is no address', () => {
  for (const text of ['', '  ', 'two words', '99999', 'http://']) assert.equal(readAddress(text, 'http://localhost/'), undefined, text);
});
